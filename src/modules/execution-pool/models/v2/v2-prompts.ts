/**
 * The first message of each agent of a v2 run, and the messages written into a warm chat. Short on purpose: what the
 * owner asked, the part to do, and how to hand the result in.
 */
import {
  LESSONS_FOR_CODERS, MOST_REVIEW_ROUNDS, type V2Blocker, type V2RunRecord, type V2Slice,
} from "@/src/contracts/v2-schemas";
import { redactForOutside } from "@/src/shared/redaction";
import { cutAtSentence } from "../text-cut";
import { V2_STAGE_RESULT_TOOL_NAME, type V2AgentStageKind } from "./v2-result-form";
import type { V2AgentStart } from "./v2-state-machine";

const MOST_FAILURES_SHOWN = 8;
const MOST_FAILURE_CHARS = 2500;

const block = (tag: string, lines: ReadonlyArray<string | null>): string[] => {
  // Protect direct callers and older context too. A named credential must not swallow a neighbouring field.
  const body = lines.filter((line): line is string => line !== null && line !== "").map((line) => redactForOutside(line));
  return body.length === 0 ? [] : ["<" + tag + ">", ...body, "</" + tag + ">"];
};

function requestLines(run: V2RunRecord): string[] {
  return [
    ...block("owner_words", [run.data.ownerWords ?? null]),
    ...block("task", [run.title, run.goal]),
  ];
}

const lessonLines = (lessons: readonly string[]): string[] =>
  block("lessons_of_this_project", lessons.slice(-LESSONS_FOR_CODERS).map((lesson) => "- " + lesson));

const sliceLines = (slice: V2Slice): string[] => block("your_part", [
  slice.id + ": " + slice.title,
  slice.task,
  "Paths you may change:",
  ...slice.ownsPaths.map((path) => "- " + path),
  "Done when:",
  ...slice.doneWhen.map((point) => "- " + point),
]);

const blockerLines = (tag: string, blockers: readonly V2Blocker[]): string[] => block(tag, blockers.map((blocker, index) =>
  String(index + 1) + ". " + (blocker.sliceId === undefined ? "" : "[" + blocker.sliceId + "] ") + blocker.problem +
  (blocker.scenario === undefined ? "" : " — " + blocker.scenario)));

/** Only the failing commands and what they printed. */
export const failureLines = (failures: readonly string[]): string[] => block("failing_checks",
  failures.slice(0, MOST_FAILURES_SHOWN).map((failure) => cutAtSentence(redactForOutside(failure), MOST_FAILURE_CHARS)));

const ownerAnswerLines = (answer: string | null): string[] => block("owner_answer", [answer]);

/** How the result is handed in, the same words in every first message. */
export function resultLines(kind: V2AgentStageKind): string[] {
  const statuses = kind === "review" ? "pass (no real defect), fail or needs_owner" : "pass, fail or needs_owner";
  return block("result", [
    "When your work is done, call the tool " + V2_STAGE_RESULT_TOOL_NAME + " (it may be shown with a prefix). Status " + statuses +
      ". needs_owner only for what the owner alone can supply (login, access, paid spend, an open product decision), named in ownerNeed.",
    "Write in English; ownerNeed in the language of the task, because the owner reads it.",
    "Only when you have no such tool, end your last message with these lines instead:",
    "V2_STATUS: pass|fail|needs_owner",
    "V2_SUMMARY: <one sentence>",
    ...(kind === "plan" ? ["V2_SLICES: <JSON array of the parts>"] : ["V2_BLOCKERS: [] or a JSON array"]),
    ...(kind === "plan" || kind === "review" ? [] : ["V2_LESSON: <one line, or none>"]),
    "V2_OWNER_NEED: <one sentence, or none>",
  ]);
}

const WORKER_RULES = [
  "Work only in the run's working copy you were started in. Do not commit, push or switch branches: the program delivers.",
  "Run narrow checks of what you change. The program runs the project's build, tests, lint and secret scan after you.",
];

export function plannerPrompt(run: V2RunRecord, lessons: readonly string[] = [], ownerAnswer: string | null = null): string {
  return [
    "You plan a programming task. Read the code you need, change nothing, then hand in the plan.",
    "Cut the work into 1 to 3 cohesive module parts. Default: 1 part for small and medium work. 2 or 3 parts only for a new " +
      "application or feature with separate layers, such as Core and UI.",
    "The parts are built one after another by one coder each, in the same working copy; dependsOn gives the order.",
    "No micro-cards, no separate parts for tests or docs. Do not invent requirements or edge cases the owner did not ask for.",
    "Each part: id (short, lower case), title, task (all its coder must know), ownsPaths (files and folders relative to the " +
      "project, no patterns), dependsOn, doneWhen (1 to 5 observable points).",
    ...requestLines(run),
    ...lessonLines(lessons),
    ...ownerAnswerLines(ownerAnswer),
    ...resultLines("plan"),
  ].join("\n");
}

export function coderPrompt(
  run: V2RunRecord, slice: V2Slice, lessons: readonly string[] = [], ownerAnswer: string | null = null,
): string {
  const others = run.slices.filter(({ id }) => id !== slice.id).map(({ id, title }) => "- " + id + ": " + title);
  return [
    "You write the code of one part of a task, completely, with the tests it needs.",
    ...WORKER_RULES,
    ...requestLines(run),
    ...sliceLines(slice),
    ...block("other_parts", others),
    ...lessonLines(lessons),
    ...ownerAnswerLines(ownerAnswer),
    ...resultLines("code"),
  ].join("\n");
}

