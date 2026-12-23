import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  experimental_FileLink as FileLink,
  experimental_Icon as BbIcon,
  experimental_useActiveComposer,
  experimental_useAppPanel,
  type experimental_useProviders,
  experimental_useThread,
  useBbContext,
  useComposer,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type {
  ExperimentalPanelController,
  ExperimentalThreadState,
  ExperimentalThreadTabProps,
  PluginComposerApi,
  PluginNewThreadPanelProps,
} from "@get-bb/plugin-sdk/app";
import type {
  HandoffGetStatusOutput,
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import type {
  DiscoveryBriefRecord,
  PmGetProjectPassportOutput,
} from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { chatOf } from "@/src/contracts/stage-keys";
import { BriefApprovalCard, useBriefApprovals } from "./brief-approval";
import { composerBelongsTo, keyOfTarget, placeOfTarget, type ScreenTarget, targetOfScreen } from "./composer-target";
import { liveCheckLines, revertNotice } from "./graph-orch-directive-card";
import { MAIN_PAGE } from "./main-page-links";
import { ModelDisplayChip, ModelProviderLogo, resolveModelDisplay } from "./model-display";
import { useOptionalNavigate, useOptionalProviders } from "./optional-bb";
import { ProjectFacts, SeveralProjects } from "./project-facts";
import { type Connection, CONNECTION_WORDS, type ProjectPassport, setupOf, useProjectPassport } from "./project-passport";
import { inFolder } from "./project-setup-prompts";
import { usePlanItem } from "./plan-item";
import { RunPlan } from "./run-plan";
import { type PressControl, RunStop, useRunControl } from "./run-stop";
import { changesWork, isForgotten, readOpenRuns } from "./runs";
import { ModelsTab } from "./settings-tab";
import { TabBar } from "./tab-bar";
import { refusalWords, ROUTE_WORDS, STAGE_WORDS, STATUS_WORDS } from "./run-words";
import { useAction, useTargetData } from "./target-data";
import { writeToChat } from "./write-to-chat";

export const GRAPH_ORCHESTRATOR_SIDEBAR_TAB_ID = "graph-orchestrator-panel";
export const GRAPH_ORCHESTRATOR_NEW_THREAD_ACTION_ID = "graph-orchestrator-new-thread";

type SidebarTabId = "project" | "work" | "models" | "plan";

const SIDEBAR_TABS: readonly { id: SidebarTabId; label: string }[] = [
  { id: "project", label: "Проект" },
  { id: "work", label: "В работе" },
  { id: "models", label: "Модели" },
  { id: "plan", label: "План" },
];

const MILESTONE_STATUS_LABELS: Record<"done" | "in_progress" | "pending", string> = {
  done: "готово",
  in_progress: "в работе",
  pending: "ждёт",
};

function trimToNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
}

function joinHostFile(workspaceRoot: string, relPath: string): string {
  const normalizedRoot = workspaceRoot.replace(/[\\/]+$/, "");
  const separator = normalizedRoot.includes("\\") && !normalizedRoot.includes("/") ? "\\" : "/";
  const normalizedRel = relPath.replace(/^[\\/]+/, "").replace(/[\\/]+/g, separator);
  return normalizedRoot + separator + normalizedRel;
}

function useOptionalAppPanel(): ExperimentalPanelController | null {
  try {
    return experimental_useAppPanel();
  } catch {
    return null;
  }
}

const RUNS_SHOWN = 8;

interface ActiveWork {
  pipelines: HandoffPipelineRecord[];
  briefs: DiscoveryBriefRecord[];
}

function useActiveWork(projectId: string | null) {
  const rpc = useRpc<typeof rpcContract>();
  const work = useTargetData<ActiveWork>(projectId ?? "every project", async () => {
    const [briefs, pipelines] = await Promise.all([
      rpc.call("pmListDiscoveryBriefs", { status: "awaiting_approval", ...(projectId === null ? {} : { projectId }) }),
      readOpenRuns(rpc, projectId),
    ]);
    return { briefs, pipelines };
  }, "Не удалось загрузить работу оркестратора");
  const { refresh } = work;
  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    if (changesWork(payload)) void refresh();
  }, [refresh]));
  return work;
}

function useOptionalThreadState(threadId: string): ExperimentalThreadState | null {
  try {
    return experimental_useThread(threadId);
  } catch {
    return null;
  }
}

/** The message field of this screen. In the panel of a chat BB gives its own field, even while another one has the caret. */
function useComposerOfScreen(screen: { projectId: string | null; threadId: string | null }): PluginComposerApi | null {
  const active = experimental_useActiveComposer();
  let own: PluginComposerApi | null = null;
  try {
    own = useComposer();
  } catch {
    // Some surfaces have none.
  }
  return [own, active].find((composer) => composerBelongsTo(screen, composer)) ?? null;
}

