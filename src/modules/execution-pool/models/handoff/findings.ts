/** The numbered findings of a run: who raised them, what is still open, what a stage has to answer. */
import type {
  HandoffPipelineRecord,
  HandoffStage,
  HandoffStageThreadRecord,
  HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import { baseStageKeyOf } from "@/src/contracts/stage-keys";
import { WHOLE_CHANGE } from "@/src/contracts/stage-result-schemas";
import {
  filterAcceptedFindings,
  isMachineFaultBlocker,
  splitFindingLabel,
  stripFindingLabel,
} from "../autonomy-and-feedback";
import { type HandoffFinding, highestLabel, numberFindings } from "../handoff-prompts";
import { idsOfSetAside } from "../set-aside";
import { taskSizeProblems } from "../task-cards";
import { recordFailureReason } from "./actions";
import { classifyBlockerSeverity } from "./blockers";
import { activeClosingRound, closingRoundOpenItems } from "./closing-rounds";
import { answerIsMissing, effectiveReviewCriticKinds } from "./reviewers";
import { findStageThread, isCodeRun, isCodeTask, parsePlanStageRound, reviewStageKey, singletonStageKey } from "./stage-keys";
import { type HandoffReviewForm, MISSING_STATUS_BLOCKER } from "./types";
import { uniqueStrings } from "./verdict-text";
import { validateHandoffWaveTaskGraph } from "./wave-graph";

/** A finding written as text that names an effect which holds nothing; a form keeps those apart already. */
const NOTED_ITEM_RE = /^(?:\[(?:rare_case|outside_change)\]|(?:rare_case|outside_change)\s*:)/i;

export function isNotedFinding(item: string): boolean {
  return NOTED_ITEM_RE.test(stripFindingLabel(item.trim()));
}

/** A place in a file followed by words about it. */
const PLACE_AND_WORDS_RE = /[\w./-]+:\d+\S*\s.*\p{L}{3}/u;

/**
 * The same for two entries about one finding: the file, the line and what is wrong there, however the number or the
 * spaces differ. The scenario behind the dash may be told in other words.
 */
export function findingKey(item: string): string {
  const text = stripFindingLabel(item.trim()).replace(/\s+/g, " ");
  const problem = text.split(" — ")[0]!;
  return PLACE_AND_WORDS_RE.test(problem) ? problem : text;
}

/** One entry per finding, the numbered one when there is one. */
function withoutRepeats(items: readonly string[]): string[] {
  const kept = new Map<string, string>();
  for (const item of items) {
    const key = findingKey(item);
    const before = kept.get(key);
    if (before === undefined || (splitFindingLabel(before).label === null && splitFindingLabel(item).label !== null)) {
      kept.set(key, item);
    }
  }
  return [...kept.values()];
}

/** Joins an item with what someone else said about it later. */
const STILL_OPEN = " | still open: ";

type RunFinding = HandoffFinding & { reviewers: string[] };

/**
 * What the reviewers of a round found. Numbers run through the whole run: an open finding keeps its number,
 * a new one gets the next free one, so the fixer and the reviewer always mean the same finding. Worked out from
 * the stored reviews, which no longer change once the run has moved on (`completeStageThread`).
 */
function replayFindings(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  wantedRound: number,
): { findings: RunFinding[]; highest: number } {
  let highest = 0;
  let findings: RunFinding[] = [];
  const toldTo = new Map<number, Set<string>>();
  for (let round = 0; round <= wantedRound; round += 1) {
    const { records, blockers } = collectReviewEvidence(stageThreads, { ...pipeline, fixRound: round, closingRound: 0 });
    const reviewersOf = blockers.map(blocker => records
      .filter(record => !answerIsMissing(record) && record.blockers.some(item => findingKey(item) === findingKey(blocker)))
      .map(record => record.modelRole));
    findings = numberFindings(blockers, highest, (index, number) =>
      reviewersOf[index]!.some(reviewer => toldTo.get(number)?.has(reviewer) === true))
      .map((finding, index) => ({ ...finding, reviewers: reviewersOf[index]! }));
    for (const finding of findings) {
      const number = Number(finding.id.slice(1));
      highest = Math.max(highest, number);
      toldTo.set(number, new Set([...(toldTo.get(number) ?? []), ...finding.reviewers]));
    }
  }
  return { findings, highest };
}

function findingsOfRound(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  wantedRound: number,
  acceptedFindingIds?: ReadonlySet<string>,
): RunFinding[] {
  // Left out only now, so that accepting a finding does not renumber the others.
  return replayFindings(pipeline, stageThreads, wantedRound).findings
    .filter(finding => filterAcceptedFindings([finding.text], acceptedFindingIds).remaining.length > 0);
}

/** Every finding of the run once, with its number, as it was first written down and the last round that names it. */
export function findingsOfRun(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): Array<RunFinding & { lastRound: number }> {
  const all = new Map<string, RunFinding & { lastRound: number }>();
  for (let round = 0; round <= pipeline.fixRound; round += 1) {
    for (const finding of replayFindings(pipeline, stageThreads, round).findings) {
      all.set(finding.id, { ...(all.get(finding.id) ?? finding), lastRound: round });
    }
  }
  return [...all.values()];
}

/** The findings of a round as the fixer gets them. */
export function numberedBlockersOfRound(...args: Parameters<typeof findingsOfRound>): string[] {
  return findingsOfRound(...args).map(finding => finding.id + " " + finding.text);
}

/**
 * What a reviewer found the last time it gave a verdict. The checks in between may have failed as well;
 * those failures are closed by the checks that pass now, the findings are not.
 */
export function previousFindingsOf(
  criticKind: string,
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  acceptedFindingIds?: ReadonlySet<string>,
): HandoffFinding[] {
  if (activeClosingRound(pipeline) > 0) return [];
  for (let round = pipeline.fixRound - 1; round >= 0; round -= 1) {
    const record = findStageThread(stageThreads, reviewStageKey(criticKind, round));
    if (record === null || answerIsMissing(record)) continue;
    return findingsOfRound(pipeline, stageThreads, round, acceptedFindingIds)
      .filter(finding => finding.reviewers.includes(criticKind))
      .map(({ id, text }) => ({ id, text }));
  }
  return [];
}

/** What a finding was called through the run, and who named it the last time. */
interface FindingTrace {
  id: string;
  wordings: string[];
  lastLook: number;
  reviewers: string[];
  tasks: string[];
}

/**
 * What became of the findings that are not on the list of this repair. Closed is only what a later review by those who
 * found it no longer names: a repair that broke off, or whose checks failed, closed nothing. Without the closed ones a
 * repair cannot see that it meets the same cause again; without the unconfirmed ones it believes they are done.
 */
export function earlierFindingsOf(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  openNow: readonly string[],
  acceptedFindingIds: ReadonlySet<string> | undefined,
  reviews: ReadonlyMap<string, HandoffReviewForm> | undefined,
): { closed: HandoffFinding[]; unconfirmed: HandoffFinding[] } {
  const history = pipeline.closingHistory ?? [];
  const lookAt = (at: { fixRound: number; closingRound: number }): HandoffStageThreadRecord[] =>
    collectReviewEvidence(stageThreads, { ...pipeline, ...at }).records;
  const regular = Array.from({ length: pipeline.fixRound + 1 }, (_, round) => lookAt({ fixRound: round, closingRound: 0 }));
  const looks = [...regular, ...Array.from(
    { length: Math.max(0, ...history.map(({ round }) => round)) },
    (_, index) => lookAt({ fixRound: pipeline.fixRound, closingRound: index + 1 }),
  )];

  const traces = new Map<string, FindingTrace>();
  const name = (look: number, id: string, text: string): void => {
    const namedBy = (looks[look] ?? []).flatMap(record => record.blockers
      .filter(item => splitFindingLabel(item.trim()).text === stripFindingLabel(text))
      .map(item => ({ record, tasks: reviews?.get(record.threadId)?.tasksByFinding.get(item) ?? [WHOLE_CHANGE] })));
    const before = traces.get(id);
    traces.set(id, {
      id,
      wordings: uniqueStrings([...(before?.wordings ?? []), text]),
      lastLook: look,
      reviewers: uniqueStrings(namedBy.map(({ record }) => record.modelRole)),
      tasks: uniqueStrings([...(before?.tasks ?? []), ...namedBy.flatMap(({ tasks }) => tasks)]),
    });
  };
  regular.forEach((_, round) => {
    for (const { id, text } of replayFindings(pipeline, stageThreads, round).findings) name(round, id, text);
  });
  for (const { round, openItems } of history) {
    for (const item of openItems) {
      const { label, text } = splitFindingLabel(item);
      // A closing round starts with what the review before it left open.
      if (label?.startsWith("F") === true) name(regular.length + round - 2, label, text);
    }
  }

  const confirmedSince = ({ lastLook, reviewers }: FindingTrace): boolean => looks.slice(lastLook + 1).some(records => {
    const answered = records.filter(record => record.status === "completed" && !answerIsMissing(record) && record.verdict !== "blocked");
    return reviewers.length > 0
      ? reviewers.every(reviewer => answered.some(({ modelRole }) => modelRole === reviewer))
      : records.length > 0 && answered.length === records.length;
  });
  const notedSince = ({ id, wordings, lastLook }: FindingTrace): boolean => looks.slice(lastLook).flat().some(({ threadId }) => {
    const form = reviews?.get(threadId);
    return form?.notedNumbers?.includes(id) === true || form?.noted.some(text => wordings.includes(text)) === true;
  });
  const left = idsOfSetAside(pipeline);
  const open = openNow.map(splitFindingLabel);
  const relevant = [...traces.values()].filter(trace =>
    !open.some(({ label, text }) => label === trace.id || trace.wordings.includes(text)) &&
    filterAcceptedFindings(trace.wordings, acceptedFindingIds).suppressed.length === 0 &&
    !notedSince(trace) &&
    // The code of a task that left the run is back to its start, so nothing of it was closed.
    (left.length === 0 || (trace.tasks.length > 0 && !trace.tasks.some(task => task === WHOLE_CHANGE || left.includes(task)))));
  const unconfirmed = relevant.filter(trace => !confirmedSince(trace));
  const closed = relevant.filter(trace => confirmedSince(trace) &&
    !unconfirmed.some(({ wordings }) => wordings.some(text => trace.wordings.includes(text))));
  const asFinding = ({ id, wordings }: FindingTrace): HandoffFinding => ({ id, text: wordings.at(-1)! });
  return { closed: closed.map(asFinding), unconfirmed: unconfirmed.map(asFinding) };
}

/**
 * Findings that hold nothing. The fixer gets those of the review it answers to; a reviewer gets all of its own, so
 * that a rare case does not become a blocker only because it is read a second time.
 */
export function notedFindingsFor(
  stage: HandoffStage,
  modelRole: string,
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  reviews: ReadonlyMap<string, HandoffReviewForm> | undefined,
): string[] {
  if (reviews === undefined || (stage !== "fixer" && stage !== "review_fanout")) return [];
  // A closing fixer answers only for the items of the judge.
  if (stage === "fixer" && (activeClosingRound(pipeline) > 0 || pipeline.fixRound === 0)) return [];
  return uniqueStrings(stageThreads
    .filter(record => record.stage === "review_fanout" && (stage === "review_fanout"
      ? record.modelRole === modelRole
      : baseStageKeyOf(record.stageKey) === reviewStageKey(record.modelRole, pipeline.fixRound - 1)))
    .flatMap(record => reviews.get(record.threadId)?.noted ?? []));
}

/**
 * What a closing round was given and what its checks found, each with one number for the reviewers and the judge.
 * New numbers count on from all closing rounds, because a closed item keeps its own.
 */
export function closingItemsAndChecks(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  extra: readonly string[] = [],
): string[] {
  let next = highestLabel((pipeline.closingHistory ?? []).flatMap(entry => entry.openItems), "C");
  const texts = new Set<string>();
  return [...closingRoundOpenItems(pipeline), ...failedChecksOf(pipeline, stageThreads), ...extra].flatMap(item => {
    const { label, text } = splitFindingLabel(item.trim());
    if (text === "" || texts.has(text)) return [];
    texts.add(text);
    return [(label ?? "C" + String(next += 1)) + " " + text];
  });
}

/**
 * Everything the judge of this round has to settle. Each item has one number that the reviewers, the judge and
 * the fixer of the next round share: F for a finding, C for a failed check or unfinished work.
 */
export function judgeOpenItems(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  acceptedFindingIds?: ReadonlySet<string>,
  extra: readonly string[] = [],
): string[] {
  const closing = activeClosingRound(pipeline) > 0;
  const { findings, highest } = replayFindings(pipeline, stageThreads, pipeline.fixRound);
  const { records, blockers } = collectReviewEvidence(stageThreads, pipeline, acceptedFindingIds);
  const isOpen = (text: string): boolean => filterAcceptedFindings([text], acceptedFindingIds).remaining.length > 0;
  const ledger = (pipeline.closingHistory ?? []).flatMap(entry => entry.openItems);
  const next = { F: Math.max(highest, highestLabel(ledger, "F")), C: highestLabel(ledger, "C") };
  const items = new Map<string, string>();
  const texts = new Set<string>();
  const add = (raw: string, kind: "F" | "C"): void => {
    const { label, text } = splitFindingLabel(raw.trim());
    if (text === "" || texts.has(text)) return;
    texts.add(text);
    const known = label === null ? undefined : items.get(label);
    // Reviewers of a closing round answer by the number of the item; their words belong to that item.
    if (label !== null && known !== undefined) items.set(label, known + STILL_OPEN + text);
    else items.set(kind + String(next[kind] += 1), text);
  };
  const keep = (label: string, text: string): void => {
    items.set(label, text);
    texts.add(text);
  };
  if (closing) {
    for (const item of closingItemsAndChecks(pipeline, stageThreads)) {
      const { label, text } = splitFindingLabel(item);
      if (items.has(label!)) add(text, "C");
      else keep(label!, text);
      next.C = Math.max(next.C, highestLabel([item], "C"));
    }
  } else {
    for (const finding of findings) if (isOpen(finding.text)) keep(finding.id, finding.text);
    // Nobody confirmed the repair of what a missing reviewer had found, so the judge has to.
    for (const record of records.filter(answerIsMissing)) {
      for (const { id, text } of previousFindingsOf(record.modelRole, pipeline, stageThreads, acceptedFindingIds)) {
        if (!items.has(id)) keep(id, text + " [found by " + record.modelRole + " in an earlier round; check that the repair closed it]");
      }
    }
  }
  for (const item of failedChecksOf(pipeline, stageThreads)) add(item, "C");
  if (closing) for (const blocker of blockers) add(blocker, "F");
  for (const item of extra) add(item, "C");
  for (const line of missingReviewLines(records)) add(line, "C");
  return [...items].map(([label, text]) => label + " " + text);
}

/**
 * Gives the items of a new closing round their numbers before they are stored. An item the judge was shown keeps
 * its number, a new finding gets the next F, and everything a program or a worker reports the next C.
 */
export function numberClosingItems(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  openItems: readonly string[],
  isFinding: (item: string) => boolean = () => false,
): string[] {
  const shown = judgeOpenItems(pipeline, stageThreads);
  const ledger = [
    ...shown, ...(pipeline.closingHistory ?? []).flatMap(entry => entry.openItems),
    ...numberedBlockersOfRound(pipeline, stageThreads, pipeline.fixRound),
  ];
  const known = new Set(ledger.map(item => splitFindingLabel(item).label));
  const labelOfText = new Map([...ledger].reverse().flatMap(item => {
    const { label, text } = splitFindingLabel(item);
    // The words of a reviewer stand behind the item it answered for.
    return text.split(STILL_OPEN).map(part => [part, label] as const);
  }));
  const next = {
    F: Math.max(replayFindings(pipeline, stageThreads, pipeline.fixRound).highest, highestLabel(ledger, "F")),
    C: highestLabel(ledger, "C"),
  };
  const items = new Map<string, string>();
  const texts = new Set<string>();
  for (const raw of openItems) {
    const written = splitFindingLabel(raw.trim());
    if (written.text === "" || texts.has(written.text)) continue;
    texts.add(written.text);
    const label = labelOfText.get(raw.trim()) ?? labelOfText.get(written.text) ?? written.label;
    if (label !== null && known.has(label)) {
      // The judge and the reviewers answer for the same item, each in its own words.
      const before = items.get(label);
      items.set(label, before === undefined ? written.text : before + STILL_OPEN + written.text);
    } else {
      const kind = isFinding(raw) ? "F" : "C";
      items.set(kind + String(next[kind] += 1), written.text);
    }
  }
  return [...items].map(([label, text]) => label + " " + text);
}

/** The last review of the plan that ended with a verdict, before this round. */
function lastPlanReview(stageThreads: readonly HandoffStageThreadRecord[], beforeRound: number): HandoffStageThreadRecord | null {
  for (let round = beforeRound - 1; round >= 0; round -= 1) {
    const record = findStageThread(stageThreads, singletonStageKey("plan_critic", round));
    if (record !== null && record.status === "completed" && !answerIsMissing(record)) return record;
  }
  return null;
}

/** The last architect before this round that delivered a plan. */
export function lastDeliveredPlan(stageThreads: readonly HandoffStageThreadRecord[], beforeRound: number): HandoffStageThreadRecord | null {
  for (let round = beforeRound - 1; round >= 0; round -= 1) {
    const record = findStageThread(stageThreads, singletonStageKey("spec_architect", round));
    if (record !== null && record.verdict === "pass" && record.waveTasks.length > 0) return record;
  }
  return null;
}

/** What makes a plan of no use, whatever its size: an order that cannot work, or a task nobody could call finished. */
export function brokenPlanProblems(pipeline: HandoffPipelineRecord, tasks: readonly HandoffWaveTask[]): string[] {
  return [
    ...validateHandoffWaveTaskGraph(tasks),
    ...tasks.filter(task => isCodeTask(pipeline, task) && !(task.doneWhen ?? []).some(point => point.trim() !== ""))
      .map(({ nodeId }) => `${nodeId} has no doneWhen: name at least one point that is true at the end and how it is checked`),
  ].slice(0, 40);
}

export function planProblems(pipeline: HandoffPipelineRecord, tasks: readonly HandoffWaveTask[]): string[] {
  return [
    ...brokenPlanProblems(pipeline, tasks),
    ...(pipeline.routePlan?.repair === true && !tasks.some(task => task.repairs === true && isCodeTask(pipeline, task))
      ? ["The request reports something that does not work, but no task that changes code repairs it: mark the one that does with repairs true"] : []),
    ...(isCodeRun(pipeline) ? tasks.flatMap(taskSizeProblems) : []),
  ].slice(0, 40);
}

const namesTask = (text: string, nodeId: string): boolean =>
  new RegExp("(?<![\\w-])" + nodeId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?![\\w-])").test(text);

/**
 * Tasks of the plan before that a corrected one does not surely have, when neither its summary nor what it had to correct
 * names them. Sure is the same id with the same title, or a title that is the only one of its kind in both plans. Nothing is
 * paired by guessing: one word in the summary costs less than a lost task.
 */
export function tasksLostWithoutAWord(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  architect: Pick<HandoffStageThreadRecord, "stageKey">,
  corrected: { summary: string | null; waveTasks: readonly HandoffWaveTask[] },
): HandoffWaveTask[] {
  const round = parsePlanStageRound(baseStageKeyOf(architect.stageKey), "spec_architect") ?? 0;
  const before = lastDeliveredPlan(stageThreads, round);
  if (before === null) return [];
  const said = [corrected.summary ?? "", ...owedPlanBlockers("spec_architect", pipeline, stageThreads, round)].join("\n");
  const isOnly = (title: string): boolean => [before.waveTasks, corrected.waveTasks].every(tasks => tasks.filter(task => task.title === title).length === 1);
  return before.waveTasks.filter(({ nodeId, title }) =>
    !corrected.waveTasks.some(task => task.title === title && (task.nodeId === nodeId || isOnly(title))) && !namesTask(said, nodeId));
}

/** What the plan of this round has to settle: the last review of the plan, or what a program found in it. */
function owedPlanBlockers(
  stage: HandoffStage,
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  round: number,
): string[] {
  const review = lastPlanReview(stageThreads, round);
  if (stage === "plan_critic") return review?.blockers ?? [];
  const plan = lastDeliveredPlan(stageThreads, round);
  const roundOf = (record: HandoffStageThreadRecord): number =>
    parsePlanStageRound(baseStageKeyOf(record.stageKey), record.stage as "spec_architect" | "plan_critic") ?? 0;
  // A plan that came after the last review was sent back by the program, which still knows why.
  return plan !== null && (review === null || roundOf(plan) > roundOf(review))
    ? planProblems(pipeline, plan.waveTasks)
    : review?.blockers ?? [];
}

function failedChecksOf(pipeline: HandoffPipelineRecord, stageThreads: readonly HandoffStageThreadRecord[]): string[] {
  const record = findStageThread(
    stageThreads, singletonStageKey("stage0_verify", pipeline.fixRound, activeClosingRound(pipeline)),
  );
  if (record === null || record.status === "running" || record.verdict === "pass") return [];
  return uniqueStrings([...record.blockers, ...(record.error === null ? [] : [record.error])]);
}

function missingReviewLines(records: readonly HandoffStageThreadRecord[]): string[] {
  return records.filter(answerIsMissing).map(record => record.modelRole + " review unavailable: " +
    (record.status === "completed" ? "it ended without a verdict every time" : recordFailureReason(record)));
}

/**
 * What a stage has to deal with when whoever starts it did not say so. An agent that is asked again or
 * replaced after a lost connection must know the same as the first one.
 */
export function owedBlockers(
  stage: HandoffStage,
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  acceptedFindingIds?: ReadonlySet<string>,
  planRound = 0,
): string[] {
  const closing = activeClosingRound(pipeline) > 0;
  if (stage === "spec_architect" || stage === "plan_critic") {
    return owedPlanBlockers(stage, pipeline, stageThreads, planRound);
  }
  if ((stage === "fixer" || stage === "recovery_architect") && !closing && pipeline.fixRound > 0) {
    const before = { ...pipeline, fixRound: pipeline.fixRound - 1 };
    const findings = numberedBlockersOfRound(pipeline, stageThreads, before.fixRound, acceptedFindingIds);
    if (findings.length > 0) return findings;
    const checks = failedChecksOf(before, stageThreads).filter(item => !isMachineFaultBlocker(item));
    if (checks.length > 0) return checks;
    const reported = findStageThread(stageThreads, singletonStageKey("fixer", before.fixRound))?.blockers ?? [];
    if (reported.length > 0) return reported;
    // The repair before this one broke off without a word, so what it was started for is still to be done.
    for (let round = before.fixRound - 1; round >= 0; round -= 1) {
      const earlier = numberedBlockersOfRound(pipeline, stageThreads, round, acceptedFindingIds);
      if (earlier.length > 0) return earlier;
    }
    return [];
  }
  return [];
}

export function collectReviewEvidence(
  stageThreads: readonly HandoffStageThreadRecord[],
  pipeline: HandoffPipelineRecord,
  acceptedFindingIds?: ReadonlySet<string>,
): { records: HandoffStageThreadRecord[]; blockers: string[]; advisories: string[]; suppressed: string[]; clean: boolean } {
  const criticKinds = effectiveReviewCriticKinds(pipeline, stageThreads);
  const records = criticKinds
    .map(criticKind => findStageThread(stageThreads, reviewStageKey(criticKind, pipeline.fixRound, activeClosingRound(pipeline))))
    .filter((record): record is HandoffStageThreadRecord => record !== null);
  const blockers: string[] = [];
  const advisories: string[] = [];
  const suppressed: string[] = [];
  let clean = true;
  // A missing review is no finding: it is asked for again, and in the end the judge does it.
  for (const record of records.filter(candidate => !answerIsMissing(candidate))) {
    // Runs stored before v1.11 may hold the marker beside real findings.
    const filtered = filterAcceptedFindings(
      record.blockers.filter(item => item !== MISSING_STATUS_BLOCKER), acceptedFindingIds,
    );
    suppressed.push(...filtered.suppressed);
    const actionableForRecord: string[] = [];
    let noted = 0;
    for (const item of filtered.remaining) {
      if (isNotedFinding(item)) {
        advisories.push(item);
        noted += 1;
      } else if (record.verdict === "pass" && classifyBlockerSeverity(item) === "advisory") {
        advisories.push(item);
      } else {
        actionableForRecord.push(item);
        blockers.push(item);
      }
    }
    // A failed answer holds nothing when all of it was accepted by the owner or is only noted.
    const nothingHolds =
      record.verdict !== "pass" &&
      actionableForRecord.length === 0 &&
      (noted === 0 ? filtered.suppressed.length > 0 : record.verdict !== "blocked");
    if (!nothingHolds && (record.verdict !== "pass" || actionableForRecord.length > 0)) {
      clean = false;
      if (actionableForRecord.length === 0) {
        blockers.push(record.modelRole + " did not return a passing verdict");
      }
    }
  }
  return {
    records,
    blockers: withoutRepeats(uniqueStrings(blockers)),
    advisories: uniqueStrings(advisories),
    suppressed: uniqueStrings(suppressed),
    clean,
  };
}