/** Into the warm chat of the author: it knows the task already. */
export function buildFixPrompt(failures: readonly string[], ownerAnswer: string | null = null): string {
  return [
    "The program's checks fail on your work. Fix the cause, without weakening or skipping a check.",
    ...failureLines(failures),
    ...ownerAnswerLines(ownerAnswer),
    "Hand in a new result with " + V2_STAGE_RESULT_TOOL_NAME + ".",
  ].join("\n");
}

/** Into the warm chat of the author of a part. */
export function reviewFixPrompt(blockers: readonly V2Blocker[], ownerAnswer: string | null = null): string {
  return [
    "An independent reviewer found real defects. Look at the files as they are now, then repair the root cause of each.",
    ...blockerLines("defects", blockers),
    ...ownerAnswerLines(ownerAnswer),
    "Hand in a new result with " + V2_STAGE_RESULT_TOOL_NAME + "; add one line in lesson a later coder of this project should know.",
  ].join("\n");
}

export function reviewerPrompt(run: V2RunRecord, previous: readonly V2Blocker[] = [], ownerAnswer: string | null = null): string {
  const change = run.reviewChange;
  return [
    "You are the only independent reviewer of this change. Read only: change nothing and run no builds or tests.",
    change === null
      ? "Read the changed files in the working copy."
      : "Read the patch " + redactForOutside(change.patchPath) + " to its end, then the changed files and their callers.",
    "Judge only two things: (1) the owner's words and the scenarios they state; (2) real defects: a crash, data loss, a leak " +
      "of a secret or a broken mask, a broken screen flow or contract. A blocker names file:line and who does what and what " +
      "happens then.",
    "Never block on theoretical micro-races or speculative edge cases (for example a second failure during a rollback on a " +
      "FAT32 disk), on style, on taste or on tests you would have liked.",
    ...(previous.length === 0 ? [] : [
      "This is a re-review after a repair (at most " + String(MOST_REVIEW_ROUNDS) + " rounds). Verify that each earlier defect is repaired.",
      change?.incrementalFromTree === undefined
        ? "Review the changes of the whole run, not just the last repair."
        : "The patch holds only what changed since the last review. Look for new defects in this diff only.",
      ...blockerLines("earlier_defects", previous),
    ]),
    "Name in sliceId the part a defect belongs to; leave it out when it spans parts or a shared file.",
    ...requestLines(run),
    ...block("parts", run.slices.flatMap((slice) => [
      slice.id + ": " + slice.title + " (" + slice.ownsPaths.join(", ") + ")",
      ...slice.doneWhen.map((point) => "  - " + point),
    ])),
    ...ownerAnswerLines(ownerAnswer),
    ...resultLines("review"),
  ].join("\n");
}

export function strongFixerPrompt(
  run: V2RunRecord, blockers: readonly V2Blocker[], lessons: readonly string[] = [], ownerAnswer: string | null = null,
): string {
  return [
    "You repair what a review and an earlier repair have left. Surgical work: the root cause of each verified defect below and " +
      "nothing else. No refactoring, no new features. This is the last repair before the owner is asked.",
    ...WORKER_RULES,
    ...requestLines(run),
    ...blockerLines("remaining_defects", blockers),
    ...(run.reviewChange === null ? [] : ["The last reviewed change is in " + redactForOutside(run.reviewChange.patchPath) + "."]),
    ...lessonLines(lessons),
    ...ownerAnswerLines(ownerAnswer),
    ...resultLines("strong_fix"),
  ].join("\n");
}

/** The text of one start the planner asked for, for a new chat or for a warm one. */
export function v2PromptOfStart(run: V2RunRecord, start: V2AgentStart, lessons: readonly string[] = []): string {
  const answer = start.ownerAnswer;
  // A warm repair always names what to repair; the others already have their task in the chat.
  const repairs = start.kind === "build_fix" || start.kind === "review_fix" || start.kind === "strong_fix";
  if (start.way === "continue" && (start.purpose === "correct" || (start.purpose === "owner_answer" && !repairs))) {
    return [
      start.purpose === "correct" ? "Your last answer could not be used:" : "The owner was asked and has answered. Go on with your task.",
      ...start.problems.map((problem) => "- " + redactForOutside(problem)),
      ...ownerAnswerLines(answer),
      "Hand in a new result with " + V2_STAGE_RESULT_TOOL_NAME + ".",
    ].join("\n");
  }
  const slice = run.slices.find(({ id }) => id === start.sliceId);
  const context = slice === undefined ? requestLines(run) : [...requestLines(run), ...sliceLines(slice)];
  switch (start.kind) {
    case "plan":
      return [plannerPrompt(run, lessons, answer), ...start.problems.map((problem) => "Correct: " + redactForOutside(problem))].join("\n");
    case "code":
      return slice === undefined ? [...context, ...resultLines("code")].join("\n") : coderPrompt(run, slice, lessons, answer);
    case "build_fix": {
      const fix = buildFixPrompt(start.checkFailures, answer);
      return start.way === "continue" ? fix
        : ["You repair code another agent wrote.", ...WORKER_RULES, ...context, ...lessonLines(lessons), fix, ...resultLines("build_fix")].join("\n");
    }
    case "review_fix": {
      const fix = reviewFixPrompt(start.blockers, answer);
      return start.way === "continue" ? fix
        : ["You repair code another agent wrote.", ...WORKER_RULES, ...context, ...lessonLines(lessons), fix, ...resultLines("review_fix")].join("\n");
    }
    case "review":
      return reviewerPrompt(run, start.blockers, answer);
    case "strong_fix":
      return strongFixerPrompt(run, start.blockers, lessons, answer);
  }
}
