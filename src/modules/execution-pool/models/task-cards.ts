import { handoffWaveTaskSchema, type HandoffTaskCard, type HandoffWaveTask } from "@/src/contracts/handoff-schemas";
import { CARD_MAX_CHARS, isPathPattern, leavesProject, normalizeRepoPath, repoPathKey } from "./route-plan";

/** One card is one result that a reviewer can check in one go. */
export const CARD_MAX_FILES = 20;
export const CARD_MAX_DONE_POINTS = 5;
const MIN_EXCEPTION_CHARS = 20;

type SizedTask = Pick<HandoffWaveTask, "nodeId" | "prompt" | "ownsPaths" | "doneWhen" | "sizeException">;

function filesOf(card: HandoffTaskCard): string[] {
  return [...new Set([...card.files, ...card.newFiles].map(normalizeRepoPath))];
}

function hasException(task: { sizeException?: string | undefined }): boolean {
  return (task.sizeException ?? "").trim().length >= MIN_EXCEPTION_CHARS;
}

/** What makes a task too big for one coder and one review. Empty when it fits or names a reason not to. */
export function taskSizeProblems(task: SizedTask): string[] {
  if (hasException(task)) return [];
  const problems: string[] = [];
  const files = [...new Set(task.ownsPaths.map(normalizeRepoPath))];
  if (files.length > CARD_MAX_FILES) {
    problems.push(`${task.nodeId} owns ${String(files.length)} files, the limit is ${String(CARD_MAX_FILES)}: split it by result, each part with its own files and test`);
  }
  const patterns = files.filter(isPathPattern);
  if (patterns.length > 0) {
    problems.push(`${task.nodeId} owns ${patterns.slice(0, 3).join(", ")}: name the files instead of a pattern`);
  }
  const points = task.doneWhen?.length ?? 0;
  if (points > CARD_MAX_DONE_POINTS) {
    problems.push(`${task.nodeId} has ${String(points)} "done when" points, the limit is ${String(CARD_MAX_DONE_POINTS)}: more points mean more than one result, so split it`);
  }
  if (task.prompt.length > CARD_MAX_CHARS) {
    problems.push(`${task.nodeId} is ${String(task.prompt.length)} characters long, the limit is ${String(CARD_MAX_CHARS)}: keep the result, the points and the boundaries, leave the reasoning in the goal`);
  }
  return problems;
}

/** The text a coder gets. Points are numbered, so a reviewer and a fixer can name the one they mean. */
export function renderTaskCard(card: HandoffTaskCard): string {
  const list = (title: string, values: readonly string[]): string[] =>
    values.length === 0 ? [] : [title, ...values.map((value) => "- " + value.trim())];
  return [
    "Result: " + card.result.trim(),
    "Done when:",
    ...cardPoints(card).map((point) => "- " + point),
    ...list("Files to change:", card.files.map(normalizeRepoPath)),
    ...list("Files to create:", card.newFiles.map(normalizeRepoPath)),
    ...list("Read first:", card.readFirst),
    ...list("Do not:", card.doNot),
  ].join("\n");
}

function cardPoints(card: HandoffTaskCard): string[] {
  return pointsOfRequest(card.doneWhen).map((point, index) => card.id + "." + String(index + 1) + " " + point);
}

/** The points as they were asked for, still without the number of a task. */
export function pointsOfRequest(points: HandoffTaskCard["doneWhen"]): string[] {
  return points.map(({ text, check }) =>
    text.trim() + (check === undefined || check.trim() === "" ? " [a reviewer checks it]" : " [check: " + check.trim() + "]"));
}

/** The numbers alone, by which a form answers. A form has no space around them, and a plan stored before v1.20.0 may. */
export function numbersOfPoints(task: Pick<HandoffWaveTask, "nodeId" | "doneWhen">): string[] {
  return (task.doneWhen ?? []).map((_, index) => task.nodeId.trim() + "." + String(index + 1));
}

/** The points of a task with their numbers; a plan of the architect comes without them. */
export function numberedPoints(task: Pick<HandoffWaveTask, "nodeId" | "doneWhen">): string[] {
  return (task.doneWhen ?? []).map((point, index) => {
    const number = numbersOfPoints(task)[index]!;
    return point.startsWith(number + " ") ? point : number + " " + point;
  });
}

interface CardOrder {
  /** Cards that depend on nothing form wave 0; every other card comes right after its last dependency. */
  wave: number;
  /** Every card that is finished before this one starts. */
  before: ReadonlySet<string>;
}

/** Each card is worked out once, so a dense set of dependencies stays cheap. */
function orderOfCards(cards: readonly HandoffTaskCard[]): Map<string, CardOrder> {
  const byId = new Map(cards.map((card) => [card.id, card]));
  const orders = new Map<string, CardOrder>();
  const open = new Set<string>();
  const orderOf = (card: HandoffTaskCard): CardOrder => {
    const known = orders.get(card.id);
    if (known !== undefined) return known;
    // A cycle or an unknown name is reported by the graph check; here it only must not loop.
    if (open.has(card.id)) return { wave: 0, before: new Set() };
    open.add(card.id);
    let wave = 0;
    const before = new Set<string>();
    for (const id of card.dependsOn) {
      const dependency = byId.get(id);
      if (dependency === undefined) continue;
      const earlier = orderOf(dependency);
      wave = Math.max(wave, earlier.wave + 1);
      before.add(id);
      for (const other of earlier.before) before.add(other);
    }
    open.delete(card.id);
    const order = { wave, before };
    orders.set(card.id, order);
    return order;
  };
  for (const card of cards) orderOf(card);
  return orders;
}

