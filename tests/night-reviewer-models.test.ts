import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type {
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import {
  nightReviewerExtractResponseSchema,
  type NightLessonDraft,
} from "@/src/contracts/night-reviewer-schemas";
import {
  NIGHT_REVIEW_EVIDENCE_MAX_CHARS,
  buildEvidence,
  check,
  confirm,
  extract,
  formatCheckPromptInput,
  formatConfirmPromptInput,
  formatExtractPromptInput,
  formatJudgePromptInput,
  isJudgeQuoteGrounded,
  isRealRemark,
  judge,
  maxPerRun,
  nearest,
  overlap,
  pool,
  validateLesson,
} from "@/src/modules/night-reviewer";

function makePipeline(overrides: Partial<HandoffPipelineRecord> = {}): HandoffPipelineRecord {
  return {
    pipelineId: "hp-invented",
    runId: "run-invented",
    projectId: "proj-invented",
    environmentId: null,
    workspaceRoot: null,
    hostId: null,
    parentThreadId: null,
    routeKind: "feature",
    workType: "backend",
    title: "Invented night review fixture",
    goal: "Check the night reviewer with an invented run record.",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 2,
    coderFixAttempts: 1,
    fixerEscalationAttempts: 1,
    autoEscalateFailures: 2,
    maxParallelWorkers: 2,
    pilotFirstRequired: true,
    parallelResearchEnabled: false,
    allowGreenAutoAdvance: false,
    stage: "done",
    status: "failed",
    fixRound: 0,
    currentWaveIndex: 0,
    waveTasks: [],
    error: null,
    createdAt: 1000,
    updatedAt: 1100,
    completedAt: 1100,
    ...overrides,
  };
}

function makeStage(overrides: Partial<HandoffStageThreadRecord> = {}): HandoffStageThreadRecord {
  return {
    stageThreadId: "hst-invented",
    pipelineId: "hp-invented",
    stage: "wave_exec",
    stageKey: "wave_exec:N1",
    threadId: "thr_invented",
    role: "coder",
    modelRole: "code-worker",
    providerId: null,
    model: null,
    waveIndex: 0,
    nodeId: "N1",
    status: "completed",
    verdict: "pass",
    mergeLane: null,
    summary: "The worker finished the assigned slice.",
    blockers: [],
    waveTasks: [],
    error: null,
    createdAt: 1000,
    updatedAt: 1100,
    completedAt: 1100,
    ...overrides,
  };
}

function makeLesson(overrides: Partial<NightLessonDraft> = {}): NightLessonDraft {
  return {
    title: "Verify the stored verdict before treating output as a blocker",
    when: "when reviewing structured output from an orchestrated coding stage",
    cause: "The reviewer stored machine output as a remark, so later readers mistook the plan for a failure.",
    rule: "Classify machine-generated output before storing it as a reviewer remark and keep the raw output in the log.",
    ownerRu: "Заметки этапа сохранялись как ошибки. Урок: сначала отличать служебный журнал от настоящего замечания.",
    target: "orchestrator",
    scope: "universal",
    evidence: ["s1.b1"],
    ...overrides,
  };
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

describe("night-reviewer evidence models", () => {
  it("separates real remarks from structured handoff and JSON lines", () => {
    expect(isRealRemark("The worker claimed tests passed but never ran the focused suite.")).toBe(true);
    expect(isRealRemark("[P1] The worker claimed tests passed but never ran the focused suite.")).toBe(true);
    expect(isRealRemark("[1] The worker claimed tests passed but never ran the focused suite.")).toBe(true);
    expect(isRealRemark("HANDOFF_STATUS: blocked")).toBe(false);
    expect(isRealRemark('{"nodeId":"N1","ownsPaths":["src/x"]}')).toBe(false);
    expect(isRealRemark('[{"nodeId":"N2","ownsPaths":["src/x","src/y"]}]')).toBe(false);
    expect(isRealRemark('["src/modules/alpha.ts", "src/modules/beta.ts"]')).toBe(false);
    expect(isRealRemark("[10, 20, 30, 40, 50, 60, 70, 80, 90]")).toBe(false);
    expect(isRealRemark("too short")).toBe(false);
  });

  it("keeps prose remarks that start with a label and a colon", () => {
    for (const remark of [
      "Regression: 500 errors occur on every checkout after a retry.",
      "Blocker: 3 focused tests still fail after the second fix round.",
      "Note: [s2] claimed the build passed but the log shows exit code 1.",
      "Summary: {the worker} skipped the focused suite before claiming success.",
    ]) {
      expect(isRealRemark(remark)).toBe(true);
    }
    for (const jsonLine of [
      '"title": "Invented storage task for the night reviewer models",',
      '"ownsPaths": ["src/modules/alpha.ts", "src/modules/beta.ts"],',
      'ownsPaths: ["src/modules/alpha.ts", "src/modules/beta.ts"],',
      "dependsOnTaskIdentifiers: [",
      "estimatedMinutesForThisTask: 12345678901234567890,",
    ]) {
      expect(isRealRemark(jsonLine)).toBe(false);
    }
  });

  it("sends a run whose only remark is a labelled prose line to model review", () => {
    const remark = "Regression: 500 errors occur on every checkout after a retry.";
    const evidence = buildEvidence({
      pipeline: makePipeline({ status: "completed", error: null }),
      stageThreads: [makeStage({ verdict: "pass", blockers: [remark] })],
    });

    expect(evidence.needsReview).toBe(true);
    expect(evidence.realRemarks).toBe(1);
    expect(evidence.ids.get("s1.b1")).toBe(remark);
  });

  it("treats a run with only a bracket-tagged remark as needing model review", () => {
    const remark = "[P1] The worker claimed tests passed but never ran the focused suite.";
    const evidence = buildEvidence({
      pipeline: makePipeline({ status: "failed", error: null }),
      stageThreads: [makeStage({ verdict: "fail", blockers: [remark] })],
    });

    expect(evidence.needsReview).toBe(true);
    expect(evidence.realRemarks).toBe(1);
    expect(evidence.ids.get("s1.b1")).toBe(remark);
    expect(evidence.text).toContain(`[s1.b1] ${remark}`);
  });

  it("bounds oversized multi-stage runs below the host user-text limit while keeping evidence ids in sync", () => {
    const longRemark = (stageIndex: number, remarkIndex: number): string =>
      `Stage ${stageIndex} remark ${remarkIndex}: the worker omitted focused verification details ` +
      "detail ".repeat(58).trim();
    const stages = Array.from({ length: 22 }, (_, stageIndex) =>
      makeStage({
        stageThreadId: `hst-${stageIndex + 1}`,
        stageKey: `wave_exec:N${stageIndex + 1}`,
        verdict: "fail",
        blockers: Array.from({ length: 20 }, (__, remarkIndex) => longRemark(stageIndex + 1, remarkIndex + 1)),
      }),
    );

    const evidence = buildEvidence({
      pipeline: makePipeline({ status: "failed", error: null }),
      stageThreads: stages,
    });

    expect(evidence.needsReview).toBe(true);
    expect(evidence.realRemarks).toBe(440);
    expect(evidence.text.length).toBeLessThanOrEqual(NIGHT_REVIEW_EVIDENCE_MAX_CHARS);
    expect(evidence.text).toContain("[s1] wave_exec:N1");
    expect(evidence.text).toContain("[s22] wave_exec:N22");
    expect(evidence.text).toContain("more remarks omitted");
    expect(evidence.ids.has("s1.b1")).toBe(true);
    expect(evidence.ids.has("s22.b1")).toBe(true);
    expect(evidence.ids.has("s22.b20")).toBe(false);
  });

  it("hashes remarks omitted outside the text budget and states the true omitted count", () => {
    const makeEvidence = (tail: string) => {
      const remarks = Array.from({ length: 21 }, (_, index) => {
        const body =
          `Remark ${index + 1}: the worker skipped verification for the invented checkout flow ` +
          "and left the evidence incomplete.";
        return index === 20 ? `${body} ${"padding ".repeat(70)}${tail}` : body;
      });
      return buildEvidence(
        {
          pipeline: makePipeline({ status: "failed", error: null }),
          stageThreads: [makeStage({ verdict: "fail", blockers: remarks })],
        },
        { maxChars: 420 },
      );
    };

    const base = makeEvidence("unchanged tail detail");
    const changed = makeEvidence("changed tail detail");
    const omittedMatch = /(\d+) more remarks omitted/.exec(base.text);
    const visibleRemarkIds = new Set(
      [...base.text.matchAll(/\[s1\.b\d+\]/g)].map((match) => match[0]),
    );

    expect(base.realRemarks).toBe(21);
    expect(omittedMatch).not.toBeNull();
    expect(Number(omittedMatch?.[1])).toBe(21 - visibleRemarkIds.size);
    expect(base.text).not.toContain("[s1.b21]");
    expect(changed.text).not.toContain("[s1.b21]");
    expect(base.hash).not.toBe(changed.hash);
  });

  it("hashes a stage error even when the whole stage is outside the text budget", () => {
    const makeEvidence = (tail: string) =>
      buildEvidence(
        {
          pipeline: makePipeline({ status: "failed", error: null }),
          stageThreads: [
            makeStage({
              verdict: "fail",
              error: `The invented worker exited before verification because the host runner ${tail}.`,
            }),
          ],
        },
        { maxChars: 256 },
      );

    const base = makeEvidence("stopped before the first probe");
    const changed = makeEvidence("stopped after the final probe");

    expect(base.text).not.toContain("[s1.error]");
    expect(changed.text).not.toContain("[s1.error]");
    expect(base.hash).not.toBe(changed.hash);
  });

  it("keeps the legacy text hash when twenty or fewer remarks all fit", () => {
    const evidence = buildEvidence({
      pipeline: makePipeline({ status: "failed", error: null }),
      stageThreads: [
        makeStage({
          verdict: "fail",
          blockers: Array.from(
            { length: 20 },
            (_, index) => `Remark ${index + 1}: the worker skipped focused verification before completion.`,
          ),
        }),
      ],
    });

    expect(evidence.realRemarks).toBe(20);
    expect(evidence.text).toContain("[s1.b20]");
    expect(evidence.hash).toBe(sha256(evidence.text).slice(0, 16));
    expect(evidence.hash).toBe("109d2781a4c6f158");
  });

  it("hashes the full redacted remark even when only its clipped prefix fits one evidence line", () => {
    const makeEvidence = (tail: string) => buildEvidence({
      pipeline: makePipeline({ status: "failed", error: null }),
      stageThreads: [
        makeStage({
          verdict: "fail",
          blockers: [
            "Remark: the worker skipped focused verification before completion " +
              "detail ".repeat(70) + tail,
          ],
        }),
      ],
    });

    const base = makeEvidence("unchanged tail beyond the clipped prefix");
    const changed = makeEvidence("changed tail beyond the clipped prefix");

    expect(base.realRemarks).toBe(1);
    expect(base.text).toBe(changed.text);
    expect(base.hash).not.toBe(changed.hash);
  });

  it("hashes full redacted stage and run errors beyond their clipped evidence prefixes", () => {
    const makeEvidence = (stageTail: string, runTail: string) => buildEvidence({
      pipeline: makePipeline({
        status: "failed",
        error: "The invented run failed before verification " + "run detail ".repeat(55) + runTail,
      }),
      stageThreads: [
        makeStage({
          verdict: "fail",
          error: "The invented stage failed before verification " + "stage detail ".repeat(35) + stageTail,
        }),
      ],
    });

    const base = makeEvidence("unchanged stage tail", "unchanged run tail");
    const changedStage = makeEvidence("changed stage tail", "unchanged run tail");
    const changedRun = makeEvidence("unchanged stage tail", "changed run tail");

    expect(base.text).toBe(changedStage.text);
    expect(base.text).toBe(changedRun.text);
    expect(base.hash).not.toBe(changedStage.hash);
    expect(base.hash).not.toBe(changedRun.hash);
  });

  it("builds labelled evidence and treats a stage error alone as needing review", () => {
    const evidence = buildEvidence({
      pipeline: makePipeline(),
      stageThreads: [
        makeStage({
          verdict: "fail",
          error: "worker exited before writing the final receipt",
        }),
      ],
    });

    expect(evidence.needsReview).toBe(true);
    expect(evidence.realRemarks).toBe(0);
    expect(evidence.ids.has("s1")).toBe(true);
    expect(evidence.ids.has("s1.error")).toBe(true);
    expect(evidence.text).toContain("[s1.error] worker exited before writing the final receipt");
    expect(evidence.hash).toMatch(/^[0-9a-f]{16}$/);
  });

  it("replaces batches of structured stage JSON with one log-reader note", () => {
    const evidence = buildEvidence({
      pipeline: makePipeline(),
      stageThreads: [
        makeStage({
          blockers: [
            '{"nodeId":"N1","ownsPaths":["src/a"]}',
            '"HANDOFF_WAVE_TASKS"',
            '[{"nodeId":"N2"}]',
          ],
        }),
      ],
    });

    expect(evidence.text).toContain("[s1.junk] note from the log reader: 3 of 3 entries");
    expect(evidence.text).toContain("orchestrator stored it in the wrong field");
    expect(evidence.ids.get("s1.junk")).toBe("malformed");
  });

  it("redacts secrets per evidence line without cutting the whole evidence text to 420 characters", () => {
    const longGoal = "x".repeat(520);
    const secretSuffix = "abcdefghijklmnop";
    const withFirstSecret = buildEvidence({
      pipeline: makePipeline({
        goal: longGoal + " api_key=supersecretvalue",
        error: "worker saw sk-" + secretSuffix + " in a log",
      }),
      stageThreads: [makeStage({ summary: "summary " + "y".repeat(260) })],
    });
    const withSecondSecret = buildEvidence({
      pipeline: makePipeline({
        goal: longGoal + " api_key=anothersecretvalue",
        error: "worker saw sk-" + secretSuffix + " in a log",
      }),
      stageThreads: [makeStage({ summary: "summary " + "y".repeat(260) })],
    });

    expect(withFirstSecret.text.length).toBeGreaterThan(420);
    expect(withFirstSecret.text).not.toContain("supersecretvalue");
    expect(withFirstSecret.text).not.toContain("sk-" + secretSuffix);
    expect(withFirstSecret.text).toContain("[REDACTED]");
    expect(withFirstSecret.hash).toBe(withSecondSecret.hash);
  });

  it("does not need model review for an unchanged passing run with no remarks or errors", () => {
    const evidence = buildEvidence({
      pipeline: makePipeline({ status: "completed", error: null }),
      stageThreads: [makeStage()],
    });
    expect(evidence.needsReview).toBe(false);
  });
});

describe("night-reviewer lesson validation and similarity", () => {
  it("requires the complete structured extract shape so malformed model output is not trusted", () => {
    const lesson = {
      mistake: "stored machine output as a reviewer remark",
      ...makeLesson(),
      sameAs: null,
    };
    expect(nightReviewerExtractResponseSchema.parse({ lessons: [lesson], skipped: [] }).lessons).toHaveLength(1);
    const { mistake: _omittedMistake, ...withoutMistake } = lesson;
    expect(() => nightReviewerExtractResponseSchema.parse({ lessons: [withoutMistake], skipped: [] })).toThrow();
  });

  it("accepts a valid lesson with existing evidence ids", () => {
    expect(validateLesson(makeLesson(), ["s1.b1"])).toEqual([]);
  });

  it("rejects invented evidence ids", () => {
    expect(validateLesson(makeLesson({ evidence: ["s9.b4"] }), ["s1.b1"])).toContain("unknown evidence s9.b4");
  });

  it("enforces contract length limits on when, cause, and ownerRu as well as title and rule", () => {
    expect(validateLesson(makeLesson({ ownerRu: "Урок: " + "я".repeat(813) }), ["s1.b1"])).toContain("ownerRu too long");
    expect(validateLesson(makeLesson({ cause: "The worker skipped verification " + "a".repeat(1169) }), ["s1.b1"])).toContain(
      "cause too long",
    );
    expect(validateLesson(makeLesson({ when: "when reviewing runs " + "w".repeat(581) }), ["s1.b1"])).toContain("when too long");
  });

  it("requires English reusable fields and a Russian owner summary", () => {
    const errors = validateLesson(
      makeLesson({
        cause: "Проверка была пропущена без причины",
        ownerRu: "The worker skipped verification.",
      }),
      ["s1.b1"],
    );
    expect(errors).toContain("not in English");
    expect(errors).toContain("ownerRu not in Russian");
  });

  it("accepts an English field that quotes a short Russian phrase but rejects a mostly Cyrillic field", () => {
    const quoted = makeLesson({
      cause: 'The caller said "не вошли в поле" while explaining why the checkout form rejected the input.',
    });
    const mostlyCyrillic = makeLesson({
      cause: "Проверка была пропущена, потому что исполнитель не открыл журнал перед завершением работы.",
    });

    expect(validateLesson(quoted, ["s1.b1"])).not.toContain("not in English");
    expect(validateLesson(mostlyCyrillic, ["s1.b1"])).toContain("not in English");
  });

  it("allows large decimal amounts while still rejecting hexadecimal hashes", () => {
    const decimalRule = "Cap transferred amounts at 80000000000001 minor units unless the payment policy explicitly allows more.";
    expect(validateLesson(makeLesson({ rule: decimalRule }), ["s1.b1"])).not.toContain(
      "run-specific detail in reusable lesson",
    );
    for (const hash of ["deadbeef", "a1b2c3d4"]) {
      expect(
        validateLesson(makeLesson({ rule: `Remember commit ${hash} when applying this verification rule.` }), ["s1.b1"]),
      ).toContain("run-specific detail in reusable lesson");
    }
  });

  it("rejects paths, line numbers, hashes, and evidence-id references in reusable rules", () => {
    for (const rule of [
      "Open src/modules/foo.ts and verify the guard before saving the result.",
      "Check src/a.ts:42 before saving the final result.",
      "Remember commit abc1234 when applying this verification rule.",
      "Inspect C:\\work\\src\\main.ts before merging the final result.",
      "Inspect the implementation at line 42 before merging the final result.",
      "Inspect /etc/hosts before changing the local network rule.",
      "Check server.ts:7 before saving the final result.",
      "Remember commit deadbeef when applying this verification rule.",
      `Remember hash ${"a".repeat(64)} when applying this verification rule.`,
      "Use s1.b1 as the reusable evidence reference in later runs.",
      "Keep src/modules/night-reviewer free of runtime wiring before review.",
      "Open src\\modules\\handler.ts and verify the guard before saving.",
      "Check the guard in server.ts#L42 before saving the final result.",
      "Check the guard at #L42 before saving the final result.",
      "Keep tests/fixtures small before merging the final result.",
      "Keep night-reviewer/models pure before merging the final result.",
      "Run ./scripts/check before merging the final result.",
    ]) {
      expect(validateLesson(makeLesson({ rule }), ["s1.b1"])).toContain("run-specific detail in reusable lesson");
    }
    for (const rule of [
      "Route agent/orchestrator lessons separately and record a pass/fail verdict for each.",
      "Treat CI/CD output as evidence and confirm the build and/or tests ran before success.",
      "Use https://example.invalid/docs only as general background before verifying the result.",
    ]) {
      expect(validateLesson(makeLesson({ rule }), ["s1.b1"])).not.toContain("run-specific detail in reusable lesson");
    }
    expect(validateLesson(makeLesson({ scope: "project", rule: "Open src/modules/foo.ts before saving." }), ["s1.b1"])).not.toContain(
      "run-specific detail in reusable lesson",
    );
  });

  it("ranks nearest lessons by overlapping lesson meaning", () => {
    const exact = {
      lessonId: "L1",
      title: "Save the marker only after the order is stored",
      cause: "A duplicate marker was written before the order commit finished.",
      rule: "Write the idempotency marker only after the order transaction succeeds.",
    };
    const unrelated = {
      lessonId: "L2",
      title: "Check viewport clipping before release",
      cause: "A mobile panel overflowed narrow screens.",
      rule: "Verify narrow and wide viewports before marking visual work complete.",
    };
    const proposal = {
      title: "Confirm the order transaction before writing duplicate markers",
      cause: "The marker appeared even though the order save failed.",
      rule: "Only write the duplicate marker after the order transaction succeeds.",
    };

    expect(overlap(proposal.title + proposal.rule, exact.title + exact.rule)).toBeGreaterThan(0.4);
    expect(nearest(proposal, [unrelated, exact], 2)[0]).toEqual({ id: "L1", s: expect.any(Number) });
  });

  it("accepts only judge quotes that really occur in the existing lesson", () => {
    const existing = {
      title: "Save markers after transactions",
      cause: "A marker was saved too early.",
      rule: "Write the marker only after the transaction succeeds.",
    };
    expect(isJudgeQuoteGrounded("after the transaction succeeds", existing)).toBe(true);
    expect(isJudgeQuoteGrounded("run every test twice", existing)).toBe(false);
  });
});

describe("night-reviewer prompts and prompt formatters", () => {
  it("keeps the tuned prompts character-for-character stable", () => {
    expect(maxPerRun).toBe(5);
    expect(pool).toBe(20);
    expect(sha256(extract)).toBe("d1a8e5d851e5b976b69cd241d0374876d3c986b6d7f8e0636f8c2571825f7113");
    expect(sha256(check)).toBe("49d98884e872c519c8e83c40c566923706fb9afc22e022ac5dee51d213537898");
    expect(sha256(judge)).toBe("46eedfcc917166e604b1d20f32e52b9081c21c19f48e12b8cfc442fe86d8f5db");
    expect(sha256(confirm)).toBe("40da1c6d1cb65064c139e36c8933b6ff93ea284ffe0735fffc47a5e90a58b735");
  });

  it("formats extract, judge, and confirm inputs with explicit untrusted-record boundaries", () => {
    const existing = {
      lessonId: "L1",
      title: "Save markers after transactions",
      when: "when recording idempotency state",
      cause: "A marker was saved too early.",
      rule: "Write the marker only after the transaction succeeds.",
    };
    const proposal = {
      title: "Confirm transaction success first",
      when: "when recording idempotency state",
      cause: "The duplicate marker appeared after a failed save.",
      rule: "Write the marker only after the transaction succeeds.",
    };

    expect(formatExtractPromptInput("RUN r1\n[s1] stage", [])).toBe(
      "<known_lessons>\n(empty)\n</known_lessons>\n\n<run_record>\nRUN r1\n[s1] stage\n</run_record>",
    );
    expect(formatJudgePromptInput(proposal, [existing])).toBe(
      "NEW\nConfirm transaction success first\nCause: The duplicate marker appeared after a failed save.\n" +
        "Rule: Write the marker only after the transaction succeeds.\n\n" +
        "EXISTING\nL1: Save markers after transactions\n  Cause: A marker was saved too early.\n" +
        "  Rule: Write the marker only after the transaction succeeds.",
    );
    expect(formatConfirmPromptInput(existing, proposal)).toContain("A: Save markers after transactions");
    expect(formatConfirmPromptInput(existing, proposal)).toContain("B: Confirm transaction success first");
  });

  it("keeps the newest known lessons that fit the extract input budget", () => {
    const lessons = ["oldest", "middle", "newest"].map((label, index) => ({
      lessonId: `L${index + 1}`,
      title: `${label} lesson title`,
      cause: `${label} cause`,
      rule: `${label} reusable rule`,
    }));
    const evidence = "RUN r1\n[s1] stage";
    const full = formatExtractPromptInput(evidence, lessons);
    const budget = full.length - 1;

    const bounded = formatExtractPromptInput(evidence, lessons, budget);

    expect(bounded.length).toBeLessThanOrEqual(budget);
    expect(bounded).toContain("L3 | newest lesson title");
    expect(bounded).not.toContain("L1 | oldest lesson title");
    expect(formatExtractPromptInput(evidence, lessons)).toBe(full);
  });

  it("caps oversized evidence text in extract and check prompt inputs to the requested budget", () => {
    const oversizedEvidence = Array.from({ length: 400 }, (_, index) =>
      `[s${index + 1}.b1] ` + "x".repeat(550),
    ).join("\n");
    const budget = 200000;

    const extractPrompt = formatExtractPromptInput(oversizedEvidence, [], budget);
    const checkPrompt = formatCheckPromptInput(
      oversizedEvidence,
      [{
        id: "P1",
        title: "Verify focused tests before completion",
        cause: "The worker skipped the focused test suite.",
        rule: "Run and inspect the focused test suite before reporting completion.",
        evidence: ["s1.b1"],
        ownerRu: "Исполнитель не запустил проверку. Урок: сначала смотреть результат проверки.",
        prevention: null,
      }],
      budget,
    );

    expect(extractPrompt.length).toBeLessThanOrEqual(budget);
    expect(extractPrompt).toContain("run record truncated");
    expect(checkPrompt.length).toBeLessThanOrEqual(budget);
    expect(checkPrompt).toContain("run record truncated");
  });
});
