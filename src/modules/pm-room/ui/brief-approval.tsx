import { useCallback, useSyncExternalStore } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { UncommittedChangesMode } from "@/src/contracts/run-workspace-schemas";
import type { DiscoveryBriefRecord, PmGetProjectPassportOutput } from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { comparableFolder } from "@/src/shared/sections";
import { type Approval, approvalOf, approvalRefusal, goalOfApprovedBrief, startRefusal } from "./approval";
import { type KnownProject, projectName, useKnownProjects } from "./projects";
import { plural, ROUTE_WORDS } from "./run-words";
import { describeFailure } from "./shelves";
import { type Action, type ActionResult, useAction } from "./target-data";

/** What a screen is about. Null when it shows every project. */
type KnownPlace = Pick<PmGetProjectPassportOutput, "projectId" | "workspaceRoot" | "hostId"> | null;

/** Until the folder is read, only the project is known. */
export const placeOfProposals = (projectId: string | null, passport: PmGetProjectPassportOutput | null): KnownPlace =>
  passport ?? (projectId === null ? null : { projectId, workspaceRoot: null, hostId: null });

interface StartOptions {
  start: boolean;
  /** What the owner has decided about files outside git. */
  uncommittedChanges?: UncommittedChangesMode;
}

/** Why the last attempt to start a run was refused. */
interface StartProblem {
  reason: string;
  /** Files outside git; the owner has to say whether the run needs them. The list may hold only the first ones. */
  files: readonly string[];
  /** Null when nobody counted them. */
  fileCount: number | null;
}

/**
 * By proposal, shared by all screens, so a reason outlives the tab it came up in. That a run is missing at all is known
 * to the server; after a reload the reason comes back with the next attempt.
 */
const startProblems = new Map<string, StartProblem>();
const listeners = new Set<() => void>();

