/**
 * The guard against a run that goes on by itself. After a stop an agent may continue a run, or start another one from
 * the same chat, only when the owner has written since; a press of the owner counts by itself. Each answer grants one
 * step beyond the limits, and the next stop asks for a new one.
 */
import type { V2ControlAction, V2ControlSource, V2RunData, V2RunRecord } from "@/src/contracts/v2-schemas";
import type { V2RunPatch } from "./v2-state-machine";
import { v2Trace, type V2Trace } from "./v2-trace";

export type V2GateReason =
  | "ok" | "owner_answer_required" | "not_waiting" | "not_running" | "not_paused" | "run_ended" | "stale_view";

export interface V2GateAnswer {
  ok: boolean;
  reasonCode: V2GateReason;
  /** What to do about a refusal. */
  message?: string;
  traces: V2Trace[];
}

/** What the gate knows of who asks. */
export interface V2OwnerProof {
  source: V2ControlSource;
  /** When the owner last wrote in the chat of the run; null when there is no such message or it cannot be read. */
  ownerMessageAt: number | null;
  /** Newest owner message timestamp already spent by an earlier start, continue, or release in this scope. */
  spentOwnerMessageAt?: number | null | undefined;
}

const WAIT_MESSAGE = "Остановлено — передайте владельцу и ждите ответа, не перезапускайте сами.";
const HUMAN_SOURCES: ReadonlySet<V2ControlSource> = new Set(["ui_owner_click", "cli_owner_confirmed"]);

function ownerAnswered({ source, ownerMessageAt, spentOwnerMessageAt = null }: V2OwnerProof, stoppedAt: number): boolean {
  if (HUMAN_SOURCES.has(source)) return true;
  if (ownerMessageAt === null || ownerMessageAt <= stoppedAt) return false;
  return spentOwnerMessageAt === null || ownerMessageAt > spentOwnerMessageAt;
}

const refuse = (reasonCode: V2GateReason, message: string, data: Record<string, unknown>): V2GateAnswer => ({
  ok: false, reasonCode, message, traces: [v2Trace("warn", "ownerGateRefused", { ...data, reasonCode })],
});

/** `stoppedRuns`: the runs of the asking chat that have `stoppedAt` set, closed and failed ones included. */
export function decideV2Start(
  input: V2OwnerProof & { stoppedRuns: ReadonlyArray<Pick<V2RunRecord, "runId" | "stoppedAt">> },
): V2GateAnswer {
  const latest = input.stoppedRuns.reduce<{ runId: string; stoppedAt: number } | null>((found, { runId, stoppedAt }) =>
    (stoppedAt !== null && (found === null || stoppedAt > found.stoppedAt) ? { runId, stoppedAt } : found), null);
  const data = { action: "start_run", source: input.source, runId: latest?.runId ?? null };
  const after = latest?.stoppedAt ?? input.spentOwnerMessageAt ?? null;
  if (after !== null && !ownerAnswered(input, after)) return refuse("owner_answer_required", WAIT_MESSAGE, data);
  return { ok: true, reasonCode: "ok", traces: [v2Trace("debug", "ownerGateAllowed", data)] };
}

/** Putting finished work live cannot be taken back: a press of the owner, or a word of theirs since the run ended. */
export function decideV2Release(
  input: V2OwnerProof & { run: Pick<V2RunRecord, "runId" | "completedAt"> },
): V2GateAnswer {
  const data = { action: "release", source: input.source, runId: input.run.runId };
  if (input.run.completedAt === null || !ownerAnswered(input, input.run.completedAt)) {
    return refuse("owner_answer_required", "Выпуск — решение владельца: нужна его кнопка или новое сообщение в чате прогона.", data);
  }
  return { ok: true, reasonCode: "ok", traces: [v2Trace("info", "ownerGateAllowed", data)] };
}

