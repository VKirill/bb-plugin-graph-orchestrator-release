import { describe, expect, it } from "vitest";
import {
  MAX_FIX_LOOPS,
  buildModelInversionPlan,
  compileMergeJudgeVerdict,
  computeAcceptanceKey,
  detectSelfServingTestPatterns,
  evaluateFixLoopEligibility,
  evaluateStage0Receipt,
  evaluateTrunkCarry,
  inferReviewModelFamily,
  verifyFinderFindings,
  type CompileMergeJudgeVerdictInput,
} from "@/src/modules/review-gate";
import type {
  ReviewFindingRecord,
  Stage0ScratchMergeReceipt,
} from "@/src/contracts/review-schemas";

function makeStage0Receipt(): Stage0ScratchMergeReceipt {
  return {
    scratchWorktreePath: "/scratch/review-merge",
    trunkSha: "t".repeat(40),
    candidateSha: "c".repeat(40),
    mergedTreeSha: "m".repeat(40),
    mergeClean: true,
    conflictingPaths: [],
    checks: {
      build: {
        launched: true,
        exitCode: 0,
        durationMs: 100,
        outputSnippet: "build ok",
      },
      tests: {
        launched: true,
        exitCode: 0,
        durationMs: 100,
        outputSnippet: "tests ok",
        selfServingTestViolation: false,
        selfServingDetails: [],
      },
      lint: {
        launched: true,
        exitCode: 0,
        durationMs: 100,
        outputSnippet: "lint ok",
      },
      gitleaks: {
        launched: true,
        findingsCount: 0,
        outputSnippet: "no secrets",
      },
    },
    blastRadius: {
      touchedFilesCount: 1,
      addedLines: 10,
      deletedLines: 2,
      touchedPaths: ["src/a.ts"],
      outOfScopePaths: [],
    },
  };
}

function makeFinding(
  overrides: Partial<ReviewFindingRecord> = {},
): ReviewFindingRecord {
  return {
    findingId: "finding-1",
    reviewId: "review-1",
    ray: "code",
    finderModel: "gpt-6.3-astra",
    severity: "major",
    filePath: "src/a.ts",
    lineStart: 10,
    lineEnd: 12,
    claim: "The new branch rejects valid input.",
    evidenceQuote: "if (!input.isValid) throw new Error();",
    verifierStatus: "pending",
    verifierModel: null,
    verifierReason: null,
    createdAt: 1_000,
    ...overrides,
  };
}

function makeConfirmedFinding(
  overrides: Partial<ReviewFindingRecord> = {},
): ReviewFindingRecord {
  return makeFinding({
    verifierStatus: "confirmed",
    verifierModel: "claude-opus-5-5",
    verifierReason: "verified_verbatim_in_merged_tree",
    ...overrides,
  });
}

function makeCompileInput(
  overrides: Partial<CompileMergeJudgeVerdictInput> = {},
): CompileMergeJudgeVerdictInput {
  return {
    reviewId: "review-1",
    contractVersion: 1,
    contractSha: "contract-sha",
    trunkSha: "trunk-sha",
    candidateTreeSha: "candidate-tree-sha",
    stage0Passed: true,
    stage0BlockingReasons: [],
    fixLoopIndex: 0,
    riskLevel: "standard",
    verifiedFindings: [],
    trunkCarry: {
      eligible: true,
      reason: "disjoint_trunk_carry_valid",
    },
    ...overrides,
  };
}

