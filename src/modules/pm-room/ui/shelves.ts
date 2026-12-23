/** What the screens know, outside of any screen. It knows nothing of BB: `target-data.ts` tells it what is heard. */

/** What happened, in the owner's words, and the reason behind it when somebody gave one. */
export function describeFailure(error: unknown, what: string): string {
  const reason = error instanceof Error ? error.message.trim() : "";
  return reason === "" ? what + "." : what + ": " + reason;
}

export interface Known {
  data: unknown;
  error: string;
  loading: boolean;
}

/** What is known of one target. Every screen that asks for the same shares it, and it outlives them. */
export interface Shelf {
  known: Known;
  /** Readings by number, so an answer that comes after a newer one is dropped. */
  started: number;
  settled: number;
  startedAt: number;
  settledAt: number;
  heard: unknown;
  soon: ReturnType<typeof setTimeout> | null;
  /** There may be news that nobody has read: the page was hidden, no screen was there, or nothing could be heard. */
  isBehind: boolean;
  readers: Map<object, () => Promise<void>>;
  listeners: Set<() => void>;
}

const NOTHING_YET: Known = { data: null, error: "", loading: true };
export const NO_TARGET: Known = { data: null, error: "", loading: false };
/** Several screens that open together ask once. */
const FRESH_MS = 1_000;
/** A run that is at work reports several times a second. */
const BETWEEN_NEWS_MS = 400;
/** What nobody looks at any more is kept for whoever comes back. */
const MOST_SHELVES = 80;

const shelves = new Map<string, Shelf>();

/** For tests, which do not wait until news are read. */
export function readNewsNow(): void {
  for (const shelf of shelves.values()) {
    if (shelf.soon === null) continue;
    clearTimeout(shelf.soon);
    shelf.soon = null;
    readForAll(shelf);
  }
}

/** For tests, where every one begins with a page that was just loaded. */
export function forgetWhatIsKnown(): void {
  for (const { soon } of shelves.values()) if (soon !== null) clearTimeout(soon);
  shelves.clear();
}

export function shelfOf(id: string): Shelf {
  const there = shelves.get(id);
  if (there !== undefined) return there;
  const shelf: Shelf = {
    known: NOTHING_YET, started: 0, settled: 0, startedAt: -Infinity, settledAt: -Infinity, heard: undefined, soon: null, isBehind: false, readers: new Map(), listeners: new Set(),
  };
  shelves.set(id, shelf);
  for (const [old, { listeners }] of shelves) {
    if (shelves.size <= MOST_SHELVES) break;
    if (listeners.size === 0 && old !== id) shelves.delete(old);
  }
  return shelf;
}

export function know(shelf: Shelf, change: Partial<Known>): void {
  shelf.known = { ...shelf.known, ...change };
  for (const listener of [...shelf.listeners]) listener();
}

export type Read<T> = (last: T | null) => Promise<T>;

export async function readInto<T>(shelf: Shelf, read: Read<T>, failure: string): Promise<void> {
  const id = ++shelf.started;
  shelf.startedAt = Date.now();
  shelf.isBehind = false;
  if (!shelf.known.loading) know(shelf, { loading: true });
  let change: Partial<Known>;
  try {
    change = { data: await read(shelf.known.data as T | null), error: "" };
  } catch (error) {
    const message = describeFailure(error, failure);
    console.warn("[GraphOrchestrator.read]", { message });
    change = { error: message };
  }
  if (id < shelf.settled) return;
  shelf.settled = id;
  shelf.settledAt = Date.now();
  know(shelf, { ...change, loading: id < shelf.started });
}

const isUnderWay = ({ known, started }: Shelf): boolean => known.loading && started > 0;
export const isFresh = (shelf: Shelf): boolean => !shelf.isBehind && (isUnderWay(shelf) || (shelf.known.error === "" && Date.now() - shelf.settledAt < FRESH_MS));

/** One of the screens that are there reads for all of them. Without any, whoever comes next does. */
function readForAll(shelf: Shelf): void {
  const [read] = shelf.readers.values();
  shelf.isBehind = true;
  if (read !== undefined && !document.hidden) void read();
}

export function hearOf(shelf: Shelf, event: unknown): void {
  // Each screen passes on the same event.
  if (shelf.soon !== null || (event !== undefined && shelf.heard === event)) return;
  shelf.heard = event;
  const wait = shelf.startedAt + BETWEEN_NEWS_MS - Date.now();
  if (wait <= 0 || document.hidden || shelf.readers.size === 0) return readForAll(shelf);
  shelf.soon = setTimeout(() => {
    shelf.soon = null;
    readForAll(shelf);
  }, wait);
}

const alsoAsking = new Set<() => void>();
/** For what a screen keeps outside of the shelves. */
export function whenNewsMayBeMissing(ask: () => void): () => void {
  alsoAsking.add(ask);
  return () => { alsoAsking.delete(ask); };
}

/** A page that slept and a broken connection hear nothing, and BB does not repeat what was said meanwhile. */
export function askForMissedNews(): void {
  for (const shelf of shelves.values()) hearOf(shelf, undefined);
  for (const ask of [...alsoAsking]) ask();
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => { if (!document.hidden) askForMissedNews(); });
  // What failed without a network is on the screen as an error, also when the channel of the news has survived.
  window.addEventListener("online", askForMissedNews);
  // A page taken out of the store of the browser, where it stood still.
  window.addEventListener("pageshow", ({ persisted }) => { if (persisted) askForMissedNews(); });
}

/** Takes what a write has returned, unless another screen has read meanwhile: nobody can say then which of the two is newer. */
export async function writeInto<R>(shelf: Shelf, act: () => Promise<R>, holds: (reply: R) => unknown, readAgain: () => Promise<void>): Promise<R> {
  const before = shelf.started;
  const reply = await act();
  const data = holds(reply);
  if (data === null) return reply;
  if (shelf.started !== before) {
    await readAgain();
    return reply;
  }
  shelf.settled = ++shelf.started;
  shelf.settledAt = Date.now();
  know(shelf, { data, error: "", loading: false });
  return reply;
}

/** Nobody looks at them, so nobody passes on what is said about them. */
export function newsForNobody(): void {
  for (const shelf of shelves.values()) if (shelf.readers.size === 0) shelf.isBehind = true;
}

export const shelfId = (what: string, targetKey: string): string => what + "\n" + targetKey;

/** Reads what a screen is about to need, unless it is known already. */
export function readAhead<T>(what: string, targetKey: string, read: Read<T>, failure: string): void {
  const shelf = shelfOf(shelfId(what, targetKey));
  if (shelf.known.data === null && !isUnderWay(shelf)) void readInto(shelf, read, failure);
}