function StatusPill(props: { connection: Connection }): React.JSX.Element {
  return (
    <span className={props.connection === "connected" ? "go-sidebar-status go-sidebar-status-on" : "go-sidebar-status"}>
      {CONNECTION_WORDS[props.connection]}
    </span>
  );
}

function WikiFileChips(props: {
  passport: PmGetProjectPassportOutput | null;
  files: readonly { label: string; relPath: string }[];
}): React.JSX.Element | null {
  const hostId = trimToNull(props.passport?.hostId);
  const workspaceRoot = trimToNull(props.passport?.workspaceRoot);
  if (props.passport?.connected !== true || hostId === null || workspaceRoot === null) {
    return null;
  }
  return (
    <div className="go-sidebar-file-chips" aria-label="Файлы проекта">
      {props.files.map((file) => (
        <FileLink
          key={file.relPath}
          target={{ kind: "host", hostId, path: joinHostFile(workspaceRoot, file.relPath) }}
          className="go-sidebar-file-chip"
        >
          <BbIcon name="FileText" className="go-sidebar-inline-icon" aria-hidden="true" />
          <span>{file.label}</span>
        </FileLink>
      ))}
    </div>
  );
}

function MorningDigestCard(props: { projectId: string | null }): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const reading = useTargetData("digest", () => rpc.call("dreamerGetDigest", { limit: 6 }), "Не удалось загрузить сводку");
  const { data: digest, refresh } = reading;
  const action = useAction(props.projectId, "Не удалось выполнить действие");

  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    if ((payload as { type?: unknown } | null)?.type === "dreamer.digest.updated") void refresh();
  }, [refresh]));

  const runDreamNow = (): void => {
    void action.run("dream", async () => {
      const { run, newProposals } = await rpc.call("dreamerRunNow", {
        trigger: "manual",
        ...(props.projectId === null ? {} : { projectId: props.projectId }),
        lookbackHours: 48,
        maxThreads: 25,
      });
      return { ok: true, notice: run.summary + " · новых предложений: " + String(newProposals.length) };
    }).then(refresh);
  };

  const decide = (proposalId: string, decision: "accept" | "reject"): void => {
    void action.run(proposalId, async () => {
      const answer = await rpc.call("dreamerDecideProposal", { proposalId, decision });
      return answer.ok
        ? { ok: true, notice: decision === "accept" ? "Предложение принято и применено." : "Предложение отклонено." }
        : { ok: false, error: refusalWords(answer) };
    }).then(refresh);
  };

  const pending = (digest?.proposals ?? []).filter((item) => item.status === "pending").slice(0, 4);

  return (
    <section className="go-sidebar-card" aria-label="Утренняя сводка ночного разбора">
      <div className="go-sidebar-card-head">
        <div>
          <h3>Утренняя сводка</h3>
          <p>
            Ваши правки и похвалы из чатов. Принятое агенты будут учитывать.
          </p>
        </div>
        <span className="go-sidebar-count">{digest?.pendingCount ?? 0}</span>
      </div>
      {digest?.latestRun ? <p className="go-sidebar-muted">{digest.latestRun.summary}</p> : null}
      {action.notice !== "" ? <p className="go-sidebar-notice" role="status">{action.notice}</p> : null}
      {action.error !== "" ? <div className="go-sidebar-error" role="alert">{action.error}</div> : null}
      {digest === null ? <p className="go-sidebar-muted">{reading.error === "" ? "Загружаем сводку…" : reading.error}</p> : pending.length === 0 ? (
        <p className="go-sidebar-muted">Новых предложений пока нет. Разбор идёт автоматически в 03:00.</p>
      ) : (
        <div className="go-sidebar-stack">
          {pending.map((item) => (
            <article className="go-sidebar-work-card" key={item.proposalId}>
              <div className="go-sidebar-work-head">
                <div>
                  <strong>{item.title}</strong>
                  <span>{item.summary}</span>
                </div>
              </div>
              <div className="go-sidebar-work-btns">
                <button
                  type="button"
                  className="go-sidebar-small-btn"
                  disabled={action.busy !== null}
                  onClick={() => decide(item.proposalId, "accept")}
                >
                  Принять
                </button>
                <button
                  type="button"
                  className="go-sidebar-small-btn"
                  disabled={action.busy !== null}
                  onClick={() => decide(item.proposalId, "reject")}
                >
                  Отклонить
                </button>
              </div>
            </article>
          ))}
        </div>
      )}
      <button type="button" className="go-sidebar-secondary-btn" disabled={action.busy !== null} onClick={runDreamNow}>
        <BbIcon name="Sparkles" className="go-sidebar-inline-icon" aria-hidden="true" />
        <span>{action.busy === "dream" ? "Разбираем чаты…" : "Разобрать чаты сейчас"}</span>
      </button>
    </section>
  );
}

