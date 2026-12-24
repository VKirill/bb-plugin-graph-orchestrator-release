/** What an agent of a run is told at its start, and what it may hand in at its end. */
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type HandoffPipelineRecord, handoffPipelineRecordSchema, type HandoffStage, handoffTaskCardSchema, type HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import { pmOnboardProjectInputSchema } from "@/src/contracts/pm-schemas";
import { STAGE_TEXT_LIMITS, type StageResultInput, stageResultInputSchema } from "@/src/contracts/stage-result-schemas";
import {
  buildHierarchicalStagePrompt, COMPACT_PROJECT_CONTEXT_CHARS, compactProjectContext, evaluateHandoffAutoTriage,
  type HandoffFinding, type HierarchicalHandoffPromptContext, NO_DESKTOP_RULE, normalizeStageResultInput, stageResultProblems,
  withDesktopRule, withSynthesizedMissingPointFindings,
} from "@/src/modules/execution-pool";
import { buildDialogModeInstructions } from "@/src/modules/pm-room";
import { driverWithAgents } from "./fixtures/driver";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length > 0) cleanups.pop()?.(); });

const GOAL = "Add an export button to the orders page: the owner downloads the orders of a chosen month as a CSV file. " +
  "Cancelled orders are left out, amounts keep two decimals, and the file name holds the month.";
const OWNER_WORDS = "I want to download the orders of a month.";
const NO_GOS = "No-Gos: never change prices; never charge a card twice";
const conventions = (count: number): string =>
  Array.from({ length: count }, (_, index) => "Convention " + String(index) + ": keep modules small and tested.").join("\n");
/** The notes of a project as a mature one has them: several thousand characters. */
const LONG_PASSPORT = "Product: Shop for cakes.\n" + conventions(80) + "\n" + NO_GOS;

const task = (ownsPaths: string[], extra: Partial<HandoffWaveTask> = {}): HandoffWaveTask => ({
  nodeId: "K1", title: "Export of orders", prompt: "Add the export of orders and its button.", waveIndex: 0, ownsPaths, dependsOn: [],
  doneWhen: ["K1.1 The button downloads a CSV file", "K1.2 Cancelled orders are absent", "K1.3 npm test passes"], ...extra,
});
const WEB_PATHS = ["src/orders/export.ts", "src/orders/OrdersPage.tsx"];
const SWIFT_PATHS = ["Sources/Orders/Export.swift", "Sources/Orders/OrdersView.swift"];

const changeOf = (paths: readonly string[], extra: object = {}) => ({
  patchPath: ".orchestrator/tmp/change-r0.patch", baseCommit: "a".repeat(40), tree: "b".repeat(40), headCommit: "a".repeat(40), round: "r0",
  fileCount: paths.length, added: 80, deleted: 3, files: paths.map((path) => ({ path, added: 40, deleted: 1, omitted: false })),
  otherPaths: [], otherPathCount: 0, ...extra,
});

function run(paths: string[] = WEB_PATHS, overrides: object = {}): HandoffPipelineRecord {
  return handoffPipelineRecordSchema.parse({
    pipelineId: "hp-diet", runId: "run-diet", projectId: "p", environmentId: null, workspaceRoot: "/work/copy", hostId: "h", parentThreadId: "thr",
    routeKind: "feature", workType: "frontend-design", title: "Export of orders", goal: GOAL, ownerWords: OWNER_WORDS,
    qualityLoopMode: "blockers-only", maxFixRounds: 2, coderFixAttempts: 2, fixerEscalationAttempts: 2, autoEscalateFailures: 2,
    maxParallelWorkers: 3, pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "wave_exec", status: "running", fixRound: 0,
    currentWaveIndex: 0, waveTasks: [task(paths)], error: null, createdAt: 1, updatedAt: 1, completedAt: null,
    routePlan: { version: 1, size: "normal", researchRays: [], reviewers: ["code-critic"], riskZones: [] },
    reviewChange: changeOf(paths), ...overrides,
  });
}

const prompt = (stage: HandoffStage, pipeline: HandoffPipelineRecord, context: HierarchicalHandoffPromptContext = {}): string =>
  buildHierarchicalStagePrompt(stage, pipeline, { projectContextSummary: LONG_PASSPORT, ...context });
const coder = (pipeline = run(), context: HierarchicalHandoffPromptContext = {}) =>
  prompt("wave_exec", pipeline, { role: "code-worker", task: pipeline.waveTasks[0]!, ...context });
