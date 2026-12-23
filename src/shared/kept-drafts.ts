/** Texts the owner has begun, by what they belong to. All screens show the same one, and it outlives the screen it was typed on. */
import { useSyncExternalStore } from "react";
import type { z } from "zod";

export interface KeptDrafts<Draft> {
  of(key: string): Draft;
  /** Null forgets it. */
  keep(key: string, draft: Draft | null): void;
  useDraft(key: string): Draft;
}

export function keepDrafts<Draft>(options: {
  blank: Draft;
  /** With it a draft outlives a reload of the page too, in this tab. */
  session?: { prefix: string; schema: z.ZodType<Draft> };
}): KeptDrafts<Draft> {
  const { blank, session } = options;
  const drafts = new Map<string, Draft>();
  const listeners = new Set<() => void>();

  const stored = (key: string): Draft => {
    if (session === undefined) return blank;
    try {
      return session.schema.parse(JSON.parse(window.sessionStorage.getItem(session.prefix + key) ?? "null"));
    } catch {
      // Nothing is kept, or the browser keeps nothing: the draft is lost with a reload then, no earlier.
      return blank;
    }
  };
  const of = (key: string): Draft => {
    const known = drafts.get(key) ?? stored(key);
    drafts.set(key, known);
    return known;
  };
  const keep = (key: string, draft: Draft | null): void => {
    drafts.set(key, draft ?? blank);
    if (session !== undefined) {
      try {
        if (draft === null) window.sessionStorage.removeItem(session.prefix + key);
        else window.sessionStorage.setItem(session.prefix + key, JSON.stringify(draft));
      } catch {
        // See above.
      }
    }
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  return { of, keep, useDraft: (key) => useSyncExternalStore(subscribe, () => of(key)) };
}