function PlaybooksCard(): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const reading = useTargetData("playbooks", () => rpc.call("playbookList", { status: "active" }), "Не удалось загрузить сценарии");
  const { refresh } = reading;
  const playbooks = reading.data ?? [];
  const action = useAction("playbooks", "Не удалось сохранить сценарий");
  const idBase = useId();
  const [creating, setCreating] = useState(false);
  const [slug, setSlug] = useState("");
  const [title, setTitle] = useState("");
  const [domain, setDomain] = useState("marketing");

  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    if ((payload as { type?: unknown } | null)?.type === "playbooks.updated") void refresh();
  }, [refresh]));

  const createCustom = (): void => {
    void action.run("create", async () => {
      const cleanSlug = slug.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
      const cleanTitle = title.trim();
      if (cleanSlug.length < 2 || cleanTitle === "") {
        return { ok: false, error: "Укажите латинский код (например, reels-pack) и название." };
      }
      // Saving replaces a scenario with the same code, a built-in one too. Switched-off ones hold their code as well.
      const taken = (await rpc.call("playbookList", {})).find((playbook) => playbook.slug === cleanSlug);
      if (taken !== undefined) {
        return { ok: false, error: "Код " + cleanSlug + " уже занят сценарием «" + taken.title + "». Придумайте другой." };
      }
      await rpc.call("playbookUpsert", {
        slug: cleanSlug,
        title: cleanTitle,
        description: "Пользовательский сценарий для направления " + domain + ".",
        domain: domain.trim() || "general",
        routeKind: "docs",
        baseWorkType: "content-post",
        triggerKeywords: [cleanSlug, domain.trim() || "general"],
        source: "owner",
        status: "active",
        stages: [
          {
            stageId: "execute",
            label: "Выполнение",
            role: "docs-writer",
            modelRole: "content-writer",
            promptTemplate: "Follow the custom playbook " + cleanTitle + " cleanly.",
            requiredSkills: [],
            gates: ["voice_review"],
          },
        ],
      });
      setSlug("");
      setTitle("");
      setCreating(false);
      return { ok: true, notice: "Сценарий «" + cleanTitle + "» добавлен." };
    }).then(refresh);
  };

  return (
    <section className="go-sidebar-card" aria-label="Сценарии-плейбуки">
      <div className="go-sidebar-card-head">
        <div>
          <h3>Сценарии-плейбуки</h3>
          <p>Открытый реестр маршрутов без лимита.</p>
        </div>
        <span className="go-sidebar-count">{playbooks.length}</span>
      </div>
      {action.notice !== "" ? <p className="go-sidebar-notice" role="status">{action.notice}</p> : null}
      {action.error !== "" ? <div className="go-sidebar-error" role="alert">{action.error}</div> : null}
      {reading.error !== "" ? <p className="go-sidebar-muted">{reading.error}</p> : null}
      <div className="go-sidebar-model-table">
        {playbooks.slice(0, 8).map((pb) => (
          <div className="go-sidebar-model-row" key={pb.playbookId}>
            <div className="go-sidebar-model-head">
              <div>
                <strong>{pb.title}</strong>
                <span>{pb.slug} · {pb.domain}</span>
              </div>
              <span className="go-sidebar-chip">{pb.stages.length} ш.</span>
            </div>
          </div>
        ))}
      </div>
      {creating ? (
        <div className="go-sidebar-form">
          <label htmlFor={idBase + "-slug"}>Код латиницей</label>
          <input id={idBase + "-slug"} type="text" value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="reels-pack" />
          <label htmlFor={idBase + "-title"}>Название сценария</label>
          <input id={idBase + "-title"} type="text" value={title} onChange={(e) => setTitle(e.target.value)} />
          <label htmlFor={idBase + "-domain"}>Направление</label>
          <input id={idBase + "-domain"} type="text" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="marketing" />
          <div className="go-sidebar-work-btns">
            <button type="button" className="go-sidebar-primary-btn" disabled={action.busy !== null} onClick={createCustom}>
              {action.busy !== null ? "Сохраняем…" : "Сохранить"}
            </button>
            <button type="button" className="go-sidebar-small-btn" onClick={() => setCreating(false)}>
              Отмена
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className="go-sidebar-secondary-btn" onClick={() => setCreating(true)}>
          + Добавить сценарий
        </button>
      )}
    </section>
  );
}