const fixer = (pipeline = run(WEB_PATHS, { stage: "fixer", fixRound: 1 }), context: HierarchicalHandoffPromptContext = {}) =>
  prompt("fixer", pipeline, { role: "code-worker", blockers: ["F1 src/orders/export.ts:12 loses the last row"], ...context });
const critic = (pipeline = run(WEB_PATHS, { stage: "review_fanout" }), context: HierarchicalHandoffPromptContext = {}) =>
  prompt("review_fanout", pipeline, { role: "critic", criticKind: "code-critic", ...context });
const PREVIOUS: HandoffFinding[] = [{ id: "F1", severity: "blocker", text: "src/orders/export.ts:12 loses the last row — a month is exported" } as HandoffFinding];
const secondRound = () => critic(
  run(WEB_PATHS, { stage: "review_fanout", fixRound: 1, reviewChange: changeOf(WEB_PATHS, { round: "r1", incrementalFromTree: "c".repeat(40) }) }),
  { previousFindings: PREVIOUS },
);
const architect = (context: HierarchicalHandoffPromptContext = {}) =>
  prompt("spec_architect", run(WEB_PATHS, { stage: "spec_architect", waveTasks: [], reviewChange: null }), { role: "pm-readonly", ...context });

describe("the first message stays small", () => {
  const bytes = (text: string): number => Buffer.byteLength(text, "utf8");

  it.each([
    ["the coder", coder, 5.5],
    ["the fixer", fixer, 5.5],
    ["the first review", critic, 8],
    ["the review of a repair", secondRound, 8],
    // The architect reads the notes of the project whole, so its size is measured with short ones.
    ["the architect", () => architect({ projectContextSummary: "Product: Shop for cakes.\n" + conventions(20) + "\n" + NO_GOS }), 8],
  ] as const)("%s gets at most its budget", (_name, build, kilobytes) => {
    expect(bytes(build())).toBeLessThanOrEqual(kilobytes * 1024);
  });

  it.each([["the coder", coder], ["the fixer", fixer], ["the reviewer", critic]] as const)(
    "%s gets the beginning of the project notes and every No-Go",
    (_name, build) => {
      const told = build();
      expect(told).toContain("Convention 0:");
      expect(told).not.toContain("Convention 40:");
      expect(told).toContain(NO_GOS);
      expect(told).toContain("(Shortened. The project's own rule files hold the rest.)");
    },
  );

  it("gives whoever plans the project notes whole", () => {
    expect(architect()).toContain("Convention 79:");
  });

  it("keeps the No-Gos whole when they alone are longer than the short form", () => {
    const noGos = "No-Gos: " + "never touch the ledger; ".repeat(60);
    const short = compactProjectContext(conventions(30) + "\n" + noGos);
    expect(noGos.length).toBeGreaterThan(COMPACT_PROJECT_CONTEXT_CHARS);
    expect(short).toContain(noGos);
    expect(short).not.toContain("Convention 0:");
  });
});

describe("the answer in text is asked only where there is no tool", () => {
  it.each<[string, (context: HierarchicalHandoffPromptContext) => string]>([
    ["the coder", (context) => coder(run(), context)],
    ["the reviewer", (context) => critic(run(WEB_PATHS, { stage: "review_fanout" }), context)],
    ["the architect", (context) => architect(context)],
  ])("%s", (_name, build) => {
    for (const context of [{}, { supportsStageResultTool: true }]) {
      expect(build(context)).toContain("graph_orchestrator_submit_result");
      expect(build(context)).not.toContain("HANDOFF_STATUS:");
    }
    expect(build({ supportsStageResultTool: false })).toContain("HANDOFF_STATUS:");
  });
});

describe("the rule about the desktop", () => {
  it.each([["codex", true], ["acp-codex", true], ["claude-code", false], ["grok", false], [null, false]])("for the provider %s: %s", (providerId, told) => {
    expect(coder(run(), { providerId }).includes(NO_DESKTOP_RULE)).toBe(told);
  });

  it("is added once when the provider is known only at the start of the chat", () => {
    const once = withDesktopRule(coder(), "codex");
    expect(once).toContain("<role_boundary>\n" + NO_DESKTOP_RULE);
    expect(withDesktopRule(once, "codex")).toBe(once);
    expect(withDesktopRule(coder(), "claude-code")).toBe(coder());
  });
});

