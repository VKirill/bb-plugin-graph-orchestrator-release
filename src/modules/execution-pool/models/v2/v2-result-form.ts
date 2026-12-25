/** The form an agent of a v2 run hands its result in, the text lines that stand in for it, and the lesson of a run. */
import {
  MOST_LESSON_CHARS, v2StageResultSchema, type V2StageKind, type V2StageRecord, type V2StageResult,
} from "@/src/contracts/v2-schemas";
import { redactForOutside, redactForProject } from "@/src/shared/redaction";
import { z } from "zod";
import { isMachineFaultBlocker } from "../stage0-checks";
import { cutAtSentence } from "../text-cut";
import { validateV2Slices } from "./v2-slices";

export const V2_STAGE_RESULT_TOOL_NAME = "v2_stage_result";

/** The stages an agent works on; the checks and the delivery are done by the program. */
export type V2AgentStageKind = Exclude<V2StageKind, "stage0" | "delivery">;

/** A repair goes into the chat of its author, and a chat keeps the form it began with: all writers share one. */
export const V2_WRITER_STAGES: ReadonlySet<V2StageKind> = new Set(["code", "build_fix", "review_fix", "strong_fix"]);

/** Each agent sees only the fields it may fill in. */
export function v2StageResultParameters(kind: V2AgentStageKind): Record<string, unknown> {
  const { status, summary, blockers, slices, lesson, ownerNeed } = v2StageResultSchema.shape;
  const shape = z.strictObject({
    status,
    summary,
    ownerNeed,
    ...(kind === "plan" ? { slices: slices.unwrap() } : { blockers }),
    ...(V2_WRITER_STAGES.has(kind) ? { lesson } : {}),
  });
  return z.toJSONSchema(shape, { io: "input" }) as Record<string, unknown>;
}

export type V2FormAnswer = { ok: true; result: V2StageResult } | { ok: false; problems: string[] };

export interface V2FormContext {
  kind: V2AgentStageKind;
  /** The parts of the plan, for the blockers of a review. */
  sliceIds?: readonly string[];
}

/** Strict: whatever is refused here is told to the agent, which still works and can put it right. */
export function parseV2StageResult(raw: unknown, { kind, sliceIds = [] }: V2FormContext): V2FormAnswer {
  const parsed = v2StageResultSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, problems: parsed.error.issues.slice(0, 20).map((issue) => (issue.path.join(".") || "the form") + ": " + issue.message) };
  }
  const result = parsed.data;
  const problems: string[] = [];
  if (result.status === "needs_owner" && (result.ownerNeed ?? "") === "") {
    problems.push("ownerNeed is missing: name in one sentence what the owner has to supply or decide");
  }
  if (kind !== "plan" && result.slices !== undefined) problems.push("slices: only the planner fills it in");
  if (kind === "plan" && result.status === "pass") {
    const plan = validateV2Slices(result.slices ?? []);
    if (!plan.ok) problems.push(...plan.problems);
  }
  if (kind === "review") {
    if (result.status === "fail" && result.blockers.length === 0) {
      problems.push("status is fail, but blockers is empty: name each real defect, or choose pass");
    }
    for (const { sliceId } of result.blockers) {
      if (sliceId !== undefined && sliceIds.length > 0 && !sliceIds.includes(sliceId)) {
        problems.push(`blockers.sliceId: ${sliceId} is no part of this plan (${sliceIds.join(", ")}); leave it out when it belongs to no single one`);
      }
    }
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, result };
}

const TEXT_KEY = /^[ \t>*_`]*V2_(STATUS|SUMMARY|BLOCKERS|LESSON|OWNER_NEED|SLICES)[*_`]*[ \t]*:[*_`]*/;

/** The value of each V2_ line, with the lines that follow it up to the next one. The last one of a name counts. */
function textFields(text: string): Map<string, string> {
  const fields = new Map<string, string>();
  let name: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const key = TEXT_KEY.exec(line);
    if (key !== null) {
      name = key[1]!;
      fields.set(name, line.slice(key[0].length).trim());
    } else if (name !== null) {
      fields.set(name, fields.get(name)! + "\n" + line);
    }
  }
  return fields;
}

function jsonOf(value: string): unknown {
  const bare = value.trim().replace(/^```(?:json)?\s*/i, "");
  const end = bare.lastIndexOf("]");
  try {
    return JSON.parse(bare.slice(0, end + 1)) as unknown;
  } catch {
    return undefined;
  }
}

const oneLine = (text: string | undefined): string => (text ?? "").trim().split("\n")[0]!.trim();