function ProjectTab(props: {
  projectId: string | null;
  reading: ProjectPassport;
  promptAvailable: boolean;
  onPrompt(text: string, options?: { autoSubmit?: boolean }): void;
}): React.JSX.Element {
  const { data: passport, connection, error, problem, refresh } = props.reading;
  const connected = connection === "connected";
  const isKnown = connected || connection === "not-connected";
  const setup = setupOf(connection);
  const grillPrompt = "Прожарь мою идею до старта работы: задавай только 1–2 важных вопроса за раз, предлагай варианты ответа и не начинай реализацию, пока цель, ограничения и критерий успеха не станут ясны.";
  const roadmapPrompt = "Прочитай .orchestrator/wiki/ROADMAP.md и предложи следующий шаг по плану: зависимость, примерный размер и самый маленький безопасный срез работы.";

  if (props.projectId === null) {
    return (
      <div className="go-sidebar-empty">
        <strong>Проект не выбран</strong>
        <p>Выберите проект в BB, и панель покажет его паспорт, работу и план.</p>
      </div>
    );
  }

  return (
    <div className="go-sidebar-stack">
      <section className="go-sidebar-card" aria-label="Паспорт проекта">
        <div className="go-sidebar-card-head">
          <div>
            <h3>Паспорт проекта</h3>
            <p>{connected ? "Проект виден оркестратору." : isKnown ? "Оркестратор ещё не знает этот проект." : connection === "several-projects" ? "Здесь лежит не один проект." : CONNECTION_WORDS[connection]}</p>
          </div>
        </div>
        {[error, problem].filter((text) => text !== "").map((text) => <div key={text} className="go-sidebar-error" role="alert">{text}</div>)}
        {passport?.connected !== true ? null : connection === "several-projects"
          ? <SeveralProjects names={passport.projectsInside} /> : <ProjectFacts passport={passport} structureAction={null} />}
        <WikiFileChips
          passport={passport}
          files={[
            { label: "Карта", relPath: passport?.wikiPaths.productMap ?? ".orchestrator/wiki/PRODUCT-MAP.md" },
            { label: "Архитектура", relPath: passport?.wikiPaths.architecture ?? ".orchestrator/wiki/ARCHITECTURE.md" },
            { label: "План", relPath: passport?.wikiPaths.roadmap ?? ".orchestrator/wiki/ROADMAP.md" },
          ]}
        />
        {connection === "unknown" ? (
          <button type="button" className="go-sidebar-primary-btn" onClick={() => void refresh()}>Проверить ещё раз</button>
        ) : connection === "several-projects" ? null : (
          <button
            type="button"
            className="go-sidebar-primary-btn"
            disabled={!props.promptAvailable || !isKnown}
            onClick={() => props.onPrompt(inFolder(setup.prompt, passport?.workspaceRoot ?? null), { autoSubmit: true })}
          >
            <BbIcon name={connected ? "RefreshCw" : "Sparkles"} className="go-sidebar-btn-icon" aria-hidden="true" />
            <span>{isKnown ? setup.label : CONNECTION_WORDS[connection]}</span>
          </button>
        )}
        {!props.promptAvailable ? <p className="go-sidebar-muted">Откройте чат, к которому относится эта панель: действие пишется в его поле ввода.</p> : null}
      </section>

      <section className="go-sidebar-card" aria-label="Быстрые действия">
        <h3>Быстрые действия</h3>
        <div className="go-sidebar-actions">
          <button type="button" className="go-sidebar-action" disabled={!props.promptAvailable} onClick={() => props.onPrompt(grillPrompt)}>
            <BbIcon name="Flame" className="go-sidebar-action-icon" aria-hidden="true" />
            <div>
              <strong>Прожарить идею</strong>
              <span>1–2 вопроса до старта</span>
            </div>
          </button>
          <button type="button" className="go-sidebar-action" disabled={!props.promptAvailable || !connected} onClick={() => props.onPrompt(roadmapPrompt)}>
            <BbIcon name="Map" className="go-sidebar-action-icon" aria-hidden="true" />
            <div>
              <strong>Следующий шаг по плану</strong>
              <span>Маленький безопасный срез</span>
            </div>
          </button>
        </div>
      </section>

      <MorningDigestCard projectId={props.projectId} />
    </div>
  );
}

function isNavigableStageThread(thread: HandoffStageThreadRecord): boolean {
  return (
    thread.role !== "host" &&
    !thread.threadId.startsWith("host-stage0:") &&
    !thread.threadId.startsWith("content-ai-detect:") &&
    !thread.threadId.startsWith("synthetic:")
  );
}

