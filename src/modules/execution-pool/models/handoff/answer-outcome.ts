/** What is kept of an agent's last message. The planner foresees it and the driver stores it, so both ask here. */
import type { HandoffStage } from "@/src/contracts/handoff-schemas";
import { STAGES_THAT_CHANGE_FILES } from "@/src/contracts/stage-keys";
import { boundResearchReport, RESEARCH_REPORT_STORED_CHARS } from "../handoff-prompts";
import type { StructuredHandoffVerdict } from "./types";
import { textBeforeHandoffStatus } from "./verdict-text";

const WRITES_A_POST: ReadonlySet<HandoffStage> = new Set(["content_draft", "content_revise"]);
/** What a model leaves in place of the post when it forgot it. A post of two words is a post. */
const NOTE = /^(?:done|ready|finished|completed|готово|сделано|(?:the |your )?(?:post|draft|text) (?:(?:is|has been) )?(?:ready|done|written|finished|revised)|i(?:'ve| have) (?:written|revised|finished|completed) (?:the|your) [\w ]{0,30}(?:post|draft|text)|(?:пост|текст|черновик) (?:готов|написан|переписан|подготовлен))[\p{P}\p{S}\p{M}\s]*$/iu;
export const NO_POST_BLOCKER = "The last message held no post: end with the whole text of the post, not with a note about it";

function reportWithSummary(report: string, summary: string | null): string | null {
  if (report === "") return summary;
  return summary === null || summary.trim() === "" || report.includes(summary) ? report : report + "\nStructured summary: " + summary;
}

export function outcomeOfAnswer(
  stage: HandoffStage,
  lastText: string | null,
  verdict: StructuredHandoffVerdict,
): StructuredHandoffVerdict {
  const report = textBeforeHandoffStatus(lastText);
  if (WRITES_A_POST.has(stage) && verdict.status === "pass" &&
    (report === "" || report === verdict.summary?.trim() || NOTE.test(report))) {
    // The post is the last message itself. A note in its place would be reviewed and published as the post.
    return { ...verdict, status: "fail", blockers: [NO_POST_BLOCKER] };
  }
  if (WRITES_A_POST.has(stage)) return report === "" ? verdict : { ...verdict, summary: report };
  if (stage === "research_fanout") {
    return report === "" ? verdict : { ...verdict, summary: boundResearchReport(report, RESEARCH_REPORT_STORED_CHARS) };
  }
  return STAGES_THAT_CHANGE_FILES.has(stage) ? { ...verdict, summary: reportWithSummary(report, verdict.summary) } : verdict;
}