function blockersOfText(value: string | undefined): unknown[] {
  const text = (value ?? "").trim();
  if (text === "" || /^(\[\s*\]|none|-)\.?$/i.test(oneLine(text))) return [];
  const json = jsonOf(text);
  const entries = Array.isArray(json) ? json : redactForOutside(text).split("\n")
    .map((line) => line.replace(/^\s*(?:[-*]|\d+\.)\s*/, "").trim()).filter(Boolean);
  return entries.slice(0, 30).map((entry: unknown) =>
    typeof entry === "string" ? { problem: cutAtSentence(redactForOutside(entry), 1000) } : entry);
}

/**
 * For an agent that has no tools of a plugin. Null when the text holds no status line, or what it holds is no valid form:
 * then there is no result, and a review without a result is never a pass.
 */
export function parseV2TextResult(text: string, context: V2FormContext): V2StageResult | null {
  const fields = textFields(text);
  // The whole word and nothing else: an echo of the template "pass|fail|needs_owner" is no answer.
  const status = oneLine(fields.get("STATUS")).toLowerCase().replace(/^[*`]+|[*`.]+$/g, "");
  if (status === "") return null;
  // Mask whole fields before a line or length limit could split a credential.
  const lesson = oneLine(redactForOutside(fields.get("LESSON") ?? ""));
  const ownerNeed = oneLine(redactForOutside(fields.get("OWNER_NEED") ?? ""));
  const slices = fields.has("SLICES") ? jsonOf(fields.get("SLICES")!) : undefined;
  const answer = parseV2StageResult({
    status,
    summary: cutAtSentence(redactForOutside(fields.get("SUMMARY") ?? "").trim() || "No summary was given.", 4000),
    // A pass that lists blockers is refused like a form that does: it is no pass.
    blockers: blockersOfText(fields.get("BLOCKERS")),
    ...(slices === undefined ? {} : { slices }),
    ...(/^(|none|-)\.?$/i.test(lesson) ? {} : { lesson: cutAtSentence(lesson, MOST_LESSON_CHARS) }),
    ...(/^(|none|-)\.?$/i.test(ownerNeed) ? {} : { ownerNeed: cutAtSentence(ownerNeed, 1000) }),
  }, context);
  return answer.ok ? answer.result : null;
}

/** A form that was handed in always wins; the text is read only when there is none. */
export function v2ResultOfStage(
  input: V2FormContext & { form: V2StageResult | null; finalText: string | null },
): { result: V2StageResult | null; from: "form" | "text" | "none" } {
  if (input.form !== null) return { result: input.form, from: "form" };
  const result = input.finalText === null ? null : parseV2TextResult(input.finalText, input);
  return { result, from: result === null ? "none" : "text" };
}

function lessonLine(text: string): string | null {
  // Redaction comes first: half a key is not recognised any more.
  const line = redactForProject(text).replace(/<!--|-->/g, "").replace(/\s+/g, " ").trim();
  return line === "" ? null : cutAtSentence(line, MOST_LESSON_CHARS);
}

/** Review findings first, then code defects from checks that led to a successful repair. */
export function defectsOfRun(stages: readonly V2StageRecord[]): string[] {
  const reviews = stages.filter(({ stage, verdict }) => stage === "review" && verdict === "fail")
    .flatMap(({ result }) => (result === null ? [] : result.blockers.length > 0 ? result.blockers.map(({ problem }) => problem) : [result.summary]));
  const defects = new Set(reviews);
  // Checks and repairs are sequential. A retry of the checks replaces the previous failure.
  let failures: string[] = [];
  for (const { stage, status, verdict, data, result } of stages) {
    if (stage === "stage0") {
      failures = status === "completed" && verdict === "fail" ? data.blockers ?? [] : [];
    } else if (stage === "build_fix" && status === "completed" && verdict === "pass") {
      const problems = failures.length ? failures : [result?.summary ?? ""];
      for (const problem of problems) {
        if (isMachineFaultBlocker(problem)) continue;
        const line = lessonLine(problem);
        if (line !== null) defects.add(line);
      }
    }
  }
  return [...defects];
}

/** Prefer a repairer's explicit lesson, then a review finding, then a repaired Stage-0 defect. */
export function lessonOfRun(stages: readonly V2StageRecord[], defects = defectsOfRun(stages)): string | null {
  const repairs = stages.filter(({ stage, status, verdict }) => status === "completed" && verdict === "pass" &&
    (stage === "build_fix" || stage === "review_fix" || stage === "strong_fix"));
  if (repairs.length === 0) return null;
  const said = repairs.flatMap(({ result }) => (result?.lesson ? [result.lesson] : [])).at(-1);
  const text = said ?? defects[0];
  return text === undefined ? null : lessonLine(text);
}