function activeStageThread(stageThreads: readonly HandoffStageThreadRecord[]): HandoffStageThreadRecord | null {
  return (
    stageThreads.find((thread) => thread.status === "running" && isNavigableStageThread(thread)) ??
    [...stageThreads].reverse().find((thread) => isNavigableStageThread(thread)) ??
    stageThreads[stageThreads.length - 1] ??
    null
  );
}

function PipelineCard(props: {
  pipeline: HandoffPipelineRecord;
  providers: ReturnType<typeof experimental_useProviders>["providers"];
  busy: boolean;
  onOpenThread?: (threadId: string) => void;
  onPress: PressControl;
}): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const { runId } = props.pipeline;
  const detail = useTargetData<HandoffGetStatusOutput>(
    runId, () => rpc.call("handoffGetStatus", { runId }), "Не удалось загрузить чаты этапов",
  );
  const { refresh } = detail;
  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    const { runId: changed } = (payload ?? {}) as { runId?: unknown };
    if (changesWork(payload) && (changed === undefined || changed === runId)) void refresh();
  }, [refresh, runId]));
  // The buttons depend on the run and its stages, so both have to be of the same state, and of the latest one known.
  const known = detail.data?.pipeline ?? null;
  const isBehind = known !== null && known.updatedAt < props.pipeline.updatedAt;
  const isCurrent = known !== null && !isBehind && detail.error === "";
  const pipeline = known === null || isBehind ? props.pipeline : known;
  // The list may hear of a new state when the event of this run was missed.
  useEffect(() => { if (isBehind) void refresh(); }, [isBehind, props.pipeline.updatedAt, refresh]);
  const stageThreads = detail.data?.stageThreads ?? [];
  const stageThread = activeStageThread(stageThreads);
  const navigableThreads = stageThreads.filter(isNavigableStageThread);
  const modelEntry = stageThread === null ? null : resolveModelDisplay(stageThread, props.providers);
  return (
    <article className="go-sidebar-work-card" aria-label={pipeline.title}>
      <div className="go-sidebar-work-head">
        <div>
          <strong>{pipeline.title}</strong>
          <span>{STAGE_WORDS[pipeline.stage]} · {STATUS_WORDS[pipeline.status].toLowerCase()}</span>
        </div>
        <div className="go-sidebar-work-btns">
          {stageThread?.threadId && props.onOpenThread !== undefined ? (
            <button
              type="button"
              className="go-sidebar-small-btn"
              onClick={() => props.onOpenThread?.(stageThread.threadId)}
              title="Открыть текущий чат этапа"
            >
              Чат
            </button>
          ) : null}
        </div>
      </div>
      {detail.error !== "" ? (
        <p className="go-sidebar-error" role="alert">
          {detail.error}{" "}
          <button type="button" className="go-sidebar-small-btn" onClick={() => void refresh()}>Загрузить ещё раз</button>
        </p>
      ) : null}
      <RunStop
        pipeline={pipeline}
        stageThreads={isCurrent ? stageThreads : null}
        busy={props.busy}
        onPress={props.onPress}
        buttonClass="go-sidebar-small-btn"
        mainButtonClass="go-sidebar-primary-btn"
      />
      {isCurrent ? <RunPlan pipeline={pipeline} stageThreads={stageThreads} /> : null}
      <div className="go-sidebar-model-badges" aria-label="Активная модель">
        <span className="go-sidebar-chip">{ROUTE_WORDS[pipeline.routeKind]}</span>
        <span className="go-sidebar-chip">{stageThread?.role ?? "роль уточняется"}</span>
        <span className="go-sidebar-chip">
          {modelEntry !== null ? <ModelDisplayChip entry={modelEntry} compact showCount={false} /> : "модель уточняется"}
        </span>
      </div>
      {navigableThreads.length > 0 && props.onOpenThread !== undefined ? (
        <div className="go-live-step-threads go-sidebar-stage-links" aria-label="Чаты этапов">
          {navigableThreads.map((item) => {
            const chipState =
              item.status === "running"
                ? "running"
                : item.status === "failed" || item.verdict === "fail" || item.verdict === "blocked"
                  ? "warn"
                  : "done";
            const chipDot = chipState === "running" ? "●" : chipState === "warn" ? "!" : "✓";
            const label = item.nodeId ?? STAGE_WORDS[item.stage];
            const itemModel = resolveModelDisplay(item, props.providers);
            return (
              <button
                key={item.threadId}
                type="button"
                className={"go-live-thread-chip go-live-thread-chip-" + chipState}
                onClick={() => props.onOpenThread?.(item.threadId)}
                title={"Открыть чат: " + item.stageKey + (itemModel !== null ? " · " + itemModel.modelLabel : "")}
              >
                {itemModel !== null ? (
                  <ModelProviderLogo entry={itemModel} className="go-model-icon" />
                ) : (
                  <span className="go-live-thread-chip-dot" aria-hidden="true">{chipDot}</span>
                )}
                <span>{label}</span>
                {chipState !== "running" ? (
                  <span className="go-live-thread-chip-dot" aria-hidden="true">{chipDot}</span>
                ) : null}
                <span className="go-live-thread-chip-arrow" aria-hidden="true">↗</span>
              </button>
            );
          })}
        </div>
      ) : null}
      {pipeline.error !== null ? <p className="go-sidebar-error">{pipeline.error}</p> : null}
      {liveCheckLines(pipeline).map((line) => <p key={line} className="go-sidebar-muted">{line}</p>)}
      {pipeline.revert ? <p className="go-sidebar-muted">{revertNotice(pipeline)}</p> : null}
    </article>
  );
}

