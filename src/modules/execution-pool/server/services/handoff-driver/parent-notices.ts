/** Messages to the chat that started the run. */
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import { HANDOFF_NOTICE_OUTBOX_STOPPED_PREFIX } from "../../repositories/handoff-sqlite-repo";
import { sectionOfRun } from "../../../models/project-notes";
import type { DriverParts } from "./parts";
import {
  mandatoryNoticeEventFor,
  normalizeError,
  NOTICE_OUTBOX_MAX_AGE_MS,
  noticeOutboxRetryBackoffMs,
  type NotifyParentAction,
  shortened,
  TROUBLE_MAX_CHARS,
} from "./shared";

/** What the other parts and the service use of this one. */
export interface ParentNoticesPart {
  executeNotifyParent: (pipeline: HandoffPipelineRecord, action: NotifyParentAction) => Promise<void>;
  notifyAboutProjectRules: (pipeline: HandoffPipelineRecord, commit: string) => Promise<void>;
  sweepNoticeOutbox: (signal?: AbortSignal) => Promise<void>;
}

/** What the owner sees of a notice in the chat. */
const shownOf = ({ title }: Pick<HandoffPipelineRecord, "title">): string => "Оркестратор передал агенту сообщение о работе «" + title + "».";

export function createParentNotices(run: DriverParts): ParentNoticesPart {
  const { coreBridgeService, handoffRepo, logger, deps, nowFn } = run;

  async function tryNotifyParentOnce(
    threadId: string,
    pipeline: HandoffPipelineRecord,
    action: NotifyParentAction,
    boundedBody: string,
  ): Promise<{ delivered: boolean; error: string | null }> {
    try {
      const result = await coreBridgeService.notifyThread({
        threadId,
        title: action.title,
        body: boundedBody,
        level: action.level,
        shown: shownOf(pipeline),
      });
      return { delivered: result?.delivered !== false, error: null };
    } catch (error) {
      return { delivered: false, error: normalizeError(error) };
    }
  }

  async function executeMandatoryNotifyParent(
    threadId: string,
    pipeline: HandoffPipelineRecord,
    action: NotifyParentAction,
    boundedBody: string,
    eventKey: string,
  ): Promise<void> {
    let lastError: string | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const outcome = await tryNotifyParentOnce(threadId, pipeline, action, boundedBody);
      if (outcome.delivered) {
        return;
      }
      lastError = outcome.error ?? "sendSystemNotice reported delivered:false";
    }
    handoffRepo.upsertNoticeOutbox({
      pipelineId: pipeline.pipelineId,
      eventKey,
      parentThreadId: threadId,
      title: action.title,
      body: boundedBody,
      level: action.level,
      attempts: 2,
      deliveryError: lastError,
    });
    logger.warn("notifyParent", "Mandatory parent notice could not be delivered; saved to retry outbox", {
      pipelineId: pipeline.pipelineId,
      eventKey,
      title: action.title,
      error: lastError,
    });
  }

  async function executeNotifyParent(
    pipeline: HandoffPipelineRecord,
    action: NotifyParentAction,
  ): Promise<void> {
    // A plan speaks for its runs, so their steps are told nowhere. A notice with a key of its own comes after the end of the
    // run, when the plan has nothing more to say, and may not get lost.
    const threadId = pipeline.parentThreadId ?? (action.eventKey === undefined ? null : deps.chatOfPlan?.(pipeline) ?? null);
    if (threadId === null) return;
    const boundedBody = action.whole === true ? action.body
      : shortened(action.body, action.level === "info" ? undefined : TROUBLE_MAX_CHARS);
    const mandatoryEvent = action.eventKey ?? mandatoryNoticeEventFor(action);
    if (mandatoryEvent !== null) {
      await executeMandatoryNotifyParent(threadId, pipeline, action, boundedBody, mandatoryEvent);
      return;
    }
    const settings = await run.resolveSettings(sectionOfRun(pipeline));
    const notifyMode = settings.parentChatNotifications;
    if (notifyMode === "off") {
      logger.debug("notifyParent", "Suppressed parent chat notice (notifications off)", {
        pipelineId: pipeline.pipelineId,
        level: action.level,
        title: action.title,
      });
      return;
    }
    if (notifyMode === "errors-and-human" && action.level === "info") {
      logger.debug("notifyParent", "Suppressed info parent chat notice (errors-and-human mode)", {
        pipelineId: pipeline.pipelineId,
        title: action.title,
      });
      return;
    }
    await coreBridgeService.notifyThread({
      threadId,
      title: action.title,
      body: boundedBody,
      level: action.level,
      shown: shownOf(pipeline),
    });
  }

  /** A message of its own: behind the delivery summary the length limit of a notice would cut it off. */
  async function notifyAboutProjectRules(pipeline: HandoffPipelineRecord, commit: string): Promise<void> {
    try {
      const body = await deps.checkProjectRules?.(pipeline, commit);
      if (body) await executeNotifyParent(pipeline, { type: "notify_parent", level: "warn", title: "AGENTS.md no longer fits", body });
    } catch (error) {
      logger.warn("projectRules", "AGENTS.md could not be compared with the delivered commit", {
        pipelineId: pipeline.pipelineId, error: normalizeError(error),
      });
    }
  }

  async function sweepNoticeOutbox(signal?: AbortSignal): Promise<void> {
    // Snapshot every undelivered notice before any attempt. A fixed first page would let
    // 100 permanently unreachable parents starve later notices until their 48 h horizon.
    const pending: ReturnType<typeof handoffRepo.listUndeliveredNoticeOutbox> = [];
    const outboxPageSize = 100;
    while (signal?.aborted !== true) {
      const page = handoffRepo.listUndeliveredNoticeOutbox({ limit: outboxPageSize, offset: pending.length });
      pending.push(...page);
      if (page.length < outboxPageSize) break;
    }
    for (const notice of pending) {
      if (signal?.aborted === true) {
        return;
      }
      const now = nowFn();
      const ageMs = now - notice.firstAttemptAt;
      const stopReason = ageMs > NOTICE_OUTBOX_MAX_AGE_MS ? "48h retry horizon expired" : null;
      if (stopReason !== null) {
        const terminalError = HANDOFF_NOTICE_OUTBOX_STOPPED_PREFIX + " " + stopReason;
        if (notice.deliveryError?.startsWith(HANDOFF_NOTICE_OUTBOX_STOPPED_PREFIX) !== true) {
          handoffRepo.markNoticeOutboxStopped({ outboxId: notice.outboxId, error: terminalError });
          logger.error("notifyOutbox", "Stopped retrying an undeliverable mandatory parent notice", {
            pipelineId: notice.pipelineId,
            eventKey: notice.eventKey,
            attempts: notice.attempts,
            ageMs,
            title: notice.title,
            error: terminalError,
          });
        }
        continue;
      }
      if (notice.deliveryError?.startsWith(HANDOFF_NOTICE_OUTBOX_STOPPED_PREFIX) === true) {
        continue;
      }
      const lastAttemptAt = notice.lastAttemptAt ?? notice.firstAttemptAt;
      const retryBackoffMs = noticeOutboxRetryBackoffMs(notice.attempts);
      if (now - lastAttemptAt < retryBackoffMs) {
        continue;
      }
      try {
        const result = await coreBridgeService.notifyThread({
          threadId: notice.parentThreadId,
          title: notice.title,
          body: notice.body,
          level: notice.level,
          ...(handoffRepo.getPipelineById(notice.pipelineId) === null ? {} : { shown: shownOf(handoffRepo.getPipelineById(notice.pipelineId)!) }),
        });
        const delivered = result?.delivered !== false;
        handoffRepo.recordNoticeOutboxAttempt({
          outboxId: notice.outboxId,
          delivered,
          ...(delivered ? {} : { error: "sendSystemNotice reported delivered:false" }),
        });
      } catch (error) {
        handoffRepo.recordNoticeOutboxAttempt({
          outboxId: notice.outboxId,
          delivered: false,
          error: normalizeError(error),
        });
      }
    }
  }

  return {
    executeNotifyParent,
    notifyAboutProjectRules,
    sweepNoticeOutbox,
  };
}