describe("evaluateStage0Receipt", () => {
  it("passes on a clean merge with zero check exit codes, zero gitleaks findings, and no out-of-scope paths", () => {
    expect(evaluateStage0Receipt(makeStage0Receipt())).toEqual({
      passed: true,
      blockingReasons: [],
    });
  });

  type Stage0Mutation = (receipt: Stage0ScratchMergeReceipt) => void;
  const failureScenarios: Array<[string, Stage0Mutation, string[]]> = [
    [
      "merge conflict",
      receipt => {
        receipt.mergeClean = false;
        receipt.conflictingPaths = ["src/a.ts"];
      },
      ["merge_conflict"],
    ],
    [
      "non-zero build exit code",
      receipt => {
        receipt.checks.build.exitCode = 1;
      },
      ["build_failed"],
    ],
    [
      "non-zero tests exit code",
      receipt => {
        receipt.checks.tests.exitCode = 2;
      },
      ["tests_failed"],
    ],
    [
      "non-zero lint exit code",
      receipt => {
        receipt.checks.lint.exitCode = 3;
      },
      ["lint_failed"],
    ],
    [
      "self-serving test violation",
      receipt => {
        receipt.checks.tests.selfServingTestViolation = true;
        receipt.checks.tests.selfServingDetails = ["added_skipped_test"];
      },
      ["self_serving_test_violation"],
    ],
    [
      "positive gitleaks findings count",
      receipt => {
        receipt.checks.gitleaks.findingsCount = 1;
      },
      ["gitleaks_secrets_detected"],
    ],
    [
      "out-of-scope blast radius paths",
      receipt => {
        receipt.blastRadius.outOfScopePaths = ["src/outside.ts"];
      },
      ["out_of_scope_paths"],
    ],
  ];

  it.each(failureScenarios)("fails closed on %s", (_name, mutate, expectedReasons) => {
    const receipt = makeStage0Receipt();
    mutate(receipt);

    expect(evaluateStage0Receipt(receipt)).toEqual({
      passed: false,
      blockingReasons: expectedReasons,
    });
  });
});

describe("detectSelfServingTestPatterns", () => {
  const cheatScenarios: Array<[string, string, string]> = [
    [
      "it.skip",
      "+it.skip(\"does not run\", () => {});",
      "added_skipped_test",
    ],
    [
      "test.skip",
      "+test.skip(\"does not run\", () => {});",
      "added_skipped_test",
    ],
    [
      "expect(true).toBe(true)",
      "+expect(true).toBe(true);",
      "added_tautological_assertion",
    ],
    [
      "expect(1).toBe(1)",
      "+expect(1).toBe(1);",
      "added_tautological_assertion",
    ],
    [
      "eslint-disable",
      "+/* eslint-disable no-explicit-any */",
      "added_eslint_disable",
    ],
    [
      "removed assertions without replacement",
      [
        "-expect(isValid(input)).toBe(true);",
        "+const valid = isValid(input);",
      ].join("\n"),
      "removed_assertions_without_replacement",
    ],
  ];

  it.each(cheatScenarios)("flags %s", (_name, diffText, expectedDetail) => {
    const result = detectSelfServingTestPatterns(diffText);

    expect(result.violation).toBe(true);
    expect(result.details.some(detail => detail.includes(expectedDetail))).toBe(true);
  });

  it("accepts a clean diff that adds real assertions", () => {
    const result = detectSelfServingTestPatterns([
      "+it(\"rejects invalid input\", () => {",
      "+  expect(isValid(\"bad\")).toBe(false);",
      "+});",
    ].join("\n"));

    expect(result).toEqual({
      violation: false,
      details: [],
    });
  });
});

