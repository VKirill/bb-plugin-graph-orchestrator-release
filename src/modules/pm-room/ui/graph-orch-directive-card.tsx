import { useCallback, useMemo, useState } from "react";
import {
  experimental_FileLink as BbFileLink,
  experimental_Icon as BbIcon,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import type {
  HandoffLiveCheck,
  HandoffPipelineRecord,
  HandoffStage,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import type { DiscoveryBriefRecord, QualityLoopMode } from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { cardsOfRepair, chatOf, retryNumberOf } from "@/src/contracts/stage-keys";
import { finishedTaskIds } from "@/src/contracts/task-progress";
import { MAIN_PAGE, subPathOf } from "./main-page-links";
import {
  ModelDisplayChip,
  ModelProviderLogo,
  resolveModelDisplay,
  resolveStageModelEntries,
  useOptionalProviderCatalog,
  type ModelDisplayEntry,
} from "./model-display";
import { useOptionalNavigate } from "./optional-bb";
import { RunPlan } from "./run-plan";
import { stagesOfRun, type StepState } from "./run-stages";
import { RunStop, useRunControl } from "./run-stop";
import { ROUTE_WORDS, STATUS_WORDS, WORK_TYPE_WORDS } from "./run-words";
import { useAction, useTargetData } from "./target-data";

const directiveAttributesSchema = z.object({
  run: z.string().min(1).optional(),
  brief: z.string().min(1).optional(),
  quality: z.enum(["blockers-only", "zero-bug-hunt"]).optional(),
});

const STEP_STATE_LABELS: Record<StepState, string> = {
  done: "готово",
  active: "в работе",
  pending: "ждёт",
  blocked: "внимание",
};

export interface StageThreadChipItem {
  threadId: string;
  label: string;
  status: HandoffStageThreadRecord["status"];
  verdict: HandoffStageThreadRecord["verdict"];
  modelEntry: ModelDisplayEntry | null;
}

interface LiveStageRow {
  stage: HandoffStage;
  label: string;
  state: StepState;
  modelEntries: readonly ModelDisplayEntry[];
  detail: string | null;
  threads: readonly StageThreadChipItem[];
}

const RESEARCH_RAY_LABELS: Record<string, string> = {
  "research-arch": "архитектура",
  "research-patterns": "паттерны",
  "research-deps": "риски и связи",
};

const CRITIC_LABELS: Record<string, string> = {
  "spec-critic": "спека",
  "code-critic": "код",
  "security-critic": "безопасность",
  "visual-critic": "визуал",
  "content-editor": "редактор",
};

export function extractStage0ChangedFiles(
  stageThreads: readonly HandoffStageThreadRecord[],
  limit = 5,
): string[] {
  const latestStage0 = [...stageThreads]
    .reverse()
    .find((r) => r.stage === "stage0_verify" && typeof r.summary === "string" && r.summary.trim() !== "");
  if (latestStage0?.summary === undefined || latestStage0.summary === null) {
    return [];
  }
  const files: string[] = [];
  const seen = new Set<string>();
  for (const line of latestStage0.summary.split(/\r?\n/)) {
    const match = line.match(/^\s*-\s+([^\s(]+)\s+\((?:\+\d+\/-\d+|untracked|binary)\)/);
    const relPath = match?.[1]?.trim();
    if (relPath !== undefined && relPath !== "" && !seen.has(relPath)) {
      seen.add(relPath);
      files.push(relPath);
      if (files.length >= limit) {
        break;
      }
    }
  }
  return files;
}

/** A round answers new findings of a review, so it is not called another attempt at the same work. */
function repairLabel({ stageKey, nodeId }: Pick<HandoffStageThreadRecord, "stageKey" | "nodeId">): string {
  const [, kind, round] = /^fixer:([rc])(\d+)/.exec(stageKey) ?? [];
  const cards = cardsOfRepair(stageKey)?.nodeIds.join(", ") ?? nodeId;
  return (cards === null ? "" : cards + " · ") + (kind === "c" ? "завершающий круг " : "круг ") + (round ?? "1") +
    (retryNumberOf(stageKey) > 0 ? " · повтор" : "");
}

export function formatStageThreadChipLabel(
  record: Pick<HandoffStageThreadRecord, "stage" | "stageKey" | "nodeId" | "modelRole">,
  indexInStage: number,
  totalInStage: number,
): string {
  if (record.stage === "wave_exec" && record.nodeId !== null && record.nodeId.trim() !== "") {
    return record.nodeId;
  }
  if (record.stage === "research_fanout") {
    const rayKey = record.stageKey.split(":").pop() ?? record.modelRole;
    return RESEARCH_RAY_LABELS[rayKey] ?? rayKey;
  }
  if (record.stage === "review_fanout") {
    return CRITIC_LABELS[record.modelRole] ?? record.modelRole;
  }
  if (record.stage === "fixer") {
    return repairLabel(record);
  }
  if (totalInStage > 1) {
    return "раунд " + String(indexInStage + 1);
  }
  return "чат";
}

function shortId(value: string): string {
  return value.length <= 16 ? value : value.slice(0, 14) + "…";
}

/** Null while the delivered work still stands. */
export function revertNotice(pipeline: Pick<HandoffPipelineRecord, "revert">): string | null {
  return pipeline.revert ? "Эту работу потом отменили, коммит " + pipeline.revert.commit.slice(0, 7) + "." : null;
}

const LIVE_CHECK_LABELS: Record<HandoffLiveCheck["state"], string> = {
  waiting: "Жду, когда появится",
  seen: "Уже видно",
  not_seen: "Не появилось за час",
  for_owner: "Проверьте сами",
};

/** One line per result people meet on the running product. */
export function liveCheckLines(pipeline: Pick<HandoffPipelineRecord, "liveChecks">): string[] {
  return (pipeline.liveChecks ?? []).map(({ state, look }) => LIVE_CHECK_LABELS[state] + ": " + look);
}

export function formatWaveExecutionDetail(
  pipeline: Pick<HandoffPipelineRecord, "waveTasks" | "setAside" | "closingHistory">,
  stageThreads: Parameters<typeof finishedTaskIds>[1],
): string {
  const left = (pipeline.setAside ?? []).flatMap((entry) => entry.tasks.map((task) => task.nodeId));
  const without = left.length === 0 ? "" : " · отложено: " + left.join(", ");
  const passedNodeIds = new Set(finishedTaskIds(pipeline, stageThreads));
  const totalTasks = pipeline.waveTasks.length;
  const doneCount = pipeline.waveTasks.filter(({ nodeId }) => passedNodeIds.has(nodeId)).length;
  const baseTasks = String(doneCount) + "/" + String(totalTasks) + " задач";
  if (totalTasks <= 1) {
    return baseTasks + without;
  }
  const waveIndices = [...new Set(pipeline.waveTasks.map((task) => task.waveIndex))].sort((a, b) => a - b);
  if (waveIndices.length <= 1) {
    return baseTasks + " (" + String(totalTasks) + " параллельно)" + without;
  }
  let activeWavePos = waveIndices.length - 1;
  for (let i = 0; i < waveIndices.length; i += 1) {
    const waveTasks = pipeline.waveTasks.filter((task) => task.waveIndex === waveIndices[i]);
    if (waveTasks.some((task) => !passedNodeIds.has(task.nodeId))) {
      activeWavePos = i;
      break;
    }
  }
  const activeWaveIndex = waveIndices[activeWavePos]!;
  const activeWaveTasks = pipeline.waveTasks.filter((task) => task.waveIndex === activeWaveIndex);
  const isPilotWave = activeWaveTasks.length === 1 && activeWaveTasks[0]?.isPilot === true;
  const waveMode =
    isPilotWave
      ? " (пилот)"
      : activeWaveTasks.length > 1
        ? " (" + String(activeWaveTasks.length) + " параллельно)"
        : "";
  const nextWaveIndex = waveIndices[activeWavePos + 1];
  const nextWaveCount = nextWaveIndex === undefined
    ? 0
    : pipeline.waveTasks.filter((task) => task.waveIndex === nextWaveIndex).length;
  const nextHint =
    activeWaveTasks.length === 1 && nextWaveCount > 1
      ? " · далее " + String(nextWaveCount) + " параллельно"
      : "";
  return (
    "волна " +
    String(activeWavePos + 1) +
    "/" +
    String(waveIndices.length) +
    waveMode +
    " · " +
    baseTasks +
    nextHint +
    without
  );
}

function buildLiveStageRows(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  providers: ReturnType<typeof useOptionalProviderCatalog>,
): LiveStageRow[] {
  return stagesOfRun(pipeline, stageThreads).map(({ stage, label, state, records: matching }) => {
    const latest = matching.at(-1) ?? null;
    let detail: string | null = null;
    if (latest !== null) {
      if (latest.blockers.length > 0) {
        detail = "замечаний: " + String(latest.blockers.length);
      } else if (matching.length > 1 && (stage === "content_voice_review" || stage === "content_revise" || stage === "fixer")) {
        const rounds = new Set(matching.map((record) => /:[rc]\d+/.exec(record.stageKey)?.[0] ?? record.stageKey));
        detail = "круг " + String(rounds.size);
      } else if (stage === "wave_exec" && pipeline.waveTasks.length > 0) {
        detail = formatWaveExecutionDetail(pipeline, stageThreads);
      }
    }

    const navigable = matching.filter(isNavigableStageThread);
    const threads: StageThreadChipItem[] = navigable.map((record, threadIdx) => ({
      threadId: record.threadId,
      label: formatStageThreadChipLabel(record, threadIdx, navigable.length),
      status: record.status,
      verdict: record.verdict,
      modelEntry: resolveModelDisplay(record, providers),
    }));

    return {
      stage,
      label,
      state,
      modelEntries: resolveStageModelEntries(matching, providers),
      detail,
      threads,
    };
  });
}

function isNavigableStageThread(item: HandoffStageThreadRecord): boolean {
  return (
    item.role !== "host" &&
    item.threadId.startsWith("thr_") &&
    !item.threadId.startsWith("synthetic:") &&
    !item.threadId.startsWith("host-stage0:") &&
    !item.threadId.startsWith("content-ai-detect:")
  );
}

function activeStageThreadForPipeline(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffStageThreadRecord | null {
  const running = stageThreads.find((item) => item.status === "running" && isNavigableStageThread(item));
  if (running !== undefined) {
    return running;
  }
  for (let index = stageThreads.length - 1; index >= 0; index -= 1) {
    const candidate = stageThreads[index]!;
    if (isNavigableStageThread(candidate)) {
      return candidate;
    }
  }
  if (pipeline.parentThreadId !== null && pipeline.parentThreadId.startsWith("thr_")) {
    return null;
  }
  return null;
}

function isRelevantRealtimeEvent(payload: unknown, runId: string | undefined, briefId: string | undefined): boolean {
  if (typeof payload !== "object" || payload === null) {
    return false;
  }
  const record = payload as Record<string, unknown>;
  const type = typeof record.type === "string" ? record.type : typeof record.kind === "string" ? record.kind : "";
  if (
    type.startsWith("handoff.") ||
    type === "brief-updated" ||
    type === "g1-approved"
  ) {
    const payloadRunId = typeof record.runId === "string" ? record.runId : null;
    const payloadBriefId = typeof record.briefId === "string" ? record.briefId : null;
    if (payloadRunId !== null && runId !== undefined && payloadRunId !== runId) {
      return false;
    }
    if (payloadBriefId !== null && briefId !== undefined && payloadBriefId !== briefId) {
      return false;
    }
    return true;
  }
  return false;
}

interface CardData {
  pipeline: HandoffPipelineRecord | null;
  stageThreads: HandoffStageThreadRecord[];
  brief: DiscoveryBriefRecord | null;
}

/**
 * "There is no such run" and "nobody could tell" are different answers. Only the first one leads to the card of a
 * proposal, so a failed lookup fails the whole reading.
 */
async function readCard(
  rpc: ReturnType<typeof useRpc<typeof rpcContract>>, runId: string | undefined, briefId: string | undefined,
): Promise<CardData> {
  const { pipeline, stageThreads } = runId === undefined
    ? { pipeline: null, stageThreads: [] } : await rpc.call("handoffGetStatus", { runId });
  if (pipeline !== null || briefId === undefined) return { pipeline, stageThreads, brief: null };
  const briefs = await rpc.call("pmListDiscoveryBriefs", {});
  return { pipeline, stageThreads, brief: briefs.find((item) => item.briefId === briefId) ?? null };
}

/** Where a proposal stands as long as there is no run of it. */
export function wordsForProposal(brief: Pick<DiscoveryBriefRecord, "status" | "startPending"> | null): { state: string; says: string } {
  if (brief === null) {
    return { state: "нет данных", says: "Работы с таким номером нет. Возможно, её вёл старый ручной конвейер, которого больше нет." };
  }
  if (brief.status === "awaiting_approval") return { state: "ждёт одобрения", says: "Прочитайте предложение и одобрите его, тогда работа начнётся." };
  if (brief.status === "superseded") return { state: "заменено", says: "Вместо этого предложения есть новое." };
  return brief.startPending === true
    ? { state: "работа не началась", says: "Предложение одобрено, но работа не началась. Причина и кнопка запуска в панели." }
    : { state: "одобрено", says: "Предложение одобрено, но работы по нему здесь нет. Если её вёл старый ручной конвейер, её историю больше не посмотреть." };
}

export function GraphOrchDirectiveCard(props: PluginMessageDirectiveProps): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useOptionalNavigate();
  const providers = useOptionalProviderCatalog();
  const parsedAttributes = useMemo(
    () => directiveAttributesSchema.safeParse(props.attributes),
    [props.attributes],
  );
  const runId = parsedAttributes.success ? parsedAttributes.data.run : undefined;
  const briefId = parsedAttributes.success ? parsedAttributes.data.brief : undefined;
  const qualityAttr: QualityLoopMode | undefined = parsedAttributes.success ? parsedAttributes.data.quality : undefined;

  const [expandedStages, setExpandedStages] = useState<Record<string, boolean>>({});
  const targetKey = runId === undefined && briefId === undefined ? null : JSON.stringify([runId, briefId]);
  const reading = useTargetData("card in a chat", targetKey, () => readCard(rpc, runId, briefId), "Не удалось узнать состояние работы");
  const { refresh, hear, loading, error: readingError } = reading;
  const action = useAction(targetKey, "Не удалось выполнить действие");
  const press = useRunControl(action, refresh);

  const handleRealtime = useCallback((payload: unknown) => {
    if (isRelevantRealtimeEvent(payload, runId, briefId)) {
      hear(payload);
    }
  }, [briefId, hear, runId]);
  useRealtime("graph-orchestrator", handleRealtime);

  if (!parsedAttributes.success || (runId === undefined && briefId === undefined)) {
    return (
      <div className="go-directive-card go-live-card" data-message-id={props.message.id} role="region" aria-label="Карточка граф-оркестратора">
        <div className="go-live-card-head">
          <div className="go-live-card-brand">
            <span className="go-live-card-mark" aria-hidden="true">
              <BbIcon name="Layers" className="go-sidebar-inline-icon" />
            </span>
            <div className="go-live-card-titles">
              <span className="go-live-card-kicker">Граф-оркестратор</span>
              <strong className="go-live-card-title">Работа не найдена</strong>
            </div>
          </div>
        </div>
        <p className="go-sidebar-muted">В сообщении нет верного номера работы, поэтому показать её нельзя.</p>
      </div>
    );
  }

  if (reading.data === null) {
    return (
      <div className="go-directive-card go-live-card" data-message-id={props.message.id} role="region" aria-label="Карточка граф-оркестратора">
        <strong className="go-live-card-title">Граф-оркестратор</strong>
        {readingError === ""
          ? <p className="go-sidebar-muted">Узнаём состояние работы…</p>
          : <div className="go-sidebar-error" role="alert">{readingError}</div>}
        {readingError === "" ? null : (
          <div className="go-live-card-actions">
            <button type="button" className="go-live-btn" disabled={loading} onClick={() => void refresh()}>Проверить ещё раз</button>
          </div>
        )}
      </div>
    );
  }

  // A run that waits sends no further event, so the way to read again must not depend on one.
  const staleNote = readingError === "" ? null : (
    <div className="go-sidebar-error" role="alert">
      {readingError}. Показано то, что было известно раньше.{" "}
      <button type="button" className="go-live-btn" disabled={loading} onClick={() => void refresh()}>Проверить ещё раз</button>
    </div>
  );
  const { pipeline: handoffPipeline, stageThreads, brief } = reading.data;
  if (handoffPipeline !== null) {
    const rows = buildLiveStageRows(handoffPipeline, stageThreads, providers);
    const activeThread = activeStageThreadForPipeline(handoffPipeline, stageThreads);
    const workType = handoffPipeline.workType ?? "backend";
    const routeLabel = workType === "content-post" ? WORK_TYPE_WORDS[workType] : ROUTE_WORDS[handoffPipeline.routeKind];
    const isWaiting = handoffPipeline.status === "awaiting_human" || handoffPipeline.status === "failed";

    return (
      <div className="go-directive-card go-live-card" data-message-id={props.message.id} role="region" aria-label="Живая карточка граф-оркестратора">
        <div className="go-live-card-head">
          <div className="go-live-card-brand">
            <span className="go-live-card-mark" aria-hidden="true">
              <BbIcon name="Layers" className="go-sidebar-inline-icon" />
            </span>
            <div className="go-live-card-titles">
              <span className="go-live-card-kicker">Граф · Автономная работа</span>
              <strong className="go-live-card-title">{handoffPipeline.title}</strong>
            </div>
          </div>
          <div className="go-live-card-pills">
            <span className="go-live-pill">{routeLabel}</span>
            <span className={"go-live-pill go-live-pill-" + handoffPipeline.status}>{STATUS_WORDS[handoffPipeline.status]}</span>
          </div>
        </div>

        {action.error !== "" ? <div className="go-sidebar-error" role="alert">{action.error}</div> : null}
        {action.notice !== "" ? <div className="go-sidebar-notice" role="status">{action.notice}</div> : null}
        {staleNote}
        {handoffPipeline.error !== null ? (
          handoffPipeline.error.length > 150 ? (
            <details className="go-live-error-details" role="alert">
              <summary className="go-live-error-summary">
                {handoffPipeline.error.slice(0, 140).trim()}…
              </summary>
              <div className="go-live-error-body">{handoffPipeline.error}</div>
            </details>
          ) : (
            <div className="go-sidebar-error" role="alert">{handoffPipeline.error}</div>
          )
        ) : null}
        {liveCheckLines(handoffPipeline).map((line) => <p key={line} className="go-sidebar-muted">{line}</p>)}
        {handoffPipeline.revert ? <p className="go-sidebar-muted">{revertNotice(handoffPipeline)}</p> : null}

        <ol className="go-live-steps" aria-label="Этапы работы">
          {rows.map((row, index) => {
            const hasThreads = navigate !== null && row.threads.length > 0;
            const hasSingleThread = hasThreads && row.threads.length === 1;
            const hasMultiThreads = hasThreads && row.threads.length > 1;
            const isExpanded =
              hasMultiThreads &&
              (expandedStages[row.stage] ?? (row.state === "active" || row.state === "blocked"));
            const handleRowClick = () => {
              if (!hasThreads || navigate === null) {
                return;
              }
              if (hasSingleThread) {
                navigate.toThread(chatOf(row.threads[0]!.threadId), { split: true });
                return;
              }
              setExpandedStages((prev) => ({ ...prev, [row.stage]: !isExpanded }));
            };

            return (
              <li
                key={row.stage}
                className={
                  "go-live-step go-live-step-" +
                  row.state +
                  (hasThreads ? " go-live-step-clickable" : "")
                }
              >
                <div
                  className="go-live-step-row"
                  role={hasThreads ? "button" : undefined}
                  tabIndex={hasThreads ? 0 : undefined}
                  aria-expanded={hasMultiThreads ? isExpanded : undefined}
                  onClick={hasThreads ? handleRowClick : undefined}
                  onKeyDown={
                    hasThreads
                      ? (event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            handleRowClick();
                          }
                        }
                      : undefined
                  }
                  title={
                    hasSingleThread
                      ? "Открыть чат этапа"
                      : hasMultiThreads
                        ? isExpanded
                          ? "Скрыть чаты этапа"
                          : "Показать все чаты этапа (" + String(row.threads.length) + ")"
                        : undefined
                  }
                >
                  <span className="go-live-step-dot" aria-hidden="true">
                    {row.state === "done" ? "✓" : row.state === "active" ? "●" : row.state === "blocked" ? "!" : String(index + 1)}
                  </span>
                  <div className="go-live-step-main">
                    <span className="go-live-step-label">{row.label}</span>
                    {row.modelEntries.length > 0 || row.detail !== null ? (
                      <span className="go-live-step-meta">
                        {row.modelEntries.slice(0, 3).map((entry) => (
                          <ModelDisplayChip key={entry.key} entry={entry} compact />
                        ))}
                        {row.detail !== null ? (
                          <span className="go-live-step-detail">
                            {row.modelEntries.length > 0 ? "· " : ""}
                            {row.detail}
                          </span>
                        ) : null}
                      </span>
                    ) : null}
                  </div>
                  <span className={"go-live-step-state go-live-step-state-" + row.state}>
                    {STEP_STATE_LABELS[row.state]}
                    {hasSingleThread ? <span className="go-live-step-affordance" aria-hidden="true"> ↗</span> : null}
                    {hasMultiThreads ? (
                      <span className="go-live-step-affordance" aria-hidden="true">
                        {isExpanded ? " ▾" : " ▸"}
                      </span>
                    ) : null}
                  </span>
                </div>
                {isExpanded && navigate !== null ? (
                  <div className="go-live-step-threads" role="group" aria-label={"Чаты этапа: " + row.label}>
                    {row.threads.map((thread) => {
                      const chipState =
                        thread.status === "running"
                          ? "running"
                          : thread.status === "failed" || thread.verdict === "fail" || thread.verdict === "blocked"
                            ? "warn"
                            : "done";
                      const chipDot =
                        chipState === "running" ? "●" : chipState === "warn" ? "!" : "✓";
                      const modelTitle = thread.modelEntry !== null ? " · " + thread.modelEntry.modelLabel : "";
                      return (
                        <button
                          key={thread.threadId}
                          type="button"
                          className={"go-live-thread-chip go-live-thread-chip-" + chipState}
                          onClick={() => navigate.toThread(chatOf(thread.threadId), { split: true })}
                          title={"Открыть чат: " + thread.label + modelTitle}
                        >
                          {thread.modelEntry !== null ? (
                            <ModelProviderLogo entry={thread.modelEntry} className="go-model-icon" />
                          ) : (
                            <span className="go-live-thread-chip-dot" aria-hidden="true">{chipDot}</span>
                          )}
                          <span>{thread.label}</span>
                          {chipState !== "running" ? (
                            <span className="go-live-thread-chip-dot" aria-hidden="true">{chipDot}</span>
                          ) : null}
                          <span className="go-live-thread-chip-arrow" aria-hidden="true">↗</span>
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>

        <RunPlan pipeline={handoffPipeline} stageThreads={stageThreads} />

        {(() => {
          const envId = handoffPipeline.environmentId;
          const changedFiles = envId ? extractStage0ChangedFiles(stageThreads, 5) : [];
          if (envId === null || envId === "" || changedFiles.length === 0 || BbFileLink === undefined) {
            return null;
          }
          return (
            <div className="go-live-files-strip" aria-label="Изменённые файлы">
              <span className="go-live-files-label">Файлы:</span>
              {changedFiles.map((filePath) => {
                const shortName = filePath.split("/").pop() ?? filePath;
                return (
                  <BbFileLink
                    key={filePath}
                    className="go-live-file-chip"
                    target={{ kind: "workspace", environmentId: envId, path: filePath }}
                    title={filePath}
                  >
                    {shortName}
                  </BbFileLink>
                );
              })}
            </div>
          );
        })()}

        <RunStop
          pipeline={handoffPipeline}
          stageThreads={readingError === "" ? stageThreads : null}
          busy={action.busy !== null}
          onPress={press}
          buttonClass="go-live-btn"
          mainButtonClass="go-live-btn go-live-btn-primary"
        />

        <div className="go-live-card-foot">
          <div className="go-live-card-actions">
            {activeThread !== null && navigate !== null ? (
              <button
                type="button"
                className={isWaiting ? "go-live-btn" : "go-live-btn go-live-btn-primary"}
                onClick={() => navigate.toThread(chatOf(activeThread.threadId), { split: true })}
              >
                Открыть чат этапа
              </button>
            ) : null}
            {navigate !== null ? (
              <button
                type="button"
                className="go-live-btn"
                onClick={() => navigate.toPluginPanel(MAIN_PAGE, { subPath: subPathOf({ tab: "runs", runId: handoffPipeline.runId }) })}
              >
                Полная панель
              </button>
            ) : null}
          </div>
          <span className="go-live-card-id" title={handoffPipeline.runId}>
            {loading ? "обновляем…" : shortId(handoffPipeline.runId)}
          </span>
        </div>
      </div>
    );
  }

  const proposal = wordsForProposal(brief);
  const qualityLabel = qualityAttr === "zero-bug-hunt" ? "Без багов" : "Только блокеры";

  return (
    <div className="go-directive-card go-live-card" data-message-id={props.message.id} role="region" aria-label="Карточка граф-оркестратора">
      <div className="go-live-card-head">
        <div className="go-live-card-brand">
          <span className="go-live-card-mark" aria-hidden="true">
            <BbIcon name="Layers" className="go-sidebar-inline-icon" />
          </span>
          <div className="go-live-card-titles">
            <span className="go-live-card-kicker">Граф · Предложение</span>
            <strong className="go-live-card-title">{brief?.title ?? "Работа не найдена"}</strong>
          </div>
        </div>
        <div className="go-live-card-pills">
          {brief === null ? null : <span className="go-live-pill">{ROUTE_WORDS[brief.routeKind]}</span>}
          {brief === null ? null : <span className="go-live-pill">{qualityLabel}</span>}
          <span className="go-live-pill">{proposal.state}</span>
        </div>
      </div>

      {staleNote}

      <p className="go-sidebar-muted">{proposal.says}</p>

      <div className="go-live-card-foot">
        <div className="go-live-card-actions">
          <button type="button" className="go-live-btn" disabled={loading} onClick={() => void refresh()}>
            {loading ? "Обновляем…" : "Обновить"}
          </button>
          {navigate !== null ? (
            <button
              type="button" className="go-live-btn go-live-btn-primary"
              onClick={() => navigate.toPluginPanel(MAIN_PAGE, { subPath: subPathOf({ tab: brief === null ? "runs" : "project" }) })}
            >
              Открыть панель
            </button>
          ) : null}
        </div>
        {runId !== undefined ? (
          <span className="go-live-card-id" title={runId}>{shortId(runId)}</span>
        ) : briefId !== undefined ? (
          <span className="go-live-card-id" title={briefId}>{shortId(briefId)}</span>
        ) : null}
      </div>
    </div>
  );
}
