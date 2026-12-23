import { useCallback, useEffect, useRef, useState } from "react";

/** What happened, in the owner's words, and the reason behind it when somebody gave one. */
export function describeFailure(error: unknown, what: string): string {
  const reason = error instanceof Error ? error.message.trim() : "";
  return reason === "" ? what + "." : what + ": " + reason;
}

export interface TargetData<T> {
  /** Always about the target asked for, never about an earlier one. */
  data: T | null;
  loading: boolean;
  /** Why the latest reading failed. `data` is then what was known before. */
  error: string;
  refresh(): Promise<void>;
  /** What a write for this target has just returned. Readings that started before it no longer count. Dropped once another target is shown. */
  put(data: T): void;
}

interface Reading<T> {
  key: string | null;
  data: T | null;
  error: string;
  loading: boolean;
}

/**
 * Reads the data of one target. Everything `read` depends on belongs into `targetKey`: an answer for another key is
 * dropped, and so is one that comes after a newer answer.
 */
export function useTargetData<T>(targetKey: string | null, read: () => Promise<T>, failure: string): TargetData<T> {
  const blank = (key: string | null): Reading<T> => ({ key, data: null, error: "", loading: key !== null });
  const [stored, setStored] = useState<Reading<T>>(() => blank(targetKey));
  const current = useRef({ targetKey, read, failure });
  current.current = { targetKey, read, failure };
  const started = useRef(0);
  const settled = useRef(0);
  const isMounted = useRef(false);

  useEffect(() => {
    isMounted.current = true;
    return () => { isMounted.current = false; };
  }, []);

  const settle = useCallback((key: string | null, id: number, change: Partial<Reading<T>>) => {
    if (!isMounted.current || current.current.targetKey !== key || id < settled.current) return;
    settled.current = id;
    setStored((now) => ({ ...(now.key === key ? now : blank(key)), ...change, loading: id < started.current }));
  }, []);

  const refresh = useCallback(async () => {
    const asked = current.current;
    if (asked.targetKey === null) return;
    const id = ++started.current;
    setStored((now) => (now.key === asked.targetKey ? { ...now, loading: true } : blank(asked.targetKey)));
    try {
      const data = await asked.read();
      settle(asked.targetKey, id, { data, error: "" });
    } catch (error) {
      const message = describeFailure(error, asked.failure);
      console.warn("[GraphOrchestrator.read]", { message });
      settle(asked.targetKey, id, { error: message });
    }
  }, [settle]);

  // Bound to the target it was handed out for: a late result of a write belongs there and nowhere else.
  const put = useCallback((data: T) => {
    if (current.current.targetKey === targetKey) settle(targetKey, ++started.current, { data, error: "" });
  }, [settle, targetKey]);

  useEffect(() => { void refresh(); }, [refresh, targetKey]);

  const { data, error, loading } = stored.key === targetKey ? stored : blank(targetKey);
  return { data, error, loading, refresh, put };
}

/** A refusal is an answer too, so whoever starts an action has to say which of the two it was. */
export type ActionResult = { ok: true; notice: string } | { ok: false; error: string };

export interface Action {
  /** The id given to `run` while that action is under way. */
  busy: string | null;
  notice: string;
  error: string;
  /** One at a time. Resolves when the result is on the screen, or at once when another action is under way. */
  run(id: string, act: () => Promise<ActionResult>): Promise<void>;
}

/** The result of an action stays until the next action or another target. A reading that follows does not touch it. */
export function useAction(targetKey: string | null, failure: string): Action {
  const blank = { key: targetKey, busy: null as string | null, notice: "", error: "" };
  const [stored, setStored] = useState(blank);
  const current = useRef(targetKey);
  current.current = targetKey;
  const underWay = useRef<{ key: string | null } | null>(null);
  const isMounted = useRef(false);

  useEffect(() => {
    isMounted.current = true;
    return () => { isMounted.current = false; };
  }, []);

  const run = useCallback(async (id: string, act: () => Promise<ActionResult>) => {
    const key = current.current;
    if (underWay.current !== null && underWay.current.key === key) return;
    const mine = { key };
    underWay.current = mine;
    setStored({ key, busy: id, notice: "", error: "" });
    let result: ActionResult;
    try {
      result = await act();
    } catch (error) {
      result = { ok: false, error: describeFailure(error, failure) };
      console.warn("[GraphOrchestrator.action]", { id, message: result.error });
    }
    if (underWay.current === mine) underWay.current = null;
    if (!isMounted.current) return;
    // Also when another target is on the screen by now: whoever comes back would find the action under way for ever.
    setStored((now) => (now.key === key ? { key, busy: null, notice: result.ok ? result.notice : "", error: result.ok ? "" : result.error } : now));
  }, [failure]);

  const { busy, notice, error } = stored.key === targetKey ? stored : blank;
  return { busy, notice, error, run };
}