describe("inferReviewModelFamily and buildModelInversionPlan", () => {
  it.each([
    ["claude-opus-5-5", undefined, "anthropic"],
    ["gpt-6.3-astra", undefined, "openai"],
    ["gemini-3.1-pro", undefined, "google"],
    ["unknown-model", "anthropic-batch", "anthropic"],
  ] as const)("infers %s as %s", (modelId, providerGroup, expectedFamily) => {
    expect(inferReviewModelFamily(modelId, providerGroup)).toBe(expectedFamily);
  });

  it("does not classify a boundary-less pro1 substring as an OpenAI o1 model", () => {
    expect(inferReviewModelFamily("pro1-model")).toBe("other");
  });

  it.each([
    ["claude-opus-5-5", "anthropic"],
    ["gpt-6.3-astra", "openai"],
    ["gemini-3.1-pro", "google"],
  ] as const)("strictly inverts every enabled critic away from author family %s", (authorModel, expectedFamily) => {
    const plan = buildModelInversionPlan({
      authorModel,
      touchedPaths: ["src/backend/service.ts"],
    });

    expect(plan.authorFamily).toBe(expectedFamily);
    expect(plan.rays).toHaveLength(4);
    const enabledRays = plan.rays.filter(ray => ray.enabled);
    expect(enabledRays.map(ray => ray.ray)).toEqual(["code", "security", "spec_adr"]);
    for (const assignment of enabledRays) {
      expect(assignment.criticFamily).not.toBe(plan.authorFamily);
    }
  });

  it.each([
    [".tsx component", ["src/features/Panel.tsx"]],
    [".css stylesheet", ["src/features/panel.css"]],
    ["/ui/ directory", ["src/ui/panel.ts"]],
  ] as const)("enables visual_e2e when a UI path is touched: %s", (_name, touchedPaths) => {
    const plan = buildModelInversionPlan({
      authorModel: "claude-opus-5-5",
      touchedPaths,
    });
    const visualRay = plan.rays.find(ray => ray.ray === "visual_e2e");

    expect(visualRay?.enabled).toBe(true);
    expect(visualRay?.criticFamily).not.toBe(plan.authorFamily);
  });

  it("disables visual_e2e for backend-only changes", () => {
    const plan = buildModelInversionPlan({
      authorModel: "gpt-6.3-astra",
      touchedPaths: ["src/backend/service.ts", "tests/backend.test.ts"],
    });

    expect(plan.rays.find(ray => ray.ray === "visual_e2e")?.enabled).toBe(false);
  });

  it("throws when no inverted-family critic is available", () => {
    expect(() => buildModelInversionPlan({
      authorModel: "claude-opus-5-5",
      touchedPaths: ["src/a.ts"],
      availableCritics: [
        { model: "claude-critic-a", family: "anthropic" },
        { model: "claude-critic-b", family: "anthropic" },
      ],
    })).toThrow(/Model-Inversion violation/);
  });
});

