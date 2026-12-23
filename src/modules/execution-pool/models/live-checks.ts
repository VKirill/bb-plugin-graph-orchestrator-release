/** After delivery: is the result there on the running product? Green checks before it cannot prove that. */
import type { HandoffLiveCheck, HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import type { LivePageAnswer } from "@/src/contracts/run-workspace-schemas";

/** How long a rollout may take before the result counts as missing. */
export const LIVE_CHECK_WINDOW_MS = 60 * 60 * 1000;

/** A page that is not there yet lacks the text; one that is out of order or closed says nothing about it. */
function lackedTheText(answer: LivePageAnswer | undefined): boolean {
  return answer?.result === "absent" && answer.status !== null && (answer.status < 400 || answer.status === 404 || answer.status === 410);
}

/**
 * What has to be looked at once a run is done. The program looks itself only when the work reached the base branch
 * and it read before the delivery that the text was not there: otherwise finding it would prove nothing.
 */
export function newLiveChecks(
  pipeline: Pick<HandoffPipelineRecord, "waveTasks">,
  merged: boolean,
  before: ReadonlyMap<string, LivePageAnswer>,
): HandoffLiveCheck[] {
  return pipeline.waveTasks.flatMap(({ nodeId, live }) => {
    if (live === undefined) return [];
    const note = live.page === undefined ? null
      : !merged ? "The work is not on the base branch yet."
        : lackedTheText(before.get(nodeId)) ? null
          : "Before the delivery: " + (before.get(nodeId)?.detail ?? "nobody looked at the page.") + " So the program cannot tell.";
    const byProgram = live.page !== undefined && note === null;
    return [{ nodeId, ...live, state: byProgram ? "waiting" as const : "for_owner" as const, note: note?.slice(0, 300) ?? null }];
  });
}

/** What a look at the page changes. A page nobody can judge says nothing about the work. */
export function afterLook(check: HandoffLiveCheck, answer: LivePageAnswer, waitedMs: number): HandoffLiveCheck {
  const note = answer.detail.slice(0, 300);
  if (answer.result === "shown") return { ...check, state: "seen", note };
  if (waitedMs < LIVE_CHECK_WINDOW_MS) return { ...check, note };
  return { ...check, state: answer.result === "absent" ? "not_seen" : "for_owner", note };
}

/** The message for the chat of the owner. Null when nobody has to do anything. */
export function liveCheckNotice(check: HandoffLiveCheck): { title: string; body: string } | null {
  if (check.state === "not_seen") {
    return { title: check.nodeId + " is delivered, but not visible live", body: check.look + " " + (check.note ?? "") };
  }
  return check.state === "for_owner"
    ? { title: "Look at " + check.nodeId + " on the running product", body: (check.look + " " + (check.note ?? "")).trim() }
    : null;
}