export function cardsToWaveTasks(cards: readonly HandoffTaskCard[]): HandoffWaveTask[] {
  const orders = orderOfCards(cards);
  return cards.map((card) => ({
    nodeId: card.id,
    title: card.result.trim().replace(/\s+/g, " ").slice(0, 200),
    prompt: renderTaskCard(card),
    waveIndex: orders.get(card.id)?.wave ?? 0,
    ownsPaths: filesOf(card),
    dependsOn: [...new Set(card.dependsOn)],
    doneWhen: cardPoints(card),
    ...(card.sizeException === undefined ? {} : { sizeException: card.sizeException }),
    ...(card.workType === undefined ? {} : { workType: card.workType }),
    ...(card.live === undefined ? {} : { live: card.live }),
    ...(card.repairs === undefined ? {} : { repairs: card.repairs }),
  }));
}

/** Everything to correct before a run starts. No agent has started yet, so a refusal costs nothing. */
export function cardProblems(cards: readonly HandoffTaskCard[]): string[] {
  const problems: string[] = [];
  for (const card of cards) {
    const outside = [...card.files, ...card.newFiles, ...card.readFirst.map(readFirstPath)].filter(leavesProject);
    if (outside.length > 0) {
      problems.push(`${card.id} names ${outside.slice(0, 3).join(", ")}: paths start at the project folder`);
    }
    if (card.files.length + card.newFiles.length === 0) {
      problems.push(`${card.id} names no file. When the place is not known yet, leave cards out: the run then finds it first`);
    }
  }
  problems.push(...newFileProblems(cards));
  for (const task of cardsToWaveTasks(cards)) {
    problems.push(...taskSizeProblems(task));
    // What cannot be stored must be refused here: a stored run that cannot be read blocks every list of runs.
    const stored = handoffWaveTaskSchema.safeParse(task);
    if (!stored.success) {
      problems.push(...stored.error.issues.slice(0, 3).map((issue) =>
        `${task.nodeId} cannot be stored: ${issue.path.join(".").replace("ownsPaths", "files and newFiles").replace("title", "result")} ${issue.message}`));
    }
  }
  return problems;
}

/** A file another card creates exists only after that card, so whoever uses it has to wait for it. */
function newFileProblems(cards: readonly HandoffTaskCard[]): string[] {
  const problems: string[] = [];
  const orders = orderOfCards(cards);
  const creators = new Map<string, HandoffTaskCard>();
  for (const card of cards) {
    for (const file of card.newFiles) {
      const first = creators.get(repoPathKey(file));
      if (first === undefined) {
        creators.set(repoPathKey(file), card);
      } else if (first.id !== card.id) {
        problems.push(`${first.id} and ${card.id} both create ${normalizeRepoPath(file)}: one creates it, the other names it in files and depends on it`);
      }
    }
  }
  for (const card of cards) {
    const own = new Set(card.newFiles.map(repoPathKey));
    const used = new Set([...card.files, ...card.readFirst.map(readFirstPath)].map(normalizeRepoPath));
    for (const file of used) {
      const creator = creators.get(repoPathKey(file));
      if (creator === undefined || own.has(repoPathKey(file)) || orders.get(card.id)?.before.has(creator.id) === true) continue;
      problems.push(orders.get(creator.id)?.before.has(card.id) === true
        ? `${card.id} uses ${file}, but ${creator.id} creates it only afterwards: turn the order of the two around`
        : `${card.id} uses ${file}, which ${creator.id} creates: add ${creator.id} to dependsOn of ${card.id}`);
    }
  }
  return problems;
}

/** `src/a.ts:40 validateLesson` names the file `src/a.ts`; a name may hold spaces and brackets. */
function readFirstPath(entry: string): string {
  const text = entry.trim();
  return /^.+?\.[A-Za-z0-9]{1,10}(?=$|[\s:#,;)])/.exec(text)?.[0] ?? (text.split(/[\s,;]/)[0] ?? "").replace(/:\d.*$/, "");
}

/** Files that must exist before the first coder starts. A file another card creates is no mistake. */
export function pathsCardsRelyOn(cards: readonly HandoffTaskCard[]): string[] {
  const created = new Set(cards.flatMap((card) => card.newFiles.map(normalizeRepoPath)));
  const named = cards.flatMap((card) => [
    ...card.files,
    // Free text and folders may stand here too, so only what is surely a file name is checked.
    ...card.readFirst.map(readFirstPath).filter((path) => /^\S+\.[A-Za-z0-9]{1,10}$/.test(path)),
  ]);
  return [...new Set(named.map(normalizeRepoPath))].filter((path) => path !== "" && !isPathPattern(path) && !created.has(path));
}