function WorkTab(props: {
  projectId: string | null;
  threadId: string | null;
  passport: PmGetProjectPassportOutput | null;
}): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useOptionalNavigate();
  const providersState = useOptionalProviders();
  const work = useActiveWork(props.projectId);
  const { refresh } = work;
  const targetKey = props.projectId ?? "every project";
  const action = useAction(targetKey, "Не удалось изменить работу");
  const press = useRunControl(action, refresh);
  const approvals = useBriefApprovals({ targetKey, place: props.passport, parentThreadId: props.threadId, refresh });
  const [showsAll, setShowsAll] = useState(false);
  const [showsForgotten, setShowsForgotten] = useState(false);
  const unfinished = work.data?.pipelines ?? [];
  const now = Date.now();
  const pipelines = unfinished.filter((run) => !isForgotten(run, now));
  const forgotten = unfinished.filter((run) => isForgotten(run, now));
  const briefs = work.data?.briefs ?? [];
  const visible = showsAll ? pipelines : pipelines.slice(0, RUNS_SHOWN);
  const problems = [work.error, action.error, approvals.action.error].filter((text) => text !== "");
  const notices = [action.notice, approvals.action.notice].filter((text) => text !== "");

  const openThread = useCallback((targetThreadId: string) => {
    navigate?.toThread(chatOf(targetThreadId), { split: true });
  }, [navigate]);
  const card = (pipeline: HandoffPipelineRecord): React.JSX.Element => (
    <PipelineCard
      key={pipeline.pipelineId} pipeline={pipeline} providers={providersState.providers} busy={action.busy !== null}
      onOpenThread={navigate === null ? undefined : openThread} onPress={press}
    />
  );

  return (
    <div className="go-sidebar-stack">
      {notices.map((text) => <p key={text} className="go-sidebar-notice" role="status">{text}</p>)}
      {problems.map((text) => <div key={text} className="go-sidebar-error" role="alert">{text}</div>)}
      <section className="go-sidebar-card" aria-label="Активные работы">
        <div className="go-sidebar-card-head">
          <div>
            <h3>Автономные работы</h3>
            <p>Сначала те, что ждут вас.</p>
          </div>
          <span className="go-sidebar-count">{pipelines.length}</span>
        </div>
        {work.data === null && work.loading ? <p className="go-sidebar-muted">Загружаем работу…</p> : null}
        {work.data !== null && pipelines.length === 0 ? <p className="go-sidebar-muted">Сейчас нет активной работы.</p> : null}
        {visible.map(card)}
        {visible.length === pipelines.length ? null : (
          <button type="button" className="go-sidebar-secondary-btn" onClick={() => setShowsAll(true)}>
            Показать ещё {pipelines.length - visible.length}
          </button>
        )}
        {forgotten.length === 0 ? null : (
          <details className="go-runs-forgotten" onToggle={(event) => setShowsForgotten(event.currentTarget.open)}>
            <summary>Давно без движения: {forgotten.length}</summary>
            {showsForgotten ? forgotten.map(card) : null}
          </details>
        )}
      </section>

      <section className="go-sidebar-card" aria-label="Предложения на одобрение">
        <div className="go-sidebar-card-head">
          <div>
            <h3>Ждут вашего одобрения</h3>
            <p>Проверьте вариант и запустите работу.</p>
          </div>
          <span className="go-sidebar-count">{briefs.length}</span>
        </div>
        {work.data !== null && briefs.length === 0 ? <p className="go-sidebar-muted">Нет вариантов, которые ждут одобрения.</p> : null}
        {briefs.map((brief) => (
          <BriefApprovalCard
            key={brief.briefId} brief={brief} approvals={approvals} namesProject={props.projectId === null}
            buttonClass="go-sidebar-small-btn" mainButtonClass="go-sidebar-primary-btn"
          />
        ))}
      </section>
    </div>
  );
}