describe("browser and stylesheet instructions", () => {
  const swift = (overrides: object = {}) => run(SWIFT_PATHS, overrides);
  const context = { projectContextSummary: "Product: a Mac app written in Swift." };

  it("are left out of a native app", () => {
    const told = [
      coder(swift(), context),
      critic(swift({ stage: "review_fanout" }), context),
      critic(swift({ stage: "review_fanout" }), { ...context, criticKind: "visual-critic" }),
    ];
    for (const text of told) {
      expect(text).not.toContain("ego-browser");
      expect(text).not.toContain("CSS/TSX/HTML");
      expect(text).not.toContain("modern-web-guidance");
    }
    // The screen is still read, from its code.
    expect(told[1]).toContain("This change touches the screen");
    expect(told[1]).toContain("Read the view code statically.");
  });

  it("are given for a new screen of a web app", () => {
    expect(coder()).toContain("ego-browser");
    expect(coder()).toContain("modern-web-guidance");
    expect(critic()).toContain("Check the worker's ego-browser proof on desktop and mobile.");
  });
});

describe("the one reviewer", () => {
  it("reads the change for the goal, in the owner's own words", () => {
    const told = critic();
    expect(told).toContain("Check (1) the goal against the owner's words");
    expect(told).toContain(OWNER_WORDS);
  });

  it("is told about security only when the change reaches a sensitive place", () => {
    expect(critic()).not.toContain("auth bypass");
    expect(critic(run(["src/auth/login.ts"], { stage: "review_fanout" }))).toContain("auth bypass, path traversal, injection, secret leakage");
    expect(critic(run(WEB_PATHS, { stage: "review_fanout", riskTier: "high" }))).toContain("auth bypass");
  });

  it("is told about the screen only when the change has one", () => {
    expect(critic()).toContain("This change touches the screen");
    expect(critic(run(["src/orders/export.ts"], { stage: "review_fanout", workType: "backend" }))).not.toContain("This change touches the screen");
  });

  it("is told that the patch of a later round holds only what is new", () => {
    expect(critic()).toContain("Change under review (complete):");
    const later = secondRound();
    expect(later).toContain("Change under review (incremental since previous review tree " + "c".repeat(12));
    expect(later).not.toContain("Change under review (complete):");
    expect(later).toContain("- F1 src/orders/export.ts:12");
    // The first round has read the whole change already.
    expect(later).not.toContain("Check (1) the goal against the owner's words");
  });
});

describe("a long text in the result form", () => {
  const sentences = (length: number): string => "The check ran and passed. ".repeat(Math.ceil(length / 26) + 1).slice(0, length);

  it("may take 2000 characters in the proofs, 1000 in why nothing earlier works", () => {
    expect(STAGE_TEXT_LIMITS).toMatchObject({ proof: 2000, how: 2000, why: 2000, reproduction: 2000, whyNotEarlier: 1000 });
  });

  it("is cut at the end of a sentence instead of being refused", () => {
    const long = sentences(2500);
    const handedIn = {
      status: "pass", summary: "Done.", why: long,
      points: [{ number: "K1.1", answer: "met", proof: long }],
      reproduction: { result: "shown", check: long, before: "exit 1", after: long, instead: long },
      prevention: { stage: "check", how: long, whyNotEarlier: long },
    };
    expect(stageResultInputSchema.safeParse(handedIn).success).toBe(false);
    const { form, truncatedFields } = normalizeStageResultInput(handedIn);
    expect(truncatedFields.sort()).toEqual(["points.0.proof", "prevention.how", "prevention.whyNotEarlier", "reproduction.after", "reproduction.check", "reproduction.instead", "why"]);
    const read = stageResultInputSchema.parse(form);
    expect(read.why!.length).toBeLessThanOrEqual(2000);
    expect(read.why!.endsWith("passed.") || read.why!.endsWith("passed.…")).toBe(true);
    expect(read.prevention!.whyNotEarlier!.length).toBeLessThanOrEqual(1000);
    expect(handedIn.why).toBe(long);
  });

  it("leaves a form within its limits as it is", () => {
    const handedIn = { status: "pass", summary: "Done.", why: sentences(2000) };
    expect(normalizeStageResultInput(handedIn)).toEqual({ form: handedIn, truncatedFields: [] });
  });

  it("does not turn a finished review away", async () => {
    const env = driverWithAgents();
    cleanups.push(env.close);
    expect(await env.start()).toMatchObject({ ok: true });
    await env.handIn("wave_exec:w0:main");
    const answer = env.submit("review_fanout:r0:code-critic", {
      status: "fail", points: [],
      findings: [{ problem: "src/sum.ts:1 " + sentences(4000), scenario: sentences(2000), effect: "ordinary_use" }],
    });
    expect(answer).toMatchObject({ ok: true });
  });

  it("says in the description of the tool which fields a reproduction has", () => {
    const schema = z.toJSONSchema(stageResultInputSchema, { io: "input" }) as { properties: Record<string, { description?: string; properties?: Record<string, { description?: string }> }> };
    const reproduction = schema.properties["reproduction"]!;
    expect(reproduction.description).toContain("result, check, before, after, instead");
    for (const field of ["result", "check", "before", "after", "instead"]) expect(reproduction.properties![field]!.description).toBeTruthy();
  });
});

