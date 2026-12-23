/**
 * A fast model that only picks an answer, tried next to today's rules. Its answers are stored and change nothing:
 * the numbers have to show first that it decides better.
 */
import type { HandoffRouteSize } from "@/src/contracts/handoff-schemas";
import {
  FINDING_EFFECT_MEANINGS,
  FINDING_EFFECTS,
  type FindingEffect,
  type ReviewFinding,
} from "@/src/contracts/stage-result-schemas";
import { z } from "zod";
import { NORMAL_ROUTE_MAX_CODE_FILES, TINY_ROUTE_MAX_CODE_FILES } from "./route-plan";
import { redactForProject, redactSecrets } from "./stage0-checks";
import { holdsTheRun } from "./stage-result";

/** Header lines that carry a session, to the end of the line. */
const SESSION_LINE = /\b((?:set-)?cookie|(?:proxy-)?authorization)(["'`]?\s*[:=]\s*)\S.*/gi;
const SECRET_NAME = "(?:passw(?:or)?d|passphrase|passcode|secret|token|api[_ -]?key|access[_ -]?key|private[_ -]?key|парол[а-яё]{0,20}|ключ[а-яё]{0,20})[\\w-]{0,400}";
/** Also with the escaped quotes of a JSON text inside a JSON text. */
const NAMED = `(${SECRET_NAME}\\\\*["'\`]?\\s*[:=])`;
/** Everything below a name that is indented or a list, as YAML and JSON write a long value or several. */
const NAMED_BLOCK = new RegExp(`${NAMED}[ \\t]*(?:[|>][-+\\d]*|\\\\*["'\`]|[\\[{(])?[ \\t]*(?:\\r?\\n(?:[ \\t]+|[-\\]})])[^\\n]*)+`, "gi");
/** Otherwise its whole line, or the next one when nothing follows the name: where a value ends cannot be told. */
const NAMED_LINE = new RegExp(`${NAMED}[ \\t]*(?:\\r?\\n\\s*)?[^\\s][^\\n]*`, "gi");
const QUOTED = "\\\\*\"[^\"\\n]*\"|\\\\*'[^'\\n]*'|`[^`\\n]*`";
const COMMAND_VALUE = new RegExp(`(--?${SECRET_NAME}[ \\t]+)(?:${QUOTED}|\\S+)`, "gi");
const ANY_MAIL_ADDRESS = /(?<![\p{L}\p{N}._+-])[\p{L}\p{N}._+-]+(?:@|%40)[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/giu;
/** Also as it stands in a JSON log, with every separator twice. */
const WINDOWS_HOME = /\b[a-z]:[\\/]+(?:users|documents and settings)[\\/]+[^\\/\r\n"'`]+/gi;

/**
 * Stricter than what is written into a project: a word too many may be missing in a question to an outside service,
 * a password may not be in it. So a named value goes whatever it looks like, with the rest of its line.
 */
export function redactForOutside(text: string): string {
  // Whole keys and addresses with a login go first: what follows would take pieces out of them and hide the rest.
  return redactForProject(redactSecrets(text)
    .replace(SESSION_LINE, "$1$2[redacted]").replace(NAMED_BLOCK, "$1[redacted]").replace(COMMAND_VALUE, "$1[redacted]")
    .replace(NAMED_LINE, "$1[redacted]")
    .replace(ANY_MAIL_ADDRESS, "[email]").replace(WINDOWS_HOME, "~"));
}

/** Below this the heavier of both answers counts. */
const SURE_ENOUGH = 0.7;
const MOST_CHARS = 20_000;

export const SHADOW_KINDS = ["route_size", "route_risk", "finding_effect"] as const;
export type ShadowKind = (typeof SHADOW_KINDS)[number];

export type DecisionQuestion =
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "noul"; instructions: string };

const answerSchema = z.discriminatedUnion("type", [
  z.looseObject({ type: z.literal("choice"), choice: z.string(), confidence: z.number() }),
  z.looseObject({ type: z.literal("noul"), noul: z.number(), confidence: z.number() }),
]);
export const decisionAnswersSchema = z.looseObject({ answers: z.record(z.string(), answerSchema) });
export type DecisionAnswers = z.infer<typeof decisionAnswersSchema>["answers"];

/** One question, with today's answer and the way to read the new one. */
export interface ShadowQuestion {
  kind: ShadowKind;
  /** What the question is about, inside its run. */
  subject: string;
  today: string;
  question: DecisionQuestion;
  /** What the program would do with this answer, with every safeguard. Null for an answer that is none of the choices. */
  decide(answer: DecisionAnswers[string]): string | null;
}

/** The lightest route first. */
const SIZES: readonly HandoffRouteSize[] = ["tiny", "normal", "unclear", "large"];
const SIZE_MEANINGS: Record<HandoffRouteSize, string> = {
  tiny: `It is clear what is wrong or wanted and where, and at most ${String(TINY_ROUTE_MAX_CODE_FILES)} source files change.`,
  normal: `It is clear what is wanted and roughly where. One result, up to ${String(NORMAL_ROUTE_MAX_CODE_FILES)} source files, no plan of several tasks.`,
  unclear: "The cause of the fault or the place in the code is not known, so somebody has to find it out first.",
  large: "Several results that can be built and checked one by one, or more source files than one task should change.",
};

const RISKS = ["low", "medium", "high"] as const;
type Risk = (typeof RISKS)[number];

const sizeOf = (value: string): HandoffRouteSize | null => SIZES.find((size) => size === value) ?? null;

export function routeQuestions(today: { size: HandoffRouteSize; risk: Risk }): ShadowQuestion[] {
  return [
    {
      kind: "route_size", subject: "route", today: today.size,
      question: { type: "choice", instructions: "How much work is the change this request asks for?", criteria: { ...SIZE_MEANINGS } },
      decide(answer) {
        const size = answer.type === "choice" ? sizeOf(answer.choice) : null;
        if (size === null || answer.confidence >= SURE_ENOUGH) return size;
        return SIZES[Math.max(SIZES.indexOf(size), SIZES.indexOf(today.size))]!;
      },
    },
    {
      kind: "route_risk", subject: "route", today: today.risk === "high" ? "high" : "not_high",
      question: {
        type: "noul",
        instructions: "Does this change touch money, sign-in, access rights, secrets or stored data in a way that a mistake would lose data or money, leak a secret or open access?",
      },
      decide(answer) {
        if (answer.type !== "noul") return null;
        // Files that are dangerous stay dangerous, whatever the model says.
        return today.risk === "high" || answer.noul >= 0.5 || answer.confidence < SURE_ENOUGH ? "high" : "not_high";
      },
    },
  ];
}

/** The reviewer's own effect stays out of the question; the model has to see it from the scenario. */
export function findingQuestions(threadId: string, findings: readonly ReviewFinding[]): ShadowQuestion[] {
  return findings.map(({ problem, scenario, effect }, index) => ({
    kind: "finding_effect", subject: threadId + "#" + String(index), today: effect,
    question: {
      type: "choice",
      instructions: redactForOutside("A reviewer wrote about the change:\nProblem: " + problem + "\nScenario: " + scenario + "\n\nWhat does the scenario prove?").slice(0, MOST_CHARS),
      criteria: { ...FINDING_EFFECT_MEANINGS },
    },
    decide(answer) {
      const proposed: FindingEffect | undefined = answer.type === "choice" ? FINDING_EFFECTS.find((entry) => entry === answer.choice) : undefined;
      if (proposed === undefined) return null;
      // A finding may lose its hold on the run only when the model is sure, and never one about data or access.
      const letsGo = holdsTheRun(effect) && !holdsTheRun(proposed);
      return letsGo && (answer.confidence < SURE_ENOUGH || effect === "data_loss" || effect === "secret_or_access") ? effect : proposed;
    },
  }));
}

/** What leaves for the outside service: the request, without secrets, addresses and names of home folders. */
export function decisionInput(run: { title: string; goal: string }): string {
  return redactForOutside("Title: " + run.title + "\n\nRequest:\n" + run.goal).slice(0, MOST_CHARS);
}

export interface ShadowDecision {
  projectId: string;
  runId: string;
  kind: ShadowKind;
  subject: string;
  today: string;
  /** Null when no usable answer came. */
  proposed: string | null;
  answer: string | null;
  confidence: number | null;
  latencyMs: number;
  error: string | null;
  createdAt: number;
}

export interface ShadowSummary {
  kind: ShadowKind;
  asked: number;
  answered: number;
  same: number;
  /** Findings that hold the run today and would not any more, and the other way round. */
  released: number;
  held: number;
  slowestMs: number;
}

export function summarizeShadow(decisions: readonly ShadowDecision[]): ShadowSummary[] {
  const holds = (effect: string): boolean => holdsTheRun(effect as FindingEffect);
  return SHADOW_KINDS.flatMap((kind) => {
    const asked = decisions.filter((decision) => decision.kind === kind);
    if (asked.length === 0) return [];
    const answered = asked.flatMap(({ today, proposed }) => proposed === null ? [] : [{ today, proposed }]);
    const turned = (before: boolean): number => kind !== "finding_effect" ? 0
      : answered.filter(({ today, proposed }) => holds(today) === before && holds(proposed) !== before).length;
    return [{
      kind, asked: asked.length, answered: answered.length, same: answered.filter(({ today, proposed }) => today === proposed).length,
      released: turned(true), held: turned(false), slowestMs: Math.max(...asked.map(({ latencyMs }) => latencyMs)),
    }];
  });
}
