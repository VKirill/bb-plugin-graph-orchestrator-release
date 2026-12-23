import { useCallback } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "@/src/contracts/rpc";
import { BriefApprovalCard, placeOfProposals, useBriefApprovals } from "./brief-approval";
import { keyOfTarget, type ScreenTarget } from "./composer-target";
import { useOptionalNavigate } from "./optional-bb";
import { usePlanItem } from "./plan-item";
import { AboutProject } from "./project-card";
import { ProjectChoice, SectionChoice, useChosenProject, useChosenSection } from "./project-choice";
import { ProjectFacts, SetupSteps, SeveralProjects } from "./project-facts";
import { CONNECTION_WORDS, type ProjectPassport, setupOf, useProjectPassport } from "./project-passport";
import { PROJECT_ALIGN_PROMPT } from "../models/ready-requests";
import { plural } from "./run-words";
import { useTargetData } from "./target-data";
import { openChatWith } from "./write-to-chat";

function isBriefPayload(payload: unknown): boolean {
  const kind = (payload as { kind?: unknown } | null)?.kind;
  return kind === "brief-updated" || kind === "g1-approved";
}

function isRunPayload(payload: unknown): boolean {
  const type = (payload as { type?: unknown } | null)?.type;
  return typeof type === "string" && type.startsWith("handoff.");
}

const MILESTONE_WORDS = { done: "готово", in_progress: "в работе", pending: "ждёт" } as const;

