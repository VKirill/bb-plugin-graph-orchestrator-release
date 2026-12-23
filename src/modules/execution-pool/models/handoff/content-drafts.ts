/** Finds the latest draft of a content run. */
import type { HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import type { HandoffPlannerEvent } from "./types";
import { textBeforeHandoffStatus } from "./verdict-text";

export function latestContentDraftText(
  stageThreads: readonly HandoffStageThreadRecord[],
  event?: HandoffPlannerEvent,
): string {
  if (event !== undefined && event.type === "thread.idle") {
    const eventRecord = stageThreads.find(record => record.threadId === event.threadId) ?? null;
    if (
      eventRecord !== null &&
      (eventRecord.stage === "content_draft" || eventRecord.stage === "content_revise")
    ) {
      const eventDraft = textBeforeHandoffStatus(event.lastAssistantText);
      if (eventDraft !== "") {
        return eventDraft;
      }
    }
  }
  let latest: HandoffStageThreadRecord | null = null;
  for (const record of stageThreads) {
    if (
      (record.stage === "content_draft" || record.stage === "content_revise") &&
      record.status === "completed" && record.verdict === "pass" &&
      record.summary !== null &&
      record.summary.trim() !== "" &&
      (latest === null || (record.completedAt ?? record.createdAt) >= (latest.completedAt ?? latest.createdAt))
    ) {
      latest = record;
    }
  }
  return latest?.summary?.trim() ?? "";
}
