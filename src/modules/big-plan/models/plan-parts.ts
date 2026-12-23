/** How the parts of a big plan are put together and changed. Pure: no I/O. */
import type { BigPlan, PlanPart, PlanPartInput } from "@/src/contracts/big-plan-schemas";
import { MOST_PARTS, WHOLE_PRODUCT } from "@/src/contracts/big-plan-schemas";
import { MOST_GOAL_CHARS } from "@/src/contracts/limits";
import { isSettled } from "./conductor";
import { PART_NOTES } from "./part-notes";

const TITLES_CHARS = 1_200;
const REST_IS_MISSING = "… (the rest did not fit; ask for it when you need it)";
/** The sentences around the results. */
const HEADINGS_CHARS = 400;
const OWNER_WORDS_CHARS = 1_500;
const OUTCOMES_CHARS = 6_000;

const fresh = (part: PlanPartInput): PlanPart => ({
  ...part, status: "waiting", waitsFor: null, runId: null, attempts: 0, note: null, startedAt: null, askedAt: null, unheardSince: null, endedAt: null, toldAt: null, timesTold: 0,
});

const wholeProduct = (others: readonly PlanPartInput[]): PlanPart => fresh({
  partId: WHOLE_PRODUCT,
  title: "Проверка всего целиком",
  kind: "build",
  task: "Everything of the plan is in the code now. Prove that the whole product does what the owner asked for in their words: start it, go every way a user goes " +
    "from the first screen to the last, also with wrong input and without a connection, and repair what fails or does not fit together. " +
    "Remove what earlier parts left behind for the time being. Bring README and the start instructions up to date. Add no new features.",
  doneWhen: [
    "The product starts by its documented command and every way through it that the owner named works from beginning to end",
    "Tests hold those ways, and all checks of the project pass",
    "Nothing temporary, no dead code and no placeholder text is left",
  ],
  dependsOn: others.map(({ partId }) => partId),
  routeKind: "feature",
  workType: "backend",
});

/** What is wrong with the parts, in a sentence for the agent that wrote them. Null when they can be carried out. */
export function problemOfParts(parts: readonly PlanPartInput[]): string | null {
  if (parts.length > MOST_PARTS) return "A plan has at most " + String(MOST_PARTS) + " parts, and this one would have " + String(parts.length) + ".";
  // The id of a run knows no capital letters, so two names that differ only there would share one run.
  const ids = new Set(parts.map(({ partId }) => partId));
  const names = new Set<string>();
  for (const { partId } of parts) {
    const name = partId.toLowerCase();
    if (name === WHOLE_PRODUCT) return "The part " + WHOLE_PRODUCT + " is added by itself. Leave " + partId + " out, or give it another partId.";
    if (names.has(name)) return "Two parts are called " + partId + ", capital letters aside. Give each its own partId.";
    names.add(name);
  }
  for (const { partId, dependsOn, kind, doneWhen } of parts) {
    const unknown = dependsOn.filter((id) => !ids.has(id));
    if (unknown.length > 0) return partId + " depends on " + unknown.join(", ") + ", which the plan does not have.";
    if (kind === "build" && doneWhen.length === 0) return partId + " needs doneWhen: 1-5 points that coder and reviewer can check.";
  }
  const settled = new Set<string>();
  let left = [...parts];
  while (left.length > 0) {
    const next = left.filter(({ dependsOn }) => dependsOn.every((id) => settled.has(id)));
    if (next.length === 0) return "These parts wait for each other: " + left.map(({ partId }) => partId).join(", ") + ". Take one dependsOn away.";
    for (const { partId } of next) settled.add(partId);
    left = left.filter(({ partId }) => !settled.has(partId));
  }
  return parts.some(({ kind }) => kind === "build") ? null : "The plan has no build part. Do such work in the chat, or start one run.";
}

export const partsOfNewPlan = (parts: readonly PlanPartInput[]): PlanPart[] => [...parts.map(fresh), wholeProduct(parts)];

/**
 * The plan with more parts, and the check of the whole again ahead of it: that has to look at them too. `insteadOf`: they
 * take the place of this part, so whatever needed it needs all of them. Left to the agent as "add" and "drop", the next part
 * began on ground that was not there yet.
 */
export function withMoreParts(plan: Pick<BigPlan, "parts">, more: readonly PlanPartInput[], insteadOf?: PlanPart & { status: "done" | "dropped" }): { parts: PlanPart[] } | { problem: string } {
  const newIds = more.map(({ partId }) => partId);
  const others = plan.parts.filter(({ partId }) => partId !== WHOLE_PRODUCT).flatMap((part) => {
    if (insteadOf === undefined) return [part];
    if (part.partId === insteadOf.partId) return [insteadOf, ...more.map(fresh)];
    return [part.status !== "waiting" || !part.dependsOn.includes(insteadOf.partId) ? part
      : { ...part, dependsOn: [...new Set([...part.dependsOn.filter((id) => id !== insteadOf.partId), ...newIds])] }];
  });
  const all = insteadOf === undefined ? [...others, ...more.map(fresh)] : others;
  const problem = problemOfParts(all);
  return problem === null ? { parts: withWholeAhead({ parts: [...all, ...plan.parts.filter(({ partId }) => partId === WHOLE_PRODUCT)] }) } : { problem };
}