function PlanTab(props: {
  target: ScreenTarget | null;
  reading: ProjectPassport;
}): React.JSX.Element {
  const idBase = useId();
  const { target } = props;
  const { data: passport, refresh, error: readingError } = props.reading;
  const { draft, isOpen, change, save } = usePlanItem(target, passport, refresh);
  const milestones = passport?.roadmapMilestones ?? [];

  return (
    <div className="go-sidebar-stack">
      <section className="go-sidebar-card" aria-label="Этапы ROADMAP.md">
        <div className="go-sidebar-card-head">
          <div>
            <h3>Этапы ROADMAP.md</h3>
            <p>Что уже запланировано по проекту.</p>
          </div>
          <span className="go-sidebar-count">{milestones.length}</span>
        </div>
        <WikiFileChips
          passport={passport}
          files={[
            { label: "ROADMAP.md", relPath: ".orchestrator/wiki/ROADMAP.md" },
            { label: "IDEAS.md", relPath: ".orchestrator/wiki/IDEAS.md" },
          ]}
        />
        {readingError !== "" ? <div className="go-sidebar-error" role="alert">{readingError}</div> : null}
        {passport === null && readingError === "" && target !== null ? <p className="go-sidebar-muted">Загружаем план…</p> : null}
        {passport !== null && milestones.length === 0 ? <p className="go-sidebar-muted">План пока пуст. Подключите проект или добавьте первый этап ниже.</p> : null}
        {milestones.length > 0 ? (
          <ol className="go-sidebar-milestones">
            {milestones.map((milestone) => (
              <li key={milestone.id}>
                <span className={"go-sidebar-milestone-status go-sidebar-milestone-" + milestone.status}>
                  {MILESTONE_STATUS_LABELS[milestone.status]}
                </span>
                <div>
                  <strong>{milestone.title}</strong>
                  <small>{milestone.id}</small>
                </div>
              </li>
            ))}
          </ol>
        ) : null}
      </section>

      <section className="go-sidebar-card" aria-label="Сохранить идею или этап">
        <h3>Добавить в план</h3>
        {draft.notice !== "" ? <p className="go-sidebar-notice" role="status">{draft.notice}</p> : null}
        {draft.error !== "" ? <div className="go-sidebar-error" role="alert">{draft.error}</div> : null}
        <div className="go-sidebar-form">
          <label htmlFor={idBase + "-kind"}>Тип</label>
          <select id={idBase + "-kind"} value={draft.kind} disabled={!isOpen} onChange={(event) => change({ kind: event.target.value as "idea" | "milestone" })}>
            <option value="idea">Идея</option>
            <option value="milestone">Этап плана</option>
          </select>
          <label htmlFor={idBase + "-title"}>Название</label>
          <input
            id={idBase + "-title"}
            type="text"
            value={draft.title}
            disabled={!isOpen}
            onChange={(event) => change({ title: event.target.value })}
            placeholder="Коротко и по делу"
            autoComplete="off"
          />
          <label htmlFor={idBase + "-summary"}>Суть</label>
          <textarea
            id={idBase + "-summary"}
            rows={3}
            value={draft.summary}
            disabled={!isOpen}
            onChange={(event) => change({ summary: event.target.value })}
            placeholder="Зачем это нужно и что должно получиться"
          />
          <button type="button" className="go-sidebar-primary-btn" disabled={!isOpen || draft.isSaving} onClick={save}>
            {draft.isSaving ? "Сохраняем…" : draft.kind === "idea" ? "Сохранить идею" : "Сохранить этап"}
          </button>
        </div>
      </section>

      <PlaybooksCard />
    </div>
  );
}

