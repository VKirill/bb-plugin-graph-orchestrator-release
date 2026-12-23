/** The review as BB starts it by the clock. */
import type { StructuredLogger } from "@/src/shared/logger";
import type { NightReviewerService } from "./night-review-service";

/** BB shows a job as failed only when it throws, so a night that did not complete has to. */
export async function runNightJob(
  { service, isEnabled, logger }: { service: Pick<NightReviewerService, "runNight">; isEnabled: () => Promise<boolean>; logger: StructuredLogger },
  signal?: AbortSignal,
): Promise<void> {
  if (!await isEnabled()) return;
  const { ok, reasonCode, night } = await service.runNight({}, signal === undefined ? {} : { signal });
  if (ok) {
    if (night?.skipReason) logger.warn("nightJob", "Night reviewer job skipped model review", { reasonCode, skipReason: night.skipReason });
    return;
  }
  logger.warn("nightJob", "Night reviewer job did not complete", { reasonCode, error: night?.error ?? null });
  // Another night that is still at work is no failure.
  if (reasonCode !== "already_running") throw new Error("The night review did not complete: " + (night?.error ?? reasonCode));
}
