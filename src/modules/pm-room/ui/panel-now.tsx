import { useCallback, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { BigPlan } from "@/src/contracts/big-plan-schemas";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import type { PmGetProjectPassportOutput } from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { bigPlanOfRun, howFar, needsOfOwner, PLAN_STATUS_WORDS, PlanInPanel, PlanNeedsInPanel, useEveryBigPlan } from "@/src/modules/big-plan/ui";
import { BriefApprovalCard, placeOfProposals, useBriefApprovals } from "./brief-approval";
import { MAIN_PAGE, subPathOf } from "./main-page-links";
import { sortWork, type Work } from "./now-work";
import { useOptionalNavigate } from "./optional-bb";
import { Fold, PanelGroup, WorkCard, WorkLine } from "./panel-parts";
import { RunMore, RunNow, useRunDetail } from "./run-in-panel";
import { phaseOfRun, stepsOfRun } from "./run-phases";
import { type PressControl, RunStop, useRunControl } from "./run-stop";
import { plural, stateWordsOf } from "./run-words";
import { changesWork, useEveryRun } from "./runs";
import { useAction, useTargetData } from "./target-data";
import { lengthInWords, useNow } from "./time";
import { toDoOf } from "./to-do";
import { ToDoList } from "./to-do-list";

const ENDED_SHOWN = 10;
const TO_DO_SHOWN = 3;

const keyOf = ({ plan, run }: Work): string => (plan === undefined ? "run " + run.runId : "plan " + plan.planId);
const dayOf = (timestamp: number): string => new Date(timestamp).toLocaleDateString("ru-RU", { day: "numeric", month: "long" });

interface RunCardProps { listed: HandoffPipelineRecord; isBusy: boolean; onPress: PressControl }

/** The question of a run, whole, with its answer field and its buttons, or finished work that is still to be released. */
function RunNeed({ listed, title, isBusy, onPress, threadId }: RunCardProps & { title: string; threadId: string | null }): React.JSX.Element {
  const navigate = useOptionalNavigate();
  const { run, stageThreads, isCurrent, error, refresh } = useRunDetail(listed.runId, listed);
  const shown = run ?? listed;
  const { parentThreadId } = shown;
  return (
    <div className="go-panel-card go-panel-need" role="group" aria-label={title}>
      <strong>{title}</strong>
      {error === "" ? null : (
        <p className="go-sidebar-error" role="alert">
          {error} <button type="button" className="go-sidebar-small-btn" onClick={() => void refresh()}>Проверить ещё раз</button>
        </p>
      )}
      <RunStop
        pipeline={shown} stageThreads={isCurrent ? stageThreads : null} busy={isBusy} onPress={onPress}
        buttonClass="go-sidebar-small-btn" mainButtonClass="go-sidebar-small-btn go-panel-main-btn"
      />
      {parentThreadId === null || parentThreadId === threadId || navigate === null ? null : (
        <button type="button" className="go-sidebar-small-btn" onClick={() => navigate.toThread(parentThreadId, { split: true })}>Открыть чат</button>
      )}
    </div>
  );
}

function RunInPanel({ listed, isBusy, onPress }: RunCardProps): React.JSX.Element {
  const detail = useRunDetail(listed.runId, listed);
  const run = detail.run ?? listed;
  return (
    <WorkCard
      title={run.title} steps={stepsOfRun(run, detail.stageThreads)} stepsAre={["задача", "задачи", "задач"]}
      foot={(
        <>
          {run.status === "awaiting_human" ? null : (
            <RunStop
              pipeline={run} stageThreads={detail.isCurrent ? detail.stageThreads : null} busy={isBusy} onPress={onPress}
              buttonClass="go-sidebar-small-btn" mainButtonClass="go-sidebar-small-btn go-panel-main-btn"
            />
          )}
          <RunMore detail={detail} />
        </>
      )}
    >
      {run.status === "awaiting_human" ? <p className="go-plan-says">Стоит и ждёт вас: вопрос выше.</p>
        : run.status === "paused" ? <p className="go-plan-says">На паузе</p> : null}
      <RunNow detail={detail} />
    </WorkCard>
  );
}

/** What goes on while the owner talks with the agent: what is asked of them, what this chat has begun, and the rest in short. */
export function NowTab({ projectId, threadId, passport, promptAvailable, onPrompt }: {
  projectId: string;
  threadId: string | null;
  passport: PmGetProjectPassportOutput | null;
  promptAvailable: boolean;
  onPrompt(text: string): void;
}): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useOptionalNavigate();
  const now = useNow();
  const everyRun = useEveryRun(projectId);
  const everyPlan = useEveryBigPlan(projectId);
  const proposals = useTargetData(projectId, () => rpc.call("pmListDiscoveryBriefs", { status: "awaiting_approval", projectId }), "Не удалось загрузить предложения");
  const { refresh: refreshRuns } = everyRun;
  const { refresh: refreshProposals } = proposals;
  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    // An approved proposal leaves the list once its run is there.
    if (changesWork(payload)) void refreshProposals();
  }, [refreshProposals]));
  const refresh = useCallback(async () => { await Promise.all([refreshRuns(), refreshProposals()]); }, [refreshProposals, refreshRuns]);
  const action = useAction(projectId, "Не удалось изменить работу");
  const press = useRunControl(action, refresh);
  const approvals = useBriefApprovals({ targetKey: projectId, place: placeOfProposals(projectId, passport), parentThreadId: threadId, refresh });
  const [showsAllEnded, setShowsAllEnded] = useState(false);

  const isLoading = [everyRun, everyPlan].some(({ data, error }) => data === null && error === "");
  const work = sortWork(isLoading || everyRun.data === null ? { open: [], finished: [] } : everyRun.data, everyPlan.data ?? [], threadId, now);
  const briefs = proposals.data ?? [];
  const asked = briefs.length + work.needs.reduce((count, { plan }) => count + (plan === undefined ? 1 : needsOfOwner(plan).length), 0);
  const [first] = work.here;
  const { ahead } = passport === null ? { ahead: [] } : toDoOf(passport);
  const problems = [everyRun, everyPlan, proposals].filter(({ error }) => error !== "");
  const ofPlan = { action, refresh: everyPlan.refresh, threadId };
  const ofRun = { isBusy: action.busy !== null, onPress: press };

  const toRun = ({ runId }: HandoffPipelineRecord) => (navigate === null ? null : () => navigate.toPluginPanel(MAIN_PAGE, { subPath: subPathOf({ tab: "runs", runId }) }));
  const toChat = (thread: string | null, orElse: (() => void) | null) => (thread === null || navigate === null ? orElse : () => navigate.toThread(thread, { split: true }));
  const toPage = navigate === null ? null : () => navigate.toPluginPanel(MAIN_PAGE);
  const lengthOf = ({ createdAt }: BigPlan | HandoffPipelineRecord): string => lengthInWords(now - createdAt);
  const sinceOf = (work: BigPlan | HandoffPipelineRecord): string => (work.status === "running" ? "идёт " + lengthOf(work) : "начато " + lengthOf(work) + " назад");

  return (
    <div className="go-panel-tab">
      {[action.notice, approvals.action.notice].filter((text) => text !== "").map((text) => <p key={text} className="go-sidebar-notice" role="status">{text}</p>)}
      {[action.error, approvals.action.error].filter((text) => text !== "").map((text) => <div key={text} className="go-sidebar-error" role="alert">{text}</div>)}
      {problems.map(({ error, loading, refresh: again }) => (
        <div key={error} className="go-sidebar-error" role="alert">
          {error} <button type="button" className="go-sidebar-small-btn" disabled={loading} onClick={() => void again()}>Загрузить ещё раз</button>
        </div>
      ))}
      {isLoading ? <p className="go-sidebar-muted">Узнаём, что сейчас происходит…</p> : null}

      {asked === 0 ? null : (
        <PanelGroup title="Нужно от вас" side={asked}>
          {work.needs.map((need) => (need.plan === undefined
            ? <RunNeed key={keyOf(need)} listed={need.run} title={bigPlanOfRun(need.run, everyPlan.data ?? [])?.title ?? need.run.title} threadId={threadId} {...ofRun} />
            : <PlanNeedsInPanel key={keyOf(need)} plan={need.plan} onPrompt={promptAvailable ? onPrompt : null} {...ofPlan} />))}
          {briefs.map((brief) => (
            <BriefApprovalCard
              key={brief.briefId} brief={brief} approvals={approvals}
              buttonClass="go-sidebar-small-btn" mainButtonClass="go-sidebar-small-btn go-panel-main-btn"
            />
          ))}
        </PanelGroup>
      )}

      {isLoading || everyRun.data === null ? null : (
        <PanelGroup title="В этом чате" side={first === undefined ? undefined : sinceOf(first.plan ?? first.run)}>
          {work.here.map((item) => (item.plan === undefined
            ? <RunInPanel key={keyOf(item)} listed={item.run} {...ofRun} />
            : <PlanInPanel key={keyOf(item)} plan={item.plan} runs={everyRun.data?.open ?? []} {...ofPlan} />))}
          {first !== undefined ? null : (
            <div className="go-panel-card">
              <p>Здесь сейчас ничего не делается. Напишите в чат, что вам нужно{ahead.length === 0 ? "." : ", или возьмите что-нибудь из списка дел."}</p>
              <ToDoList items={ahead.slice(0, TO_DO_SHOWN)} promptAvailable={promptAvailable} onPrompt={onPrompt} />
            </div>
          )}
        </PanelGroup>
      )}

      {work.elsewhere.length === 0 ? null : (
        <PanelGroup title="В других чатах проекта" side={work.elsewhere.length}>
          <div className="go-panel-card go-panel-lines">
            {work.elsewhere.map((item) => (item.plan === undefined ? (
              <WorkLine
                key={keyOf(item)} title={item.run.title} onOpen={toChat(item.run.parentThreadId, toRun(item.run))}
                facts={(item.run.status === "running" ? phaseOfRun(item.run) : stateWordsOf(item.run)) + " · " + lengthOf(item.run)}
              />
            ) : (
              <WorkLine
                key={keyOf(item)} title={item.plan.title} onOpen={toChat(item.plan.parentThreadId, toPage)}
                facts={(item.plan.status === "paused" ? "План на паузе, сделано " : "План, сделано ") + howFar(item.plan) + " · " + lengthOf(item.plan)}
              />
            )))}
          </div>
        </PanelGroup>
      )}

      {work.ended.length + work.forgotten.length === 0 ? null : (
        <div className="go-panel-card go-panel-folds">
          {work.ended.length === 0 ? null : (
            <Fold title="Закончено" side={(everyRun.data?.isCut === true ? "больше " : "") + plural(work.ended.length, "работа", "работы", "работ")}>
              {() => (
                <>
                  {work.ended.slice(0, showsAllEnded ? undefined : ENDED_SHOWN).map((item) => (item.plan === undefined ? (
                    <WorkLine
                      key={keyOf(item)} title={item.run.title} onOpen={toRun(item.run)}
                      facts={stateWordsOf(item.run) + " · " + dayOf(item.run.completedAt ?? item.run.updatedAt)}
                    />
                  ) : (
                    <WorkLine
                      key={keyOf(item)} title={item.plan.title} onOpen={toPage}
                      facts={"План " + PLAN_STATUS_WORDS[item.plan.status].toLowerCase() + ", сделано " + howFar(item.plan) + " · " + dayOf(item.plan.endedAt ?? item.plan.updatedAt)}
                    />
                  )))}
                  {showsAllEnded || work.ended.length <= ENDED_SHOWN ? null : (
                    <button type="button" className="go-sidebar-small-btn" onClick={() => setShowsAllEnded(true)}>Показать ещё {work.ended.length - ENDED_SHOWN}</button>
                  )}
                </>
              )}
            </Fold>
          )}
          {work.forgotten.length === 0 ? null : (
            <Fold title="Давно без движения" side={plural(work.forgotten.length, "работа", "работы", "работ")}>
              {() => work.forgotten.map((run) => (
                <WorkLine key={run.runId} title={run.title} facts={stateWordsOf(run) + " · " + dayOf(run.updatedAt)} onOpen={toRun(run)} />
              ))}
            </Fold>
          )}
        </div>
      )}
    </div>
  );
}
