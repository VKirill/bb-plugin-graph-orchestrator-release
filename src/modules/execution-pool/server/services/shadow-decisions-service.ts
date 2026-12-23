/** Asks the fast model next to a run. The run never waits for it and never learns the answer. */
import type { HandoffPipelineRecord, HandoffRouteSize } from "@/src/contracts/handoff-schemas";
import type { ReviewFinding } from "@/src/contracts/stage-result-schemas";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import {
  decisionInput,
  findingQuestions,
  routeQuestions,
  summarizeShadow,
  type ShadowDecision,
  type ShadowQuestion,
  type ShadowSummary,
} from "../../models/shadow-decisions";
import type { GeminiDecisionsRepo } from "../repositories/gemini-decisions-repo";
import type { ShadowDecisionsSqliteRepo } from "../repositories/shadow-decisions-sqlite-repo";

type ShadowRun = Pick<HandoffPipelineRecord, "projectId" | "runId" | "title" | "goal">;

export interface ShadowDecisionsService {
  route(run: ShadowRun, today: { size: HandoffRouteSize; risk: "low" | "medium" | "high" }): void;
  findings(run: ShadowRun, threadId: string, findings: readonly ReviewFinding[]): void;
  report(limit: number): { summary: ShadowSummary[]; different: ShadowDecision[] };
}

export function createShadowDecisionsService(deps: {
  repo: ShadowDecisionsSqliteRepo;
  model: GeminiDecisionsRepo;
  /** Off unless the owner switched it on: the request leaves for an outside service. */
  isOn: () => Promise<boolean>;
  nowFn?: () => number;
  logger?: StructuredLogger;
}): ShadowDecisionsService {
  const logger = deps.logger ?? createLogger("ShadowDecisionsService");
  const nowFn = deps.nowFn ?? (() => Date.now());

  /** How many forms a review handed in. Only the answers about its last one count. */
  const forms = new Map<string, number>();

  async function ask(run: ShadowRun, questions: readonly ShadowQuestion[], store: (decisions: ShadowDecision[]) => void): Promise<void> {
    if (!await deps.isOn()) return;
    if (questions.length === 0) return store([]);
    const startedAt = nowFn();
    const result = await deps.model.ask(decisionInput(run), Object.fromEntries(questions.map(({ question }, index) => ["q" + String(index), question])));
    const latencyMs = Math.max(0, nowFn() - startedAt);
    store(questions.map(({ kind, subject, today, decide }, index) => {
      const answer = result.ok ? result.answers["q" + String(index)] : undefined;
      const proposed = answer === undefined ? null : decide(answer);
      return {
        projectId: run.projectId, runId: run.runId, kind, subject, today, proposed,
        answer: answer === undefined ? null : answer.type === "choice" ? answer.choice : answer.noul.toFixed(3),
        confidence: answer?.confidence ?? null, latencyMs, createdAt: startedAt,
        error: proposed !== null ? null : result.ok ? "no usable answer" : result.error,
      };
    }));
  }

  function inTheBackground(run: ShadowRun, questions: readonly ShadowQuestion[], store: (decisions: ShadowDecision[]) => void): void {
    void ask(run, questions, store).catch((error: unknown) => {
      logger.warn("ask", "A shadow answer was not stored", { runId: run.runId, error: error instanceof Error ? error.message : String(error) });
    });
  }

  return {
    route: (run, today) => inTheBackground(run, routeQuestions(today), (decisions) => deps.repo.save(decisions)),
    findings(run, threadId, findings) {
      const form = (forms.get(threadId) ?? 0) + 1;
      forms.set(threadId, form);
      inTheBackground(run, findingQuestions(threadId, findings), (decisions) => {
        if (forms.get(threadId) === form) deps.repo.replaceFindings(run.runId, threadId, decisions);
      });
    },
    report(limit) {
      const decisions = deps.repo.list(limit);
      return { summary: summarizeShadow(decisions), different: decisions.filter(({ today, proposed }) => proposed !== null && proposed !== today) };
    },
  };
}