/** The check of the whole has not begun yet. Its attempts stay counted: the number of a run is used only once. */
export function withWholeAhead({ parts }: Pick<BigPlan, "parts">): PlanPart[] {
  const others = parts.filter(({ partId }) => partId !== WHOLE_PRODUCT);
  const whole = parts.find(({ partId }) => partId === WHOLE_PRODUCT);
  return [...others, { ...wholeProduct(others), attempts: whole?.attempts ?? 0 }];
}

export const runIdOf = (planId: string, partId: string, attempt: number): string => [planId, partId.toLowerCase(), String(attempt)].join("-");

const cut = (text: string, limit: number): string => (text.length <= limit ? text : text.slice(0, limit - 1) + "…");
const titlesOf = (parts: readonly PlanPart[]): string => cut(parts.map(({ partId, title }) => partId + " " + title).join("; "), TITLES_CHARS);

/**
 * What was reported of work around the code, such as an address or the name of a key: the code has to use it. It comes
 * before everything else that orients a run, and whole as long as there is room: an address at the end of a long answer got lost.
 */
function resultsOf(parts: readonly PlanPart[], room: number): string {
  const lines = parts.filter(({ kind, status, note }) => kind !== "build" && status === "done" && note !== null).map(({ title, note }) => "- " + title + ": " + note!);
  if (lines.join("\n").length <= room) return lines.join("\n");
  const most = Math.max(REST_IS_MISSING.length, Math.floor(room / lines.length) - 1);
  return lines.map((line) => (line.length <= most ? line : line.slice(0, most - REST_IS_MISSING.length) + REST_IS_MISSING)).join("\n");
}

/** The request for the run of a part. It says what is there already and what others do, so that the run does its part only. */
export function goalOfPart(plan: Pick<BigPlan, "title" | "ownerWords" | "parts">, part: PlanPart): string {
  const isWhole = part.partId === WHOLE_PRODUCT;
  // The task itself is never shortened for what stands around it.
  const room = MOST_GOAL_CHARS - part.task.length - 2;
  const results = resultsOf(plan.parts.filter(({ partId }) => part.dependsOn.includes(partId)), room - HEADINGS_CHARS);
  const done = plan.parts.filter(({ status }) => status === "done");
  const later = plan.parts.filter((other) => !isSettled(other) && other.partId !== part.partId && other.partId !== WHOLE_PRODUCT);
  const around = [
    ...(isWhole ? [] : ["This is part " + part.partId + " of the big plan \"" + plan.title + "\"."]),
    ...(results === "" ? [] : ["What was done around the code. Use it as it stands:\n" + results]),
    ...(isWhole || done.length === 0 ? [] : ["Done and in the code already: " + titlesOf(done) + "."]),
    ...(isWhole || later.length === 0 ? [] : ["Other runs do these, so do not build them and do not report them as missing: " + titlesOf(later) + "."]),
    ...(isWhole ? [] : ["What the owner wants of the whole product, for orientation: " + cut(plan.ownerWords, OWNER_WORDS_CHARS)]),
  ].join("\n");
  return around === "" || room < 100 ? part.task : part.task + "\n\n" + cut(around, room);
}

const pointsOf = ({ doneWhen }: PlanPart): string => (doneWhen.length === 0 ? "" : " It is done when: " + doneWhen.join("; ") + ".");
const TOOL = "graph_orchestrator_plan_change";

const attemptOf = ({ kind, attempts }: PlanPart): string => (kind === "build" || attempts === 0 ? "" : ", attempt " + String(attempts));

/** `shown` is the line the owner reads in the chat; title and body are for the agent. */
export interface PlanMessage { title: string; body: string; shown: string }