/** Records a spent owner grant per origin chat without overwriting grants already consumed from other chats. */
export function recordSpentOwnerGrant(
  existing: Pick<V2RunData, "spentOwnerMessageAt" | "spentOwnerThreadId" | "spentOwnerByThread"> | undefined,
  threadId: string | null,
  spentAt: number,
): Pick<V2RunData, "spentOwnerMessageAt" | "spentOwnerThreadId" | "spentOwnerByThread"> {
  const byThread: Record<string, number> = { ...(existing?.spentOwnerByThread ?? {}) };
  const prevThread = existing?.spentOwnerThreadId ?? null;
  const prevAt = existing?.spentOwnerMessageAt ?? null;
  if (prevThread !== null && prevAt !== null) {
    byThread[prevThread] = Math.max(byThread[prevThread] ?? 0, prevAt);
  }
  if (threadId !== null) {
    byThread[threadId] = Math.max(byThread[threadId] ?? 0, spentAt);
  }
  return {
    spentOwnerMessageAt: spentAt,
    ...(threadId === null ? {} : { spentOwnerThreadId: threadId }),
    ...(Object.keys(byThread).length === 0 ? {} : { spentOwnerByThread: byThread }),
  };
}

export type V2ControlPatch = V2RunPatch & Partial<Pick<V2RunRecord, "ownerGrants">>;

export type V2ControlDecision =
  | (V2GateAnswer & { ok: false })
  | (V2GateAnswer & { ok: true; patch: V2ControlPatch });

/** Pause, resume, continue and close: what each does to a run, and whether it may be done. */
export function decideV2Control(
  input: V2OwnerProof & { run: V2RunRecord; action: V2ControlAction; seenUpdatedAt?: number | undefined; answer?: string | undefined; now: number },
): V2ControlDecision {
  const { run, action, source } = input;
  const data = { runId: run.runId, action, source, status: run.status };
  const no = (reasonCode: V2GateReason, message: string): V2ControlDecision =>
    refuse(reasonCode, message, data) as V2GateAnswer & { ok: false };
  const yes = (patch: V2ControlPatch): V2ControlDecision => ({
    ok: true, reasonCode: "ok", patch, traces: [v2Trace("info", "ownerGateAllowed", data)],
  });
  if (input.seenUpdatedAt !== undefined && input.seenUpdatedAt !== run.updatedAt) {
    return no("stale_view", "Прогон уже изменился. Обновите экран и нажмите ещё раз.");
  }
  if (run.status === "completed" || run.status === "closed") return no("run_ended", "Прогон уже закончен.");
  switch (action) {
    case "pause":
      return run.status === "running" ? yes({ status: "paused" }) : no("not_running", "На паузу можно поставить только идущий прогон.");
    case "resume":
      return run.status === "paused" ? yes({ status: "running" }) : no("not_paused", "Прогон не на паузе.");
    case "close":
      // `stoppedAt` stays: closing a stopped run does not open the way to a new one.
      return yes({ status: "closed", completedAt: input.now });
    case "continue": {
      if (run.status !== "awaiting_human" || run.stoppedAt === null) return no("not_waiting", "Прогон не ждёт ответа владельца.");
      if (!ownerAnswered(input, run.stoppedAt)) return no("owner_answer_required", WAIT_MESSAGE);
      // `stopReason` stays: it tells the planner that the next step is granted, and that step clears it.
      // Always record the spent threshold (including human clicks) so clearing stoppedAt on the next step
      // cannot open replacement runs without a newer owner message.
      const spentAt = HUMAN_SOURCES.has(source)
        ? Math.max(input.now, run.stoppedAt, input.spentOwnerMessageAt ?? 0, input.ownerMessageAt ?? 0)
        : input.ownerMessageAt!;
      const spentThreadId = run.parentThreadId ?? run.data.spentOwnerThreadId ?? null;
      return yes({
        status: "running",
        ownerGrants: run.ownerGrants + 1,
        data: {
          ownerAnswer: input.answer ?? null,
          ownerNeed: null,
          ...recordSpentOwnerGrant(run.data, spentThreadId, spentAt),
        },
      });
    }
  }
}
