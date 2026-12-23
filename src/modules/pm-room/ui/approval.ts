/** What the owner approves. The same object is shown and sent, so nobody can approve what was not on the screen. */
import type { HandoffStartPipelineOutput } from "@/src/contracts/handoff-schemas";
import type { AbcOption, ApproveDiscoveryBriefOutput, DiscoveryBriefRecord } from "@/src/contracts/pm-schemas";
import { refusalWords } from "./run-words";

export interface Approval {
  readonly brief: DiscoveryBriefRecord;
  /** Null when the brief offers no variants. */
  readonly option: AbcOption | null;
  /** Another variant was recommended than the one that is approved here. */
  readonly recommendedInstead: AbcOption | null;
}

/** Null when the chosen variant is not among those the brief offers: then there is nothing to show and to approve. */
export function approvalOf(brief: DiscoveryBriefRecord): Approval | null {
  const recommended = brief.options.find((option) => option.recommended) ?? brief.options[0] ?? null;
  const option = brief.selectedOptionId === null
    ? recommended : brief.options.find(({ id }) => id === brief.selectedOptionId) ?? null;
  if (option === null && brief.selectedOptionId !== null) return null;
  return { brief, option, recommendedInstead: recommended !== null && recommended.id !== option?.id ? recommended : null };
}

/** The limit of `goal` in `handoffStartPipelineInputSchema`. */
export const GOAL_MAX_CHARS = 12000;

const list = (heading: string, items: readonly string[]): string[] =>
  items.length === 0 ? [] : [heading + "\n" + items.map((item) => "- " + item).join("\n")];

/**
 * The request of a run, made from the brief as the server stored it on approval: the solution, its files and its limits
 * are part of what the owner said yes to. Null when even the binding parts are longer than a run takes.
 */
export function goalOfApprovedBrief(brief: DiscoveryBriefRecord): string | null {
  const option = approvalOf(brief)?.option ?? null;
  const binding = [
    brief.problemStatement.trim() === "" ? brief.title : brief.problemStatement.trim(),
    ...(option === null ? [] : ["Approved solution " + option.id + ": " + option.title + "\n" + option.summary]),
    ...list("Files it is about:", [...new Set([...brief.targetPaths, ...(option?.touchedPaths ?? [])])]),
    ...list("Limits set by the owner:", brief.noGos),
  ];
  const background = [
    ...list("Accepted with this solution:", option?.tradeOffs ?? []),
    ...(brief.rollbackStrategy.trim() === "" ? [] : ["How it can be undone: " + brief.rollbackStrategy.trim()]),
  ];
  return [[...binding, ...background], binding].map((parts) => parts.join("\n\n")).find((goal) => goal.length <= GOAL_MAX_CHARS) ?? null;
}

const APPROVAL_REFUSALS: Record<string, string> = {
  brief_not_found: "этого предложения больше нет",
  stale_or_mismatched_brief_sha: "предложение изменилось, прочитайте его заново",
  place_unknown: "неизвестно, в какой папке и на каком компьютере лежит проект. Одобрите из чата, который работает в папке проекта, или попросите агента назвать её",
  workspace_binding_mismatch: "предложение сделано для другой папки или другого компьютера",
  handoff_persistence_failed: "одобрение не записалось. Нажмите ещё раз",
};

/** What a proposal lacks before it can be approved. Only the agent that wrote it can mend that. */
const GATE_REASONS: Record<string, string> = {
  missing_problem_or_rollback: "не сказано, какую задачу решает работа или как вернуть всё назад",
  missing_no_gos: "не названо, чего делать нельзя",
  duplicate_option_ids: "варианты обозначены неверно",
  invalid_option_count: "вариантов слишком мало или слишком много",
  invalid_recommended_count: "агент должен советовать ровно один вариант",
  all_options_exceed_appetite: "ни один вариант не укладывается в отведённое время",
  invalid_selected_option: "вариант не выбран",
  selected_option_exceeds_appetite: "выбранный вариант не укладывается в отведённое время",
  missing_greenfield_walking_skeleton: "в новом проекте сначала нужен простой работающий образец, а его в предложении нет",
  missing_ui_sketch_artifact: "в папке проекта нет наброска экрана",
  awaiting_owner_approval: "нет вашего одобрения",
};

export function approvalRefusal({ reasonCode, blockingReasons }: Pick<ApproveDiscoveryBriefOutput, "reasonCode" | "blockingReasons">): string {
  if (reasonCode === "start_in_progress") return "Отказаться уже нельзя: работа запускается. Когда она появится в списке, её можно поставить на паузу.";
  const known = APPROVAL_REFUSALS[reasonCode ?? ""];
  if (known !== undefined) return "Не одобрено: " + known + ".";
  const reasons = blockingReasons.length > 0 ? blockingReasons : [reasonCode ?? "сервер не назвал причину"];
  return "Не одобрено: " + reasons.map((reason) => GATE_REASONS[reason] ?? APPROVAL_REFUSALS[reason] ?? reason).join("; ") +
    ". Попросите агента в чате исправить это и предложить заново.";
}

/** Null once the run is there, also when an earlier attempt has started it. */
export function startRefusal(answer: Pick<HandoffStartPipelineOutput, "ok" | "reasonCode" | "message">): string | null {
  return answer.ok || answer.reasonCode === "pipeline_already_exists" ? null : refusalWords(answer);
}
