import { useCallback, useEffect } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { HandoffGetStatusOutput, HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { chatOf } from "@/src/contracts/stage-keys";
import { liveCheckLines, revertNotice } from "./graph-orch-directive-card";
import { MAIN_PAGE, subPathOf } from "./main-page-links";
import { ModelProviderLogo, resolveModelDisplay, useOptionalProviderCatalog } from "./model-display";
import { useOptionalNavigate } from "./optional-bb";
import { Fold } from "./panel-parts";
import { isStageChat, phasesOfRun, workersOf } from "./run-phases";
import { RunPlan } from "./run-plan";
import { ROUTE_WORDS, STAGE_WORDS, stateWordsOf } from "./run-words";
import { changesWork } from "./runs";
import { useTargetData } from "./target-data";
import { lengthInWords, useNow } from "./time";

export interface RunDetail {
  /** The latest state known, from the list or from the run itself. Null until one of them is here. */
  run: HandoffPipelineRecord | null;
  /** The run as it was last read by itself. A list leaves out what its plan says. */
  inFull: HandoffPipelineRecord | null;
  stageThreads: readonly HandoffStageThreadRecord[];
  /** Whether run and stages are of one state and of the latest one. Only then do they say what a button would do. */
  isCurrent: boolean;
  error: string;
  refresh(): Promise<void>;
}

export function useRunDetail(runId: string, listed: HandoffPipelineRecord | null): RunDetail {
  const rpc = useRpc<typeof rpcContract>();
  const { data, error, refresh, hear } = useTargetData<HandoffGetStatusOutput>(
    "run", runId, () => rpc.call("handoffGetStatus", { runId }), "Не удалось узнать, на каком этапе работа",
  );
  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    const { runId: changed } = (payload ?? {}) as { runId?: unknown };
    if (changesWork(payload) && (changed === undefined || changed === runId)) hear(payload);
  }, [hear, runId]));
  const known = data?.pipeline ?? null;
  const isBehind = known !== null && listed !== null && known.updatedAt < listed.updatedAt;
  // The list may hear of a new state when the event of this run was missed.
  useEffect(() => { if (isBehind) void refresh(); }, [isBehind, listed?.updatedAt, refresh]);
  return { run: known === null || isBehind ? listed : known, inFull: known, stageThreads: data?.stageThreads ?? [], isCurrent: known !== null && !isBehind && error === "", error, refresh };
}

/** At which stage a run is and who works on it. For a run by itself and for the part of a plan it carries out. */
export function RunNow({ detail }: { detail: RunDetail }): React.JSX.Element {
  const navigate = useOptionalNavigate();
  const providers = useOptionalProviderCatalog();
  const now = useNow();
  const { run, stageThreads, error, refresh } = detail;
  const workers = run === null ? [] : workersOf(run, stageThreads);
  return (
    <>
      {error === "" ? null : (
        <p className="go-sidebar-error" role="alert">
          {error} <button type="button" className="go-sidebar-small-btn" onClick={() => void refresh()}>Проверить ещё раз</button>
        </p>
      )}
      {run === null ? null : (
        <ol className="go-panel-phases" aria-label="Этапы">
          {phasesOfRun(run, stageThreads).map(({ id, label, state }) => (
            <li key={id} className={"go-panel-phase-" + state} aria-current={state === "now" ? "step" : undefined}><span>{state === "done" ? "✓ " : ""}{label}</span></li>
          ))}
        </ol>
      )}
      {workers.length === 0 ? null : (
        <ul className="go-panel-workers" aria-label="Кто работает">
          {workers.map(({ record, doing }) => {
            const model = resolveModelDisplay(record, providers);
            const words = [doing, ...(model === null || model.isLocalCheck ? [] : [model.modelLabel]), lengthInWords(now - record.createdAt)].join(" · ");
            return (
              <li key={record.stageThreadId}>
                <i aria-hidden="true" /><span>{words}</span>
                {navigate === null || !isStageChat(record) ? null : (
                  <button type="button" aria-label={"Открыть чат: " + words} onClick={() => navigate.toThread(chatOf(record.threadId), { split: true })}>чат ↗</button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

const CHIP_LOOKS = { running: "●", warn: "!", done: "✓" } as const;
const lookOf = ({ status, verdict }: HandoffStageThreadRecord): keyof typeof CHIP_LOOKS =>
  status === "running" ? "running" : status === "failed" || verdict === "fail" || verdict === "blocked" ? "warn" : "done";

/** Everything somebody may want to know who understands the work: every chat, the tasks with their points, what went wrong. */
export function RunMore({ detail: { run, inFull, stageThreads } }: { detail: RunDetail }): React.JSX.Element | null {
  const navigate = useOptionalNavigate();
  const providers = useOptionalProviderCatalog();
  if (run === null) return null;
  const chats = stageThreads.filter(isStageChat);
  return (
    <Fold title="Подробнее">
      {() => (
        <>
          <p className="go-sidebar-muted">{ROUTE_WORDS[run.routeKind]} · {STAGE_WORDS[run.stage]} · {stateWordsOf(run).toLowerCase()}{run.fixRound > 0 ? " · кругов исправлений: " + String(run.fixRound) : ""}</p>
          {run.error === null ? null : <p className="go-sidebar-error">{run.error}</p>}
          {liveCheckLines(run).map((line) => <p key={line} className="go-sidebar-muted">{line}</p>)}
          {run.revert ? <p className="go-sidebar-muted">{revertNotice(run)}</p> : null}
          {inFull === null ? null : <RunPlan pipeline={inFull} stageThreads={stageThreads} />}
          {navigate === null || chats.length === 0 ? null : (
            <div className="go-live-step-threads go-sidebar-stage-links" role="group" aria-label="Чаты этапов">
              {chats.map((record) => {
                const model = resolveModelDisplay(record, providers);
                const look = lookOf(record);
                return (
                  <button
                    key={record.threadId} type="button" className={"go-live-thread-chip go-live-thread-chip-" + look}
                    title={"Открыть чат: " + record.stageKey + (model === null ? "" : " · " + model.modelLabel)}
                    onClick={() => navigate.toThread(chatOf(record.threadId), { split: true })}
                  >
                    {model === null ? null : <ModelProviderLogo entry={model} className="go-model-icon" />}
                    <span>{record.nodeId ?? STAGE_WORDS[record.stage]}</span>
                    <span className="go-live-thread-chip-dot" aria-hidden="true">{CHIP_LOOKS[look]}</span>
                  </button>
                );
              })}
            </div>
          )}
          {navigate === null ? null : (
            <button
              type="button" className="go-sidebar-small-btn"
              onClick={() => navigate.toPluginPanel(MAIN_PAGE, { subPath: subPathOf({ tab: "runs", runId: run.runId }) })}
            >
              Открыть на всей странице
            </button>
          )}
        </>
      )}
    </Fold>
  );
}