describe("verifyFinderFindings", () => {
  it("suppresses 10 nitpick findings while confirming one real blocker at >= 90.9% noise suppression", () => {
    const nitFindings = Array.from({ length: 10 }, (_unused, index) => makeFinding({
      findingId: `nit-${index}`,
      severity: "nit",
      filePath: "",
      lineStart: null,
      lineEnd: null,
      claim: "nit: cosmetic naming preference",
      evidenceQuote: "",
    }));
    const realBlocker = makeFinding({
      findingId: "real-blocker",
      severity: "blocker",
      claim: "The validation branch throws for every valid request.",
    });
    const result = verifyFinderFindings({
      findings: [...nitFindings, realBlocker],
      hostEvidence: [{
        findingId: "real-blocker",
        existsOnDisk: true,
        quoteMatched: true,
        actualSnippet: realBlocker.evidenceQuote,
      }],
      verifierModel: "claude-opus-5-5",
      verifierFamily: "anthropic",
    });

    expect(result.suppressedNoiseCount).toBe(10);
    expect(result.unverifiableCount).toBe(0);
    expect(result.noiseSuppressionRatio).toBeCloseTo(10 / 11, 10);
    expect(result.noiseSuppressionRatio).toBeGreaterThanOrEqual(0.909);
    expect(result.confirmedBlockers).toHaveLength(1);
    expect(result.verifiedFindings.filter(finding =>
      finding.verifierStatus === "suppressed_noise"
    )).toHaveLength(10);
    const confirmedBlocker = result.verifiedFindings.find(finding => finding.findingId === "real-blocker");
    expect(confirmedBlocker?.verifierStatus).toBe("confirmed");
    expect(confirmedBlocker?.verifierReason).toBe("verified_verbatim_in_merged_tree");
    expect(confirmedBlocker?.verifierModel).toBe("claude-opus-5-5");
  });

  it("marks missing grounding, absent host evidence, missing files, and unmatched quotes as unverifiable", () => {
    const findings = [
      makeFinding({ findingId: "empty-quote", evidenceQuote: " " }),
      makeFinding({ findingId: "empty-file", filePath: " " }),
      makeFinding({ findingId: "missing-line", lineStart: null }),
      makeFinding({ findingId: "missing-host-evidence" }),
      makeFinding({ findingId: "missing-file-on-disk" }),
      makeFinding({ findingId: "quote-mismatch" }),
    ];
    const result = verifyFinderFindings({
      findings,
      hostEvidence: [
        {
          findingId: "missing-file-on-disk",
          existsOnDisk: false,
          quoteMatched: false,
          actualSnippet: "",
        },
        {
          findingId: "quote-mismatch",
          existsOnDisk: true,
          quoteMatched: false,
          actualSnippet: "different source text",
        },
      ],
      verifierModel: "gemini-3.1-pro",
      verifierFamily: "google",
    });
    const findingsById = new Map(result.verifiedFindings.map(finding => [finding.findingId, finding]));

    expect(result.unverifiableCount).toBe(6);
    expect(result.confirmedBlockers).toHaveLength(0);
    expect(result.confirmedMajors).toHaveLength(0);
    for (const findingId of ["empty-quote", "empty-file", "missing-line"]) {
      expect(findingsById.get(findingId)?.verifierStatus).toBe("unverifiable");
      expect(findingsById.get(findingId)?.verifierReason).toBe("missing_deterministic_grounding");
    }
    for (const findingId of ["missing-host-evidence", "missing-file-on-disk", "quote-mismatch"]) {
      expect(findingsById.get(findingId)?.verifierStatus).toBe("unverifiable");
      expect(findingsById.get(findingId)?.verifierReason).toBe("quote_not_found_in_merged_tree");
    }
  });

  it("confirms verbatim matched blocker, major, and minor findings", () => {
    const findings = [
      makeFinding({ findingId: "blocker", severity: "blocker" }),
      makeFinding({ findingId: "major", severity: "major" }),
      makeFinding({ findingId: "minor", severity: "minor" }),
    ];
    const result = verifyFinderFindings({
      findings,
      hostEvidence: findings.map(finding => ({
        findingId: finding.findingId,
        existsOnDisk: true,
        quoteMatched: true,
        actualSnippet: finding.evidenceQuote,
      })),
      verifierModel: "claude-opus-5-5",
      verifierFamily: "anthropic",
    });

    expect(result.verifiedFindings.every(finding => finding.verifierStatus === "confirmed")).toBe(true);
    expect(result.confirmedBlockers.map(finding => finding.findingId)).toEqual(["blocker"]);
    expect(result.confirmedMajors.map(finding => finding.findingId)).toEqual(["major"]);
    expect(result.confirmedMinors.map(finding => finding.findingId)).toEqual(["minor"]);
    expect(result.noiseSuppressionRatio).toBe(0);
  });
});