/** What the agent of the chat is told. It talks with the owner itself, in their language. */
export function messageToAgent(
  plan: Pick<BigPlan, "planId" | "title">, part: PlanPart, why: "do" | "question" | "stuck", isAgain = false,
): PlanMessage {
  const call = `${TOOL} with planId "${plan.planId}", partId "${part.partId}"${attemptOf(part)} and `;
  const again = `${call}action "again", with task when it has to be put differently`;
  const divide = `${call}action "add" and in parts what takes its place`;
  const text = {
    do: `This part is yours, do it now with your own tools: ${part.task}${pointsOf(part)} Check it, then call ${call}action "report" and in note what is there now, with the address or name the code has to use. ` +
      "No password or key goes into a file of the project or into the note. When only the owner can go on, tell them in one plain sentence what to do.",
    question: `Its run asks: ${part.note ?? ""}\nAnswer from what you agreed on with the owner: call ${call}action "report", your answer in note, and the run goes on. ` +
      "Put it to the owner, as a card with options in everyday words, only when they alone can know, pay or allow it.",
    stuck: part.note?.startsWith(PART_NOTES.cards_left_out) === true && part.partId === WHOLE_PRODUCT
      // It has gone out, and nothing can be added to a plan whose whole went out.
      ? `${part.note}. The rest of the product is delivered. Call ${call}action "report" to finish the plan, and tell the owner what is missing; start a new run or plan for it when the product needs it.`
      : part.note?.startsWith(PART_NOTES.cards_left_out) === true
      ? `${part.note}. Decide yourself: call ${divide}, when the product needs them; or ${call}action "report" to go on without them.`
      : `${part.note ?? "It is stuck."} Look at run ${part.runId ?? "none"} with graph_orchestrator_handoff_status and decide yourself: remove what was in its way and call ${again}; ` +
        `or divide it: ${divide}; or leave it out with action "drop". The owner decides only about money, access and what they want.`,
  }[why];
  const shown = {
    do: `«${part.title}» делает агент этого чата.`,
    question: `в работе над «${part.title}» возник вопрос, на него отвечает агент.`,
    stuck: `«${part.title}» застряла, разбирается агент.`,
  }[why];
  return { title: "Part " + part.partId + " of " + plan.title + ": " + part.title, shown: `План «${plan.title}»: ${shown}`, body: (isAgain ? "Nothing was heard of this part for an hour. " : "") + text };
}

/** What the owner is asked for: a step only a person can do, the question of a run, and a yes that is a button. */
export function messageForOwner(plan: Pick<BigPlan, "planId" | "title">, parts: readonly PlanPart[], goesOn: boolean): PlanMessage {
  const needsYes = parts.some(({ note }) => note === PART_NOTES.needs_yes);
  const others = parts.filter(({ note }) => note !== PART_NOTES.needs_yes);
  return {
    title: plan.title + " needs the owner",
    shown: `План «${plan.title}»: нужны вы. Агент сейчас объяснит, что сделать.`,
    body: [
      "Put this to the owner now, all in one message, in plain words, with what each thing is for:",
      ...parts.map((part) => `- ${part.partId}${attemptOf(part)} ${part.title}: ${part.kind === "build" ? part.note ?? "it is stuck" : part.task}`),
      ...(others.length === 0 ? [] : [
        "Ask for keys and passwords through the catalog of keys, never in the chat. " +
          `As soon as one is answered, call ${TOOL} with planId "${plan.planId}", its partId, the attempt if one is named here, and action "report".`,
      ]),
      ...(needsYes ? [
        `The yes is a button on the card of the plan, and no agent can press it: show the card with ${TOOL}, planId "${plan.planId}", action "look". ` +
          "What they want different becomes a new part: action \"add\".",
      ] : []),
      goesOn ? "Everything that does not depend on it goes on meanwhile; say so." : "Nothing else can go on without it; say so.",
    ].join("\n"),
  };
}

/** What a run has to say at its end. */
export interface RunOutcome { runId: string; says: string }

/** Each as long as there is room for all, and never cut without a word: a setting nobody hears of is missing in the product. */
function inWords(outcomes: readonly { title: string; outcome: RunOutcome }[]): string {
  const most = Math.max(200, Math.floor(OUTCOMES_CHARS / Math.max(1, outcomes.length)));
  return outcomes.map(({ title, outcome: { runId, says } }) =>
    "- " + title + ": " + (says.length <= most ? says : says.slice(0, most) + "… (the rest is in graph_orchestrator_handoff_status of run " + runId + ")")).join("\n");
}

/**
 * `outcomes`: what the runs have to say at their end, by part. The last one says where the work went, an earlier one what
 * the running product still needs, for example a new setting. No chat has heard any of it: a run of a plan has none.
 */
export function messageOfEnd(plan: Pick<BigPlan, "planId" | "title" | "parts">, outcomes: ReadonlyMap<string, RunOutcome>): PlanMessage {
  const outcome = outcomes.get(WHOLE_PRODUCT)?.says;
  const ofParts = inWords(plan.parts.filter(({ partId }) => partId !== WHOLE_PRODUCT && outcomes.has(partId)).map(({ partId, title }) => ({ title: partId + " " + title, outcome: outcomes.get(partId)! })));
  const dropped = plan.parts.filter(({ status }) => status === "dropped");
  const last = plan.parts.find(({ partId }) => partId === WHOLE_PRODUCT);
  return {
    title: plan.title + " is finished",
    shown: `План «${plan.title}» выполнен. Агент сейчас расскажет, что получилось.`,
    body: "All parts are done and the whole was checked. " + (outcome === undefined ? "" : "What came of it: " + outcome + " ") +
      (ofParts === "" ? "" : "\nWhat its parts have left to say, and the owner has to know where it is theirs:\n" + ofParts + "\n") +
      "Tell the owner in a few plain sentences what they can do now, where they see it and what is still theirs, for example to release it. " +
      "Details are in run " + String(last?.runId) + ": graph_orchestrator_handoff_status." +
      (dropped.length === 0 ? "" : " Left out on purpose: " + titlesOf(dropped) + "."),
  };
}
