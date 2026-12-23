import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { ComposerPrefs } from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { describeFailure, whenNewsMayBeMissing } from "./shelves";

/** Shown while nothing is known; `known` says that it is only that. */
const DEFAULT_PREFS: ComposerPrefs = {
  participationMode: "pm-and-graph",
  routeOverride: "auto",
  qualityLoopMode: "blockers-only",
  appetitePreset: "small",
  dialogMode: "standard",
  grillMeEnabled: false,
  ideasEnabled: false,
};

interface PrefsOfChat {
  /** What the server has said last. */
  confirmed: ComposerPrefs | null;
  /** What is being saved and may still be refused. */
  pending: ComposerPrefs | null;
  reading: boolean;
  error: string;
  /** Grows with every write, so a reading that started before one is known to be older. */
  writes: number;
  /** Grows with every reading, so the answer of an earlier one cannot replace a later one. */
  reads: number;
}

const UNREAD: PrefsOfChat = { confirmed: null, pending: null, reading: false, error: "", writes: 0, reads: 0 };
/** One entry per chat, shared by the icon and its window: both have to say the same. */
const chats = new Map<string, PrefsOfChat>();
const listeners = new Set<() => void>();

const prefsOf = (key: string): PrefsOfChat => chats.get(key) ?? UNREAD;

function change(key: string, next: Partial<PrefsOfChat>): void {
  chats.set(key, { ...prefsOf(key), ...next });
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

async function readPrefs(key: string, read: () => Promise<ComposerPrefs>): Promise<void> {
  const { writes } = prefsOf(key);
  const reads = prefsOf(key).reads + 1;
  const isLatest = (): boolean => prefsOf(key).writes === writes && prefsOf(key).reads === reads;
  change(key, { reading: true, reads });
  try {
    const confirmed = await read();
    if (isLatest()) change(key, { confirmed, reading: false, error: "" });
  } catch (error) {
    const message = describeFailure(error, "Не удалось узнать настройки этого чата");
    console.warn("[PmComposerControls.rpc]", { action: "pmGetComposerPrefs", message });
    if (isLatest()) change(key, { reading: false, error: message });
  }
}

async function writePrefs(key: string, next: ComposerPrefs, save: () => Promise<ComposerPrefs>): Promise<void> {
  const writes = prefsOf(key).writes + 1;
  change(key, { pending: next, writes, reading: false, error: "" });
  try {
    const confirmed = await save();
    if (prefsOf(key).writes === writes) change(key, { confirmed, pending: null, writes: writes + 1 });
  } catch (error) {
    const message = describeFailure(error, "Настройки не сохранились");
    console.warn("[PmComposerControls.rpc]", { action: "pmSetComposerPrefs", message });
    // Back to what is known to be saved: the icon must not promise what the server refused.
    if (prefsOf(key).writes === writes) change(key, { pending: null, writes: writes + 1, error: message });
  }
}

export interface ComposerPrefsState {
  prefs: ComposerPrefs;
  /** False until the settings of this chat were read once; prefs are only the default then. */
  known: boolean;
  loading: boolean;
  saving: boolean;
  error: string;
  updatePrefs(patch: (current: ComposerPrefs) => Partial<ComposerPrefs>): void;
}

export function useComposerPrefs(threadId: string | null): ComposerPrefsState {
  const rpc = useRpc<typeof rpcContract>();
  const key = threadId ?? "__new-thread__";
  const { confirmed, pending, reading, error } = useSyncExternalStore(subscribe, () => prefsOf(key));

  const read = useCallback(() => { void readPrefs(key, () => rpc.call("pmGetComposerPrefs", { threadId })); }, [key, rpc, threadId]);
  useEffect(() => {
    read();
    return whenNewsMayBeMissing(read);
  }, [read]);

  // A request that needs the orchestrator switches it on by itself, and the icon has to say so.
  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    const { type, threadId: changed } = payload as { type?: unknown; threadId?: unknown } ?? {};
    if (type === "composer-prefs.updated" && changed === threadId) read();
  }, [read, threadId]));

  const updatePrefs = useCallback((patch: (current: ComposerPrefs) => Partial<ComposerPrefs>) => {
    const { confirmed: saved, pending: unsaved } = prefsOf(key);
    const current = unsaved ?? saved;
    if (current === null) return;
    const next = { ...current, ...patch(current) };
    void writePrefs(key, next, () => rpc.call("pmSetComposerPrefs", { threadId, prefs: next }));
  }, [key, rpc, threadId]);

  return {
    prefs: pending ?? confirmed ?? DEFAULT_PREFS,
    known: confirmed !== null || pending !== null,
    loading: reading && confirmed === null && pending === null,
    saving: pending !== null,
    error,
    updatePrefs,
  };
}