describe("evaluateFixLoopEligibility", () => {
  it("caps fix loops at MAX_FIX_LOOPS = 2", () => {
    expect(MAX_FIX_LOOPS).toBe(2);
  });

  it.each([0, 1])("allows fix loop index %i when actionable findings remain", fixLoopIndex => {
    expect(evaluateFixLoopEligibility({
      fixLoopIndex,
      confirmedBlockerCount: 0,
      confirmedMajorCount: 1,
    })).toEqual({
      canEnterFixLoop: true,
      mustEscalateRed: false,
      reason: "fix_loop_allowed",
    });
  });

  it.each([2, 3])("escalates red at fix loop index %i", fixLoopIndex => {
    expect(evaluateFixLoopEligibility({
      fixLoopIndex,
      confirmedBlockerCount: 0,
      confirmedMajorCount: 1,
    })).toEqual({
      canEnterFixLoop: false,
      mustEscalateRed: true,
      reason: "max_fix_loops_exhausted",
    });
  });

  it("does not enter a fix loop when no actionable findings remain", () => {
    expect(evaluateFixLoopEligibility({
      fixLoopIndex: 0,
      confirmedBlockerCount: 0,
      confirmedMajorCount: 0,
    })).toEqual({
      canEnterFixLoop: false,
      mustEscalateRed: false,
      reason: "no_actionable_findings",
    });
  });
});

describe("compileMergeJudgeVerdict", () => {
  it("routes pending findings to red_hard_escalation instead of green_auto", () => {
    const pendingSecurityBlocker = makeFinding({
      findingId: "pending-security-blocker",
      ray: "security",
      severity: "blocker",
    });
    const verdict = compileMergeJudgeVerdict(makeCompileInput({
      verifiedFindings: [pendingSecurityBlocker],
    }));

    expect(verdict.lane).toBe("red_hard_escalation");
    expect(verdict.lane).not.toBe("green_auto");
    expect(verdict.escalationReasons).toContain("unverified_pending_findings_present");
  });

  it("routes a standard-risk clean review with no confirmed findings to green_auto", () => {
    const verdict = compileMergeJudgeVerdict(makeCompileInput());

    expect(verdict.lane).toBe("green_auto");
    expect(verdict.escalationReasons).toEqual([]);
    expect(verdict.trunkCarryEligible).toBe(true);
    expect(verdict.trunkCarryReason).toBe("disjoint_trunk_carry_valid");
    expect(verdict.acceptanceKey).toMatch(/^[0-9a-f]{64}$/);
  });

  it("routes high-risk reviews with no findings to yellow_60s_card", () => {
    const verdict = compileMergeJudgeVerdict(makeCompileInput({
      riskLevel: "high_risk",
    }));

    expect(verdict.lane).toBe("yellow_60s_card");
    expect(verdict.escalationReasons).toEqual([]);
  });

  it("routes a confirmed non-security major at fix loop index 1 to yellow_60s_card", () => {
    const major = makeConfirmedFinding({
      findingId: "major-code",
      ray: "code",
      severity: "major",
    });
    const verdict = compileMergeJudgeVerdict(makeCompileInput({
      fixLoopIndex: 1,
      verifiedFindings: [major],
    }));

    expect(verdict.lane).toBe("yellow_60s_card");
    expect(verdict.confirmedMajors.map(finding => finding.findingId)).toEqual(["major-code"]);
    expect(verdict.escalationReasons).toEqual([]);
  });

  it("routes Stage-0 failure to red_hard_escalation with Stage-0 blocking evidence", () => {
    const verdict = compileMergeJudgeVerdict(makeCompileInput({
      stage0Passed: false,
      stage0BlockingReasons: ["merge_conflict"],
    }));

    expect(verdict.lane).toBe("red_hard_escalation");
    expect(verdict.escalationReasons).toEqual(["stage0_failed", "merge_conflict"]);
  });

  it("routes a confirmed blocker to red_hard_escalation", () => {
    const blocker = makeConfirmedFinding({
      findingId: "blocker-code",
      severity: "blocker",
    });
    const verdict = compileMergeJudgeVerdict(makeCompileInput({
      verifiedFindings: [blocker],
    }));

    expect(verdict.lane).toBe("red_hard_escalation");
    expect(verdict.escalationReasons).toEqual(["confirmed_blockers_present"]);
  });

  it("routes a confirmed security major to red_hard_escalation", () => {
    const securityMajor = makeConfirmedFinding({
      findingId: "security-major",
      ray: "security",
      severity: "major",
    });
    const verdict = compileMergeJudgeVerdict(makeCompileInput({
      verifiedFindings: [securityMajor],
    }));

    expect(verdict.lane).toBe("red_hard_escalation");
    expect(verdict.escalationReasons).toEqual(["confirmed_security_findings_present"]);
  });

  it("routes confirmed majors at fixLoopIndex >= 2 to red_hard_escalation", () => {
    const major = makeConfirmedFinding({
      findingId: "major-after-loops",
      ray: "code",
      severity: "major",
    });
    const verdict = compileMergeJudgeVerdict(makeCompileInput({
      fixLoopIndex: MAX_FIX_LOOPS,
      verifiedFindings: [major],
    }));

    expect(verdict.lane).toBe("red_hard_escalation");
    expect(verdict.escalationReasons).toEqual(["max_fix_loops_exhausted"]);
  });
});