function PlanAndIdeas({ reading, target }: { reading: ProjectPassport; target: ScreenTarget }): React.JSX.Element {
  const { data: passport, refresh } = reading;
  const { draft, isOpen, change, save } = usePlanItem(target, passport, refresh);

  return (
    <section className="go-card go-planning-card" aria-label="План и идеи">
      <div className="go-card-head-row">
        <div>
          <h3 className="go-section-title">План и идеи</h3>
          <p className="go-muted">
            Идея или этап плана сохранятся в проекте. Работа по ним не начнётся.
          </p>
        </div>
        <span className="go-badge">
          {plural(passport?.roadmapMilestones.length ?? 0, "этап", "этапа", "этапов")} · {plural(passport?.ideasCount ?? 0, "идея", "идеи", "идей")}
        </span>
      </div>
      <div className="go-planning-form">
        <div className="go-field go-planning-kind">
          <label htmlFor="go-planning-kind">Что это</label>
          <select
            id="go-planning-kind"
            value={draft.kind}
            disabled={!isOpen}
            onChange={(event) => change({ kind: event.target.value as "idea" | "milestone" })}
          >
            <option value="idea">Идея</option>
            <option value="milestone">Этап плана</option>
          </select>
        </div>
        <div className="go-field">
          <label htmlFor="go-planning-title">Название</label>
          <input
            id="go-planning-title"
            type="text"
            value={draft.title}
            disabled={!isOpen}
            onChange={(event) => change({ title: event.target.value })}
            autoComplete="off"
          />
        </div>
        <div className="go-field">
          <label htmlFor="go-planning-summary">Суть</label>
          <input
            id="go-planning-summary"
            type="text"
            value={draft.summary}
            disabled={!isOpen}
            onChange={(event) => change({ summary: event.target.value })}
            autoComplete="off"
          />
        </div>
        <button
          type="button"
          className="go-btn go-btn-primary go-planning-save"
          disabled={!isOpen || draft.isSaving || draft.title.trim() === ""}
          onClick={save}
        >
          {draft.isSaving ? "Сохраняем…" : draft.kind === "idea" ? "Сохранить идею" : "Сохранить этап"}
        </button>
      </div>
      {draft.error !== "" ? <div className="go-error" role="alert">{draft.error}</div> : null}
      {draft.notice !== "" ? <p className="go-save-notice" role="status">{draft.notice}</p> : null}
      {passport !== null && passport.roadmapMilestones.length > 0 ? (
        <ul className="go-roadmap-preview">
          {passport.roadmapMilestones.slice(0, 4).map((milestone) => (
            <li key={milestone.id}>
              <span className="go-badge">{milestone.id}</span>
              <span>{milestone.title}</span>
              <span className="go-muted">{MILESTONE_WORDS[milestone.status]}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/** One door to the setup of a project: a chat in which the agent looks, asks and writes. This page only shows what came of it. */
export function PmWorldModelTab(): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useOptionalNavigate();
  const project = useChosenProject();
  const section = useChosenSection(project.target);
  const { target } = section;
  const targetKey = keyOfTarget(target);
  const passportReading = useProjectPassport(target);
  const { data: passport, connection } = passportReading;
  const briefsReading = useTargetData(
    targetKey ?? "every project",
    () => rpc.call("pmListDiscoveryBriefs", {
      status: "awaiting_approval", ...(target === null ? {} : { projectId: target.projectId }),
    }),
    "Не удалось загрузить предложения",
  );
  const briefs = briefsReading.data ?? [];
  const waitsForRun = briefs.some(({ startPending }) => startPending === true);
  const refreshBriefs = briefsReading.refresh;
  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    // An approved proposal leaves the list once its run is there.
    if (isBriefPayload(payload) || (waitsForRun && isRunPayload(payload))) void refreshBriefs();
  }, [refreshBriefs, waitsForRun]));
  const approvals = useBriefApprovals({ targetKey: targetKey ?? "every project", place: placeOfProposals(target?.projectId ?? null, passport), parentThreadId: null, refresh: refreshBriefs });

  const setup = setupOf(connection);

  return (
    <section className="go-pm-world" aria-label="Проект и предложения">
      <header className="go-memory-header">
        <h2 className="go-card-title">Проект и предложения</h2>
        <p className="go-muted">Здесь видно, что оркестратор знает о проекте, и здесь вы одобряете его предложения.</p>
        <ProjectChoice project={project} everyProject="Все проекты" />
        <SectionChoice section={section} passport={passport} />
      </header>

      {approvals.action.notice === "" ? null : <p className="go-save-notice" role="status">{approvals.action.notice}</p>}

      <section className="go-card go-project-card" aria-label="Что известно о проекте">
        <div className="go-card-head-row">
          <h3 className="go-section-title">Что известно о проекте</h3>
          <span className={connection === "connected" ? "go-badge go-badge-quality" : "go-badge"}>{CONNECTION_WORDS[connection]}</span>
        </div>
        {passportReading.problem === "" ? null : <div className="go-error" role="alert">{passportReading.problem}</div>}
        {passportReading.error === "" ? null : (
          <div className="go-error" role="alert">
            {passportReading.error}{" "}
            <button type="button" className="go-btn go-btn-small" onClick={() => void passportReading.refresh()}>Проверить ещё раз</button>
          </div>
        )}
        {target === null ? (
          <p className="go-empty">
            {project.offered.length === 0
              ? "BB сейчас не называет проектов. Откройте любой чат проекта и вернитесь сюда."
              : "Выберите проект, чтобы увидеть, что о нём известно, или подключить его."}
          </p>
        ) : null}
        {connection === "several-projects" && passport !== null ? <SeveralProjects names={passport.projectsInside} /> : null}
        {passport === null || connection !== "connected" ? null : (
          <SetupSteps
            passport={passport} refresh={passportReading.refresh} buttonClass="go-btn go-btn-small"
            onAsk={navigate === null ? null : (prompt) => openChatWith(navigate, passport, prompt)}
          />
        )}
        {target === null || passport?.connected !== true || connection === "several-projects" ? null : (
          <AboutProject
            passport={passport} reading={passportReading} buttonClass="go-btn go-btn-small" mainButtonClass="go-btn go-btn-small go-btn-primary"
            onAsk={navigate === null ? null : (prompt) => openChatWith(navigate, passport, prompt)}
          >
            <ProjectFacts
              passport={passport}
              structureAction={navigate === null ? null : (
                <button type="button" className="go-btn go-btn-small" onClick={() => openChatWith(navigate, passport, PROJECT_ALIGN_PROMPT)}>
                  Привести код к этой схеме
                </button>
              )}
            />
          </AboutProject>
        )}
        {target === null || navigate === null || connection === "unknown" || connection === "several-projects" ? null : (
          <>
            <button
              type="button" className="go-btn go-btn-primary" disabled={passport === null}
              onClick={() => { if (passport !== null) openChatWith(navigate, passport, setup.prompt); }}
            >
              {setup.label}
            </button>
            <p className="go-muted">
              Откроется новый чат этого проекта с готовым текстом. Отправите его вы.
            </p>
          </>
        )}
      </section>

      {target === null ? null : <PlanAndIdeas target={target} reading={passportReading} />}

      <section className="go-card go-approvals" aria-label="Предложения на одобрение">
        <div className="go-card-head-row">
          <h3 className="go-section-title">Ждут вашего одобрения</h3>
          <button type="button" className="go-btn go-btn-small" onClick={() => void refreshBriefs()} disabled={briefsReading.loading}>
            {briefsReading.loading ? "Обновляем…" : "Обновить"}
          </button>
        </div>
        {[briefsReading.error, approvals.action.error].filter((text) => text !== "").map((text) => (
          <div key={text} className="go-error" role="alert">{text}</div>
        ))}
        {briefsReading.data !== null && briefs.length === 0 ? <p className="go-empty">Сейчас одобрять нечего.</p> : null}
        {briefs.map((brief) => (
          <BriefApprovalCard
            key={brief.briefId} brief={brief} approvals={approvals} canOnlyApprove
            buttonClass="go-btn" mainButtonClass="go-btn go-btn-primary"
          />
        ))}
      </section>
    </section>
  );
}