describe("a point answered with missing", () => {
  const form = (extra: Partial<StageResultInput>) => stageResultInputSchema.parse({ status: "fail", summary: "Looked.", ...extra });
  const missing = { number: "K1.2", answer: "missing" as const, proof: "Cancelled orders are in the file." };
  const pipeline = run(WEB_PATHS, { stage: "review_fanout" });

  it("becomes a finding by itself", () => {
    const { findings } = withSynthesizedMissingPointFindings("review_fanout", form({ findings: [], points: [missing] }), pipeline);
    expect(findings).toEqual([expect.objectContaining({ problem: "K1.2 is missing: Cancelled orders are in the file.", effect: "goal_point_missing" })]);
  });

  it("is not written down twice when a finding names it", () => {
    const named = form({ findings: [{ problem: "K1.2: src/orders/export.ts:4 keeps cancelled orders", scenario: "a month is exported", effect: "goal_point_missing" }], points: [missing] });
    expect(withSynthesizedMissingPointFindings("review_fanout", named, pipeline).findings).toHaveLength(1);
  });

  it("is left to the coder's own form", () => {
    const own = form({ points: [missing] });
    expect(withSynthesizedMissingPointFindings("wave_exec", own, pipeline)).toEqual(own);
  });
});

describe("how a mistake is kept from coming back", () => {
  const passed = stageResultInputSchema.parse({ status: "pass", summary: "Repaired." });
  const asksPrevention = (stage: HandoffStage, overrides: object, repairs?: boolean): boolean =>
    stageResultProblems(stage, passed, run(WEB_PATHS, { stage, fixRound: 1, waveTasks: [task(WEB_PATHS, repairs === true ? { repairs } : {})], ...overrides }), 0)
      .some((problem) => problem.startsWith("prevention is missing"));

  it("is not asked of an ordinary repair round", () => {
    expect(asksPrevention("fixer", {})).toBe(false);
    expect(asksPrevention("fixer", { routeKind: "fix" })).toBe(false);
  });

  it("is asked when a reported bug is repaired, and of the recovery architect", () => {
    expect(asksPrevention("fixer", { routeKind: "fix" }, true)).toBe(true);
    expect(asksPrevention("recovery_architect", {})).toBe(true);
  });
});

describe("no user or agent copy promises a separate security reviewer", () => {
  it("describes unified security checks in auto-triage, onboarding instructions and schema copy", () => {
    const triage = evaluateHandoffAutoTriage({
      requestedRouteKind: "fix",
      requestedWorkType: "backend",
      title: "Fix payment retry",
      goal: "Update src/billing/charge.ts to avoid double charge.",
    });
    expect(triage.riskTier).toBe("high");
    expect(triage.reasons.join(" ").toLowerCase()).not.toContain("security reviewer");
    expect(triage.reasons.join(" ").toLowerCase()).toContain("security checks");

    const dialog = buildDialogModeInstructions({
      participationMode: "pm-and-graph",
      routeOverride: "auto",
      qualityLoopMode: "blockers-only",
      appetitePreset: "medium",
      dialogMode: "standard",
    });
    expect(dialog.toLowerCase()).not.toContain("security reviewer");
    expect(dialog).not.toContain("1-3 source files");

    const schema = z.toJSONSchema(pmOnboardProjectInputSchema, { io: "input" }) as {
      properties: Record<string, { description?: string }>;
    };
    expect((schema.properties["carefulPlaces"]?.description ?? "").toLowerCase()).not.toContain("security reviewer");

    expect(architect()).not.toContain("rename in 12 files");
    const cardSchema = z.toJSONSchema(handoffTaskCardSchema, { io: "input" }) as {
      properties: Record<string, { description?: string }>;
    };
    expect(cardSchema.properties["sizeException"]?.description ?? "").not.toContain("rename in 12 files");
  });
});