function GraphOrchestratorSidebarView(props: {
  projectId: string | null;
  threadId: string | null;
  isLoading?: boolean;
}): React.JSX.Element {
  // A chat always has a project. Without this every tab would speak of all projects and change what holds in all of them.
  const isProjectUnknown = props.threadId !== null && props.projectId === null;
  const [activeTab, setActiveTab] = useState<SidebarTabId>("project");
  const idBase = useId();
  const composer = useComposerOfScreen(props);
  const target = targetOfScreen(props, composer);
  const passport = useProjectPassport(target);
  const navigate = useOptionalNavigate();
  const panel = useOptionalAppPanel();
  const prompt = useAction(keyOfTarget(target), "Не удалось написать в чат");

  const writePrompt = useCallback((text: string, options?: { autoSubmit?: boolean }) => {
    const closeMobilePanel = (): void => {
      if (panel !== null && typeof window !== "undefined" && window.innerWidth < 900) {
        try {
          panel.close();
        } catch {
          // Best-effort close on narrow viewports.
        }
      }
    };
    void prompt.run("prompt", async () => composer === null
      ? { ok: false, error: "На этом экране нет поля ввода этого чата." }
      : writeToChat(composer, text, { send: options?.autoSubmit === true, onWritten: closeMobilePanel }));
  }, [composer, panel, prompt]);

  return (
    <div className="go-sidebar-panel" role="region" aria-label="Граф-оркестратор">
      <div className="go-sidebar-header">
        <div className="go-sidebar-brand">
          <span className="go-sidebar-brand-mark" aria-hidden="true">
            <BbIcon name="Layers" className="go-sidebar-brand-icon" />
          </span>
          <div className="go-sidebar-brand-copy">
            <strong>Граф</strong>
            <span>Управление проектом</span>
          </div>
        </div>
        <div className="go-sidebar-header-tools">
          <StatusPill connection={passport.connection} />
          {navigate !== null ? (
            <button
              type="button"
              className="go-sidebar-icon-btn"
              aria-label="Открыть полную панель граф-оркестратора"
              title="Открыть полную панель"
              onClick={() => navigate.toPluginPanel(MAIN_PAGE)}
            >
              <BbIcon name="ExternalLink" className="go-sidebar-inline-icon" aria-hidden="true" />
            </button>
          ) : null}
          {navigate !== null ? (
            <button
              type="button"
              className="go-sidebar-icon-btn"
              aria-label="Настройки граф-оркестратора"
              title="Настройки плагина"
              onClick={() => navigate.experimental_toSettings()}
            >
              <BbIcon name="Settings" className="go-sidebar-inline-icon" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>

      <TabBar<SidebarTabId>
        label="Разделы граф-оркестратора" tabs={SIDEBAR_TABS} active={activeTab} idBase={idBase} panelId={idBase + "-panel"}
        onSelect={setActiveTab} className="go-sidebar-tabs" tabClass="go-sidebar-tab" activeTabClass="go-sidebar-tab-on"
      />

      {prompt.error !== "" ? <div className="go-sidebar-error" role="alert">{prompt.error}</div> : null}
      {prompt.notice !== "" ? <p className="go-sidebar-notice" role="status">{prompt.notice}</p> : null}

      <div
        className="go-sidebar-body"
        role="tabpanel"
        id={idBase + "-panel"}
        aria-labelledby={idBase + "-tab-" + activeTab}
      >
        {isProjectUnknown ? <p className="go-sidebar-muted" role="status">{props.isLoading === true
          ? "Узнаём, к какому проекту относится этот чат…"
          : "Не удалось узнать, к какому проекту относится этот чат. Закройте панель и откройте её снова."}</p> : null}
        {!isProjectUnknown && activeTab === "project" ? (
          <ProjectTab
            projectId={props.projectId}
            reading={passport}
            promptAvailable={composer !== null}
            onPrompt={writePrompt}
          />
        ) : null}
        {!isProjectUnknown && activeTab === "work" ? (
          <WorkTab projectId={props.projectId} threadId={props.threadId} passport={passport.data} />
        ) : null}
        {!isProjectUnknown && activeTab === "models" ? <ModelsTab key={props.projectId} projectId={props.projectId} /> : null}
        {!isProjectUnknown && activeTab === "plan" ? (
          <PlanTab target={target} reading={passport} />
        ) : null}
      </div>
    </div>
  );
}

export function ThreadRightSidebarPanel(props: ExperimentalThreadTabProps): React.JSX.Element {
  const page = useBbContext();
  const threadState = useOptionalThreadState(props.threadId);
  const composer = useComposerOfScreen({ projectId: null, threadId: props.threadId });
  // The page may show another chat beside this panel; its project says nothing about this one.
  const projectId = threadState?.status === "ready"
    ? threadState.thread.projectId : composer?.scope.projectId ?? (page.threadId === props.threadId ? page.projectId : null);
  return <GraphOrchestratorSidebarView projectId={projectId} threadId={props.threadId} isLoading={threadState?.status === "loading"} />;
}

export function NewThreadRightSidebarPanel(props: PluginNewThreadPanelProps): React.JSX.Element {
  const page = useBbContext();
  const composer = useComposerOfScreen({ projectId: null, threadId: null });
  const projectId = composer?.selection?.projectId ?? props.projectId ?? composer?.scope.projectId ?? page.projectId;
  return <GraphOrchestratorSidebarView projectId={projectId ?? null} threadId={null} />;
}