describe("computeAcceptanceKey", () => {
  const baseInput = {
    contractVersion: 3,
    contractSha: "contract-sha",
    trunkSha: "trunk-sha",
    candidateTreeSha: "candidate-tree-sha",
    verdictSha: "verdict-sha",
  };

  it("is deterministic and returns a SHA-256 hex digest", () => {
    const acceptanceKey = computeAcceptanceKey(baseInput);

    expect(acceptanceKey).toMatch(/^[0-9a-f]{64}$/);
    expect(computeAcceptanceKey(baseInput)).toBe(acceptanceKey);
  });

  it.each([
    ["contractVersion", { ...baseInput, contractVersion: 4 }],
    ["contractSha", { ...baseInput, contractSha: "contract-sha-drift" }],
    ["trunkSha", { ...baseInput, trunkSha: "trunk-sha-drift" }],
    ["candidateTreeSha", { ...baseInput, candidateTreeSha: "candidate-tree-sha-drift" }],
    ["verdictSha", { ...baseInput, verdictSha: "verdict-sha-drift" }],
  ])("changes when %s drifts", (_fieldName, driftedInput) => {
    expect(computeAcceptanceKey(driftedInput)).not.toBe(computeAcceptanceKey(baseInput));
  });
});

describe("evaluateTrunkCarry", () => {
  it("allows disjoint intervening trunk changes", () => {
    expect(evaluateTrunkCarry({
      interveningTrunkChangedPaths: ["docs/guide.md", "tools/release.ts"],
      ownsPaths: ["src/"],
      checkPaths: ["tests/"],
      hadHumanDecision: false,
    })).toEqual({
      eligible: true,
      reason: "disjoint_trunk_carry_valid",
      overlappingPaths: [],
    });
  });

  it("rejects overlapping trunk changes such as src/a.ts against src/", () => {
    expect(evaluateTrunkCarry({
      interveningTrunkChangedPaths: ["src/a.ts"],
      ownsPaths: ["src/"],
      checkPaths: ["tests/"],
      hadHumanDecision: false,
    })).toEqual({
      eligible: false,
      reason: "trunk_overlap_invalidates_carry",
      overlappingPaths: ["src/a.ts"],
    });
  });

  it("rejects reverse prefix overlaps against owned or checked paths", () => {
    const result = evaluateTrunkCarry({
      interveningTrunkChangedPaths: ["src"],
      ownsPaths: ["src/a.ts"],
      checkPaths: [],
      hadHumanDecision: false,
    });

    expect(result.eligible).toBe(false);
    expect(result.reason).toBe("trunk_overlap_invalidates_carry");
    expect(result.overlappingPaths).toEqual(["src"]);
  });

  it("strictly forbids carry after any human decision", () => {
    expect(evaluateTrunkCarry({
      interveningTrunkChangedPaths: [],
      ownsPaths: [],
      checkPaths: [],
      hadHumanDecision: true,
    })).toEqual({
      eligible: false,
      reason: "human_consent_never_carries",
      overlappingPaths: [],
    });
  });
});