function noteStartProblem(briefId: string, problem: StartProblem | null): void {
  if (problem === null) startProblems.delete(briefId);
  else startProblems.set(briefId, problem);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export interface BriefApprovals {
  action: Action;
  place: KnownPlace;
  /** The chat the screen stands beside. */
  threadId: string | null;
  /** Also for a proposal that is approved already: then only its run is still missing. */
  approve(approval: Approval, options: StartOptions): void;
}

/**
 * Where the owner is looking from. It helps only a proposal that has no chat to ask, and only as a whole place that agrees
 * with what the proposal names. Once it is approved, its place is decided.
 */
function placeOfScreen(brief: DiscoveryBriefRecord, screen: KnownPlace): { workspaceRoot?: string; hostId?: string } {
  if (brief.status !== "awaiting_approval" || brief.threadId !== null) return {};
  if (screen === null || screen.projectId !== brief.projectId || screen.workspaceRoot === null || screen.hostId === null) return {};
  const agrees = (named: string | null, shown: string): boolean => named === null || named === shown;
  return agrees(brief.workspaceRoot, screen.workspaceRoot) && agrees(brief.hostId, screen.hostId)
    ? { workspaceRoot: screen.workspaceRoot, hostId: screen.hostId } : {};
}

/** Whose a proposal is, in words, unless it is for the very folder the screen is about. A press would start the work there. */
function otherPlaceOf(
  { projectId, workspaceRoot, hostId, threadId }: DiscoveryBriefRecord, { place: screen, threadId: ownChat }: Pick<BriefApprovals, "place" | "threadId">,
  projects: readonly KnownProject[],
): string | null {
  const isOtherProject = screen?.projectId !== projectId;
  const isOtherMachine = hostId !== null && (screen?.hostId ?? null) !== null && hostId !== screen?.hostId;
  // Its chat decides about the folder then, and that chat may work for another client.
  const isUnknown = workspaceRoot === null && threadId !== null && threadId !== ownChat;
  const isHere = workspaceRoot === null ? !isUnknown : comparableFolder(workspaceRoot) === comparableFolder(screen?.workspaceRoot ?? "");
  if (!isOtherProject && !isOtherMachine && isHere) return null;
  // Only beside a folder that is known it can be called another one.
  const isOtherFolder = !isOtherProject && !isHere && (screen?.workspaceRoot ?? null) !== null;
  return [
    ...(isOtherProject ? ["проект " + projectName(projects, projectId)] : []),
    ...(isUnknown ? [(ownChat === null ? "предложено в чате" : "предложено в другом чате") + ", его папка неизвестна"] : []),
    ...(workspaceRoot === null ? [] : [(isOtherFolder ? "другая папка: " : "папка ") + workspaceRoot]),
    ...(isOtherMachine ? ["на другом компьютере"] : []),
  ].join(", ");
}

export function useBriefApprovals(options: {
  targetKey: string | null;
  /** Where the project of the screen lies. It counts only for a brief of the same project. */
  place: KnownPlace;
  parentThreadId: string | null;
  refresh(): Promise<unknown>;
}): BriefApprovals {
  const rpc = useRpc<typeof rpcContract>();
  const { targetKey, place, parentThreadId, refresh } = options;
  const action = useAction(targetKey, "Не удалось одобрить и запустить");
  const { run } = action;

  /** Only from what the server stored on approval, so every screen starts the same in the same place. */
  const start = useCallback(async (
    brief: DiscoveryBriefRecord, runId: string, uncommittedChanges: UncommittedChangesMode | undefined,
  ): Promise<ActionResult> => {
    const refused = (reason: string, files: readonly string[] = [], fileCount: number | null = null): ActionResult => {
      noteStartProblem(brief.briefId, { reason, files, fileCount });
      return { ok: false, error: "«" + brief.title + "»: одобрено, но работа не началась. " + reason };
    };
    const goal = goalOfApprovedBrief(brief);
    if (goal === null) return refused("Описание длиннее, чем принимает запуск. Попросите в чате предложение покороче.");
    const { workspaceRoot, hostId } = brief;
    const isPlaced = workspaceRoot !== null && hostId !== null;
    // Without a place the chat would decide where to work, and that may only be the chat of the proposal.
    const parent = brief.threadId ?? (isPlaced ? parentThreadId : null);
    try {
      const answer = await rpc.call("handoffStartPipeline", {
        runId, projectId: brief.projectId, ...(isPlaced ? { workspaceRoot, hostId } : {}), ...(parent === null ? {} : { parentThreadId: parent }),
        routeKind: brief.routeKind, title: brief.title, goal, ...(brief.ownerWords === undefined ? {} : { ownerWords: brief.ownerWords }),
        ...(uncommittedChanges === undefined ? {} : { uncommittedChanges }),
      });
      const reason = startRefusal(answer);
      if (reason !== null) {
        return answer.reasonCode === "uncommitted_changes"
          ? refused(reason, answer.uncommittedFiles, answer.uncommittedFileCount) : refused(reason);
      }
    } catch (error) {
      return refused(describeFailure(error, "Сервер не ответил на запуск"));
    }
    noteStartProblem(brief.briefId, null);
    return { ok: true, notice: "Работа запущена: " + brief.title };
  }, [parentThreadId, rpc]);

  const approve = useCallback(({ brief, option }: Approval, { start: isWanted, uncommittedChanges }: StartOptions) => {
    void run(brief.briefId, async () => {
      const answer = await rpc.call("pmApproveDiscoveryBrief", {
        briefId: brief.briefId, approvedBriefSha: brief.briefSha, start: isWanted,
        ...(option === null ? {} : { selectedOptionId: option.id }), ...placeOfScreen(brief, place),
      });
      const approved = answer.brief;
      if (!answer.ok || approved === null) return { ok: false, error: approvalRefusal(answer) };
      if (option !== null && approved.selectedOptionId !== option.id) {
        return { ok: false, error: "Одобрен уже другой вариант, поэтому работа не началась. Обновите список и посмотрите, какой." };
      }
      if (!isWanted) {
        noteStartProblem(brief.briefId, null);
        return { ok: true, notice: (brief.startPending === true ? "Работа не начнётся: " : "Одобрено: ") + brief.title };
      }
      return approved.handoffRunId === null
        ? { ok: false, error: "Одобрено, но сервер не назвал номер работы, поэтому она не началась." }
        : start(approved, approved.handoffRunId, uncommittedChanges);
    }).then(refresh);
  }, [place, refresh, rpc, run, start]);

  return { action, place, threadId: parentThreadId, approve };
}

interface CardLook {
  buttonClass: string;
  mainButtonClass: string;
}

/** The most names a machine sends along. A list of that length may be cut. */
const FILES_LISTED = 40;

function describeFiles({ files, fileCount }: StartProblem): { summary: string; take: string } {
  if (fileCount !== null && fileCount > files.length) {
    return {
      summary: "Файлов вне git: " + String(fileCount) + ", показаны первые " + String(files.length),
      take: "Взять в работу все " + plural(fileCount, "файл", "файла", "файлов"),
    };
  }
  return fileCount === null && files.length >= FILES_LISTED
    ? { summary: "Файлов вне git не меньше " + String(files.length) + ", показаны первые", take: "Взять в работу все файлы вне git" }
    : { summary: "Файлы вне git: " + String(files.length), take: "Взять эти файлы в работу" };
}

function formatMinutes(minutes: number): string {
  return minutes < 60 ? String(minutes) + " мин" : String(Math.round((minutes / 60) * 10) / 10).replace(".", ",") + " ч";
}

/** One proposal: exactly the variant that a press on the button approves. */
export function BriefApprovalCard(props: CardLook & {
  brief: DiscoveryBriefRecord;
  approvals: BriefApprovals;
  /** A second button that approves without starting anything. */
  canOnlyApprove?: boolean;
}): React.JSX.Element {
  const { brief, approvals, buttonClass, mainButtonClass } = props;
  const approval = approvalOf(brief);
  const problem = useSyncExternalStore(subscribe, () => startProblems.get(brief.briefId)) ?? null;
  const isBusy = approvals.action.busy !== null;
  const lacksRun = brief.startPending === true;
  const otherPlace = otherPlaceOf(brief, approvals, useKnownProjects());
  const press = (label: string, className: string, options: StartOptions) => (
    <button type="button" className={className} disabled={isBusy} onClick={() => approvals.approve(approval!, options)}>{label}</button>
  );
  const files = lacksRun && problem !== null && problem.files.length > 0 ? describeFiles(problem) : null;
  return (
    <article className="go-sidebar-work-card" aria-label={(lacksRun ? "Не началась: " : "") + brief.title + (otherPlace === null ? "" : ", " + otherPlace)}>
      <div className="go-sidebar-work-head">
        <div>
          <strong>{brief.title}</strong>
          <span>{ROUTE_WORDS[brief.routeKind]}{lacksRun ? " · одобрено, но работа не началась" : ""}</span>
          {otherPlace === null ? null : <span className="go-brief-place">{otherPlace}</span>}
        </div>
      </div>
      {approval === null ? (
        <p className="go-sidebar-error" role="alert">
          Выбранного варианта {brief.selectedOptionId} нет среди предложенных, поэтому одобрить его нельзя. Попросите в чате предложить варианты заново.
        </p>
      ) : (
        <>
          {approval.option === null ? null : (
            <p className="go-sidebar-muted">
              Будет сделан вариант {approval.option.id}: {approval.option.title}. {approval.option.summary}
            </p>
          )}
          {approval.recommendedInstead === null ? null : (
            <p className="go-sidebar-muted">
              Агент советовал другой вариант, {approval.recommendedInstead.id}: {approval.recommendedInstead.title}.
            </p>
          )}
          <p className="go-sidebar-muted">Не больше {formatMinutes(brief.appetite.maxMinutes)} работы.</p>
          {brief.noGos.length === 0 ? null : <p className="go-sidebar-muted">Нельзя: {brief.noGos.join("; ")}</p>}
          {lacksRun && problem !== null ? <p className="go-sidebar-muted">{problem.reason}</p> : null}
          {files === null || problem === null ? null : (
            <details className="go-run-stop-remarks">
              <summary>{files.summary}</summary>
              <ul>{problem.files.map((file) => <li key={file}>{file}</li>)}</ul>
            </details>
          )}
          <div className="go-sidebar-actions-row">
            {files !== null ? (
              <>
                {press(files.take, mainButtonClass, { start: true, uncommittedChanges: "include" })}
                {press("Начать без них", buttonClass, { start: true, uncommittedChanges: "leave" })}
              </>
            ) : press(
              approvals.action.busy === brief.briefId ? "Запускаем…" : lacksRun ? "Запустить ещё раз" : "Одобрить и запустить",
              mainButtonClass, { start: true },
            )}
            {lacksRun ? press("Не запускать", buttonClass, { start: false })
              : props.canOnlyApprove === true ? press("Одобрить без запуска", buttonClass, { start: false }) : null}
          </div>
        </>
      )}
    </article>
  );
}
