import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRealtime } from "@get-bb/plugin-sdk/app";
import { useOptionalConnection } from "./optional-bb";
import { askForMissedNews, describeFailure, hearOf, isFresh, newsForNobody, NO_TARGET, type Read, readInto, shelfId, shelfOf, writeInto } from "./shelves";

export interface TargetData<T> {
  /** Always about the target asked for, never about an earlier one. */
  data: T | null;
  loading: boolean;
  /** Why the latest reading failed. `data` is then what was known before. */
  error: string;
  /** Reads now. */
  refresh(): Promise<void>;
  /** Something may have changed: reads soon, once for many events, and not while nobody looks. */
  hear(event: unknown): void;
  /** Does a write. `holds` finds in its reply what holds now, or null after a refusal. Readings that started before it no longer count. */
  write<R>(act: () => Promise<R>, holds: (reply: R) => T | null): Promise<R>;
}

let isConnected = true;

/** What concerns all shelves. A screen passes on only what is about its own, so nobody else would tell those without one. */
export function useNews(): void {
  const connection = useOptionalConnection();
  useEffect(() => {
    const wasConnected = isConnected;
    isConnected = connection === "connected";
    if (isConnected && !wasConnected) askForMissedNews();
  }, [connection]);
  useRealtime("graph-orchestrator", newsForNobody);
}

/**
 * The data of one target. What is known already is there with the first picture, while the latest is being read. `what`
 * names the kind of data, and everything else `read` depends on belongs into `targetKey`: both together are the address
 * under which screens share it. `read` is given what is known, to ask only for news.
 */
export function useTargetData<T>(what: string, targetKey: string | null, read: Read<T>, failure: string): TargetData<T> {
  const id = targetKey === null ? null : shelfId(what, targetKey);
  const current = useRef({ id, read, failure });
  // Not while rendering: a picture that BB gives up again would leave the screen with the reading of another target.
  useLayoutEffect(() => { current.current = { id, read, failure }; });
  useNews();

  // `read` belongs to the target on the screen, and must not fill the shelf of an earlier one.
  const refresh = useCallback(async () => {
    const now = current.current;
    if (id !== null && now.id === id) await readInto(shelfOf(id), now.read, now.failure);
  }, [id]);

  const subscribe = useCallback((listener: () => void) => {
    if (id === null) return () => undefined;
    const shelf = shelfOf(id);
    const me = {};
    shelf.listeners.add(listener);
    shelf.readers.set(me, refresh);
    return () => {
      shelf.listeners.delete(listener);
      shelf.readers.delete(me);
    };
  }, [id, refresh]);
  const known = useSyncExternalStore(subscribe, () => (id === null ? NO_TARGET : shelfOf(id).known));

  const hear = useCallback((event: unknown) => { if (id !== null) hearOf(shelfOf(id), event); }, [id]);
  const write = useCallback(
    <R,>(act: () => Promise<R>, holds: (reply: R) => T | null) => (id === null ? act() : writeInto(shelfOf(id), act, holds, refresh)), [id, refresh],
  );

  useEffect(() => { if (id !== null && !isFresh(shelfOf(id))) void refresh(); }, [id, refresh]);

  return { data: known.data as T | null, error: known.error, loading: known.loading, refresh, hear, write };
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
