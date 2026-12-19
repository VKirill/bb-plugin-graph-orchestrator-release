import { describe, expect, it } from "vitest";
import {
  aggregateBlindRankings,
  anonymizeCouncilProposals,
  applySmartDagMutation,
  assertValidationContractMatches,
  canUnlockFeatureExecution,
  classifyTddFailFirstResult,
  computeCanonicalSpecSha256,
  computeForkDiff,
  computePromptHash,
  computeSmartDagContractSha,
  containsInlineSecretArgv,
  containsInlineSecretText,
  evaluatePlanCriticG4,
  findInlineSecretInUnknown,
  inferModelFamily,
  parseNodeArgv,
  redactBasicAuthCredentials,
  renderAdrMarkdown,
  renderSpecMarkdown,
  selectWeaverTopK,
  synthesizeChairmanContract,
  validateApprovedTddCommand,
  validateCouncilParticipants,
  validatePromiseChecksAgainstContract,
  validateSpecGateG2,
  validateStratifiedCouncilConfig,
  verifyDagPolicyDfa,
  verifyTddReceiptEvidence,
  type EvaluatePlanCriticG4Input,
  type SmartDagMutationResult,
} from "@/src/modules/spec-planner";
import {
  gitCommitShaSchema,
  isValidGitCommitSha,
  smartDagNodeDraftSchema,
  specGetRunArtifactsOutputSchema,
  specVerifyTddLockInputSchema,
  tddFailFirstHostInputSchema,
  tddFailFirstHostOutputSchema,
  writeSpecArtifactsHostOutputSchema,
} from "@/src/contracts/spec-schemas";
import { parseWikiMarkdownPage } from "@/src/modules/memory-hub";
import type {
  AdrRef,
  ChairmanScopeTiers,
  CouncilCritiqueInput,
  CouncilProposalInput,
  ScopeTier,
  SmartDagNodeDraft,
  StratifiedCouncilConfig,
  TddCommandSpec,
  TddFailFirstHostOutput,
  TddPromiseCheckResult,
  TddRegressionCheckResult,
  ValidationPromise,
} from "@/src/contracts/spec-schemas";

const SPEC_PROMISE_IDS = [
  "data-schema",
  "api-rpc",
  "behavior-flow",
  "ui-screen",
  "ops-hardening",
];
const VALID_COMMIT_SHA = "a".repeat(40);
const PINNED_COMMIT_SHA = "b".repeat(40);
const VALID_COMMIT_SHA_64 = "abcdef0123456789".repeat(4);

function makePromise(
  promiseId: string,
  overrides: Partial<ValidationPromise> = {},
): ValidationPromise {
  return {
    promiseId,
    earsOrGwt: "When the slice is complete, the promise check shall prove " + promiseId + ".",
    checkCommand: "npm",
    checkArgv: ["test", "--", promiseId],
    mustFailBeforeWork: true,
    riskTag: "standard",
    ...overrides,
  };
}

function makeAdr(adrId = "ADR-001", overrides: Partial<AdrRef> = {}): AdrRef {
  return {
    adrId,
    title: "Use a narrow executable slice",
    decision: "Prefer the smallest independently verifiable implementation path.",
    rejectedAlternatives: ["Implement the whole product surface in one wave."],
    ...overrides,
  };
}

function makeCouncilConfig(
  proposerCount = 5,
  providerGroups = ["anthropic", "openai"],
): StratifiedCouncilConfig {
  return {
    proposerCount,
    layers: [
      Array.from({ length: Math.max(0, proposerCount) }, (_, index) => {
        const providerGroup = providerGroups[index % providerGroups.length] as string;
        return {
          role: "proposer",
          model: providerGroup + "-proposer-" + String(index),
          providerGroup,
          temperature: 0.2,
          maxTokens: 4096,
          samples: 1,
        };
      }),
      [
        {
          role: "chairman",
          model: "chairman-model",
          providerGroup: "google",
          temperature: 0,
          maxTokens: 8192,
          samples: 1,
        },
      ],
    ],
    weaverTopK: 5,
    chairmanModel: "chairman-model",
    anonymizeStage2: true,
  };
}

function makeParticipantCouncilConfig(): StratifiedCouncilConfig {
  const config = makeCouncilConfig(5, ["anthropic", "openai"]);
  config.layers.splice(1, 0, [
    {
      role: "blind_critic",
      model: "critic-model",
      providerGroup: "google",
      temperature: 0,
      maxTokens: 4096,
      samples: 1,
    },
  ]);
  return config;
}

function makeProposal(
  modelId: string,
  providerGroup: string,
  index: number,
  overrides: Partial<CouncilProposalInput> = {},
): CouncilProposalInput {
  return {
    modelId,
    providerGroup,
    summary: "Neutral implementation summary " + String(index),
    proposedPromises: [makePromise("proposal-promise-" + String(index))],
    proposedNoGos: ["No hidden coupling " + String(index)],
    proposedAdrs: [makeAdr("ADR-P" + String(index))],
    estimatedLocDelta: 100 + index,
    ...overrides,
  };
}

function makeCritique(ranking: string[]): CouncilCritiqueInput {
  return {
    criticModelId: "critic-model",
    criticProviderGroup: "google",
    ranking,
    rationale: "Ranked by executable specificity and implementation restraint.",
  };
}

function makeSynthesis(overrides: Partial<ChairmanScopeTiers> = {}): ChairmanScopeTiers {
  const validationContract = SPEC_PROMISE_IDS.map(promiseId => makePromise(promiseId));
  return {
    s1Mvp: {
      promiseIds: SPEC_PROMISE_IDS.slice(0, 2),
      summary: "Minimum executable tracer scope.",
      appetiteTurns: 2,
    },
    s2V1: {
      promiseIds: SPEC_PROMISE_IDS.slice(0, 4),
      summary: "Primary user-facing scope.",
      appetiteTurns: 4,
    },
    s3FullDod: {
      promiseIds: [...SPEC_PROMISE_IDS],
      summary: "Full definition-of-done scope.",
      appetiteTurns: 5,
    },
    noGos: ["Do not change billing behavior."],
    validationContract,
    adrRefs: [makeAdr()],
    ...overrides,
  };
}

function validateSpecFixture(
  synthesis: ChairmanScopeTiers,
  scopeTier: ScopeTier = "S2_V1",
): ReturnType<typeof validateSpecGateG2> {
  return validateSpecGateG2({
    runId: "run-spec-test",
    scopeTier,
    synthesis,
  });
}

function makeNode(
  nodeId: string,
  overrides: Partial<SmartDagNodeDraft> = {},
): SmartDagNodeDraft {
  return {
    nodeId,
    title: "Node " + nodeId,
    dependsOn: [],
    ownsPaths: ["src/" + nodeId + ".ts"],
    tracer: false,
    riskTags: [],
    requiredGates: ["Review_gate"],
    ...overrides,
  };
}

function makeLinearDag(): SmartDagNodeDraft[] {
  return [
    makeNode("root", { tracer: true }),
    makeNode("middle", { dependsOn: ["root"] }),
    makeNode("leaf", { dependsOn: ["middle"] }),
  ];
}

function unwrapMutationOk(
  result: SmartDagMutationResult,
): Extract<SmartDagMutationResult, { ok: true }> {
  if (!result.ok) {
    throw new Error("Expected SMART DAG mutation to succeed, got: " + result.error);
  }
  return result;
}

function unwrapMutationError(result: SmartDagMutationResult): string {
  if (result.ok) {
    throw new Error("Expected SMART DAG mutation to fail.");
  }
  return result.error;
}

function makeGuardedHighRiskNode(
  overrides: Partial<SmartDagNodeDraft> = {},
): SmartDagNodeDraft {
  return makeNode("risky-root", {
    tracer: true,
    riskTags: ["high_risk"],
    requiredGates: [
      "G4_critic",
      "Stage0_checks",
      "Review_gate",
      "Merge_judge",
      "TDD_fail_first",
    ],
    ...overrides,
  });
}

function makeCriticInput(
  overrides: Partial<EvaluatePlanCriticG4Input> = {},
): EvaluatePlanCriticG4Input {
  return {
    chairmanModel: "claude-opus",
    chairmanProviderGroup: "anthropic",
    criticModel: "gpt-5",
    criticProviderGroup: "openai",
    synthesis: makeSynthesis(),
    dagNodeIds: ["node-data", "node-api"],
    nodePromiseMap: {
      "node-data": ["data-schema", "api-rpc"],
      "node-api": ["behavior-flow", "ui-screen", "ops-hardening"],
    },
    estimatedLocDelta: 500,
    ...overrides,
  };
}

function makePromiseCheck(
  overrides: Partial<TddPromiseCheckResult> = {},
): TddPromiseCheckResult {
  return {
    promiseId: "data-schema",
    command: "npm test -- data-schema",
    argv: ["npm", "test", "--", "data-schema"],
    launched: true,
    exitCode: 1,
    timedOut: false,
    durationMs: 25,
    outputSnippet: "expected promise failure",
    ...overrides,
  };
}

function makeRegressionCheck(
  overrides: Partial<TddRegressionCheckResult> = {},
): TddRegressionCheckResult {
  return {
    label: "typecheck",
    command: "npm run typecheck",
    argv: ["npm", "run", "typecheck"],
    launched: true,
    exitCode: 0,
    timedOut: false,
    durationMs: 100,
    outputSnippet: "clean",
    ...overrides,
  };
}

function makeTddCommandSpec(
  promise: ValidationPromise,
  overrides: Partial<TddCommandSpec> = {},
): TddCommandSpec {
  return {
    promiseId: promise.promiseId,
    label: promise.promiseId,
    argv: [promise.checkCommand, ...promise.checkArgv],
    timeoutMs: 15000,
    ...overrides,
  };
}

function makeTddReceipt(
  overrides: Partial<TddFailFirstHostOutput> = {},
): TddFailFirstHostOutput {
  return {
    status: "red_confirmed",
    baseCommitSha: VALID_COMMIT_SHA,
    promiseChecks: [makePromiseCheck({ exitCode: 1 })],
    regressionChecks: [makeRegressionCheck({ exitCode: 0 })],
    summary: "host-supplied red_confirmed summary",
    baseCommitVerified: true,
    workingTreeClean: true,
    postRunClean: true,
    ...overrides,
  };
}

describe("stratified product council configuration", () => {
  it("rejects fewer than five proposers", () => {
    const result = validateStratifiedCouncilConfig(makeCouncilConfig(4));

    expect(result.valid).toBe(false);
    expect(result.errors).toContain("proposer_count_out_of_range");
  });

  it("rejects more than twenty proposers", () => {
    const result = validateStratifiedCouncilConfig(makeCouncilConfig(21));

    expect(result.valid).toBe(false);
    expect(result.errors).toContain("proposer_count_out_of_range");
  });

  it("rejects a council whose proposers use one provider family", () => {
    const result = validateStratifiedCouncilConfig(
      makeCouncilConfig(5, ["anthropic"]),
    );

    expect(result.valid).toBe(false);
    expect(result.errors).toContain("insufficient_provider_stratification");
  });

  it.each([5, 20])("accepts a stratified %i-proposer council", proposerCount => {
    const result = validateStratifiedCouncilConfig(
      makeCouncilConfig(proposerCount, ["anthropic", "openai", "google"]),
    );

    expect(result).toEqual({ valid: true, errors: [] });
  });
});

describe("stage-2 council anonymization and aggregation", () => {
  it("assigns Response A through Response T and removes model/provider identity fields", () => {
    const proposals = Array.from({ length: 20 }, (_, index) =>
      makeProposal("secret-model-" + String(index), "secret-provider-" + String(index), index));
    const sensitiveTokens = proposals.flatMap(proposal => [proposal.modelId, proposal.providerGroup]);

    const anonymized = anonymizeCouncilProposals(proposals);
    const expectedLabels = Array.from({ length: 20 }, (_, index) =>
      "Response " + String.fromCharCode("A".charCodeAt(0) + index));

    expect(anonymized.blindedProposals.map(proposal => proposal.anonLabel)).toEqual(expectedLabels);
    expect(Object.keys(anonymized.labelMap)).toEqual(expectedLabels);
    for (const blinded of anonymized.blindedProposals) {
      expect(Object.keys(blinded)).not.toContain("modelId");
      expect(Object.keys(blinded)).not.toContain("providerGroup");
    }
    const blindedJson = JSON.stringify(anonymized.blindedProposals);
    for (const token of sensitiveTokens) {
      expect(blindedJson).not.toContain(token);
    }
    expect(anonymized.labelMap["Response A"]).toBe("secret-provider-0/secret-model-0");
  });

  it("aggregates average rank and Borda score across complete critic ballots", () => {
    const labelMap = {
      "Response A": "anthropic/model-a",
      "Response B": "openai/model-b",
      "Response C": "google/model-c",
      "Response D": "meta/model-d",
    };
    const ranked = aggregateBlindRankings({
      labelMap,
      critiques: [
        makeCritique(["Response A", "Response B", "Response C"]),
        makeCritique(["Response B", "Response A", "Response C", "Response D"]),
        makeCritique(["Response C", "Response B"]),
      ],
    });
    const byLabel = new Map(ranked.map(entry => [entry.anonLabel, entry]));

    expect(ranked.map(entry => entry.anonLabel)).toEqual([
      "Response A",
      "Response B",
      "Response C",
      "Response D",
    ]);
    expect(byLabel.get("Response A")).toMatchObject({
      averageRank: 1.5,
      bordaScore: 7,
      voteCount: 2,
    });
    expect(byLabel.get("Response B")?.averageRank).toBeCloseTo(5 / 3, 10);
    expect(byLabel.get("Response B")).toMatchObject({ bordaScore: 10, voteCount: 3 });
    expect(byLabel.get("Response C")?.averageRank).toBeCloseTo(7 / 3, 10);
    expect(byLabel.get("Response D")).toMatchObject({
      averageRank: 4,
      bordaScore: 1,
      voteCount: 1,
    });
  });

  it("throws when a blind ranking contains an unknown or repeated label", () => {
    const labelMap = {
      "Response A": "anthropic/model-a",
      "Response B": "openai/model-b",
    };

    expect(() => aggregateBlindRankings({
      labelMap,
      critiques: [makeCritique(["Response A", "Response X"])],
    })).toThrow("unknown anonymous proposal label");
    expect(() => aggregateBlindRankings({
      labelMap,
      critiques: [makeCritique(["Response A", "Response A"])],
    })).toThrow("duplicate anonymous proposal label");
  });

  it("uses Borda score to break equal average ranks", () => {
    const ranked = aggregateBlindRankings({
      labelMap: {
        "Response A": "anthropic/model-a",
        "Response B": "openai/model-b",
        "Response C": "google/model-c",
      },
      critiques: [
        makeCritique(["Response A", "Response C"]),
        makeCritique(["Response B", "Response C"]),
        makeCritique(["Response B", "Response C"]),
      ],
    });

    expect(ranked.map(entry => entry.anonLabel)).toEqual([
      "Response B",
      "Response A",
      "Response C",
    ]);
    expect(ranked[0]?.bordaScore).toBeGreaterThan(ranked[1]?.bordaScore ?? 0);
  });

  it("falls back to deterministic label order when rank and Borda score tie", () => {
    const ranked = aggregateBlindRankings({
      labelMap: {
        "Response B": "openai/model-b",
        "Response A": "anthropic/model-a",
        "Response C": "google/model-c",
      },
      critiques: [makeCritique(["Response C"])],
    });

    expect(ranked.map(entry => entry.anonLabel)).toEqual([
      "Response C",
      "Response A",
      "Response B",
    ]);
  });

  it("truncates Weaver output to the Top-5 default and respects an explicit smaller topK", () => {
    const labels = ["A", "B", "C", "D", "E", "F", "G"].map(letter => "Response " + letter);
    const labelMap = Object.fromEntries(
      labels.map((label, index) => [label, "provider-" + String(index) + "/model-" + String(index)]),
    );
    const ranked = aggregateBlindRankings({
      labelMap,
      critiques: [makeCritique(labels)],
    });

    expect(selectWeaverTopK(ranked).map(entry => entry.anonLabel)).toEqual(labels.slice(0, 5));
    expect(selectWeaverTopK(ranked, 3).map(entry => entry.anonLabel)).toEqual(labels.slice(0, 3));
  });

  it("synthesizes the Chairman contract as an S1 subset of S2 subset of S3", () => {
    const proposals = [
      makeProposal("model-a", "anthropic", 0, {
        proposedPromises: [makePromise("data-schema"), makePromise("api-rpc"), makePromise("behavior-flow")],
        proposedNoGos: ["No billing changes", "No billing changes"],
        proposedAdrs: [makeAdr("ADR-001")],
      }),
      makeProposal("model-b", "openai", 1, {
        proposedPromises: [makePromise("behavior-flow"), makePromise("ui-screen")],
        proposedNoGos: ["No billing changes", "No broad rewrites"],
        proposedAdrs: [makeAdr("ADR-001"), makeAdr("ADR-002")],
      }),
      makeProposal("model-c", "google", 2, {
        proposedPromises: [makePromise("ops-hardening")],
        proposedNoGos: [],
        proposedAdrs: [],
      }),
    ];

    const synthesis = synthesizeChairmanContract({
      topProposals: proposals.map((proposal, index) => ({
        anonLabel: "Response " + String.fromCharCode("A".charCodeAt(0) + index),
        proposal,
      })),
    });

    expect(synthesis.validationContract.map(promise => promise.promiseId)).toEqual(SPEC_PROMISE_IDS);
    expect(synthesis.s1Mvp.promiseIds).toEqual(["data-schema", "api-rpc"]);
    expect(synthesis.s2V1.promiseIds).toEqual(["data-schema", "api-rpc", "behavior-flow", "ui-screen"]);
    expect(synthesis.s3FullDod.promiseIds).toEqual(SPEC_PROMISE_IDS);
    expect(synthesis.s1Mvp.promiseIds.every(id => synthesis.s2V1.promiseIds.includes(id))).toBe(true);
    expect(synthesis.s2V1.promiseIds.every(id => synthesis.s3FullDod.promiseIds.includes(id))).toBe(true);
    expect(synthesis.noGos).toEqual(["No billing changes", "No broad rewrites"]);
    expect(synthesis.adrRefs.map(adr => adr.adrId)).toEqual(["ADR-001", "ADR-002"]);
  });
});

describe("G2 executable specification generation", () => {
  it("accepts a complete ladder, validation contract, No-Gos, and selected tier", () => {
    const result = validateSpecFixture(makeSynthesis());

    expect(result).toEqual({ passed: true, errors: [] });
  });

  it("rejects inline secrets in validation-contract commands before they reach spec artifacts", () => {
    expect(containsInlineSecretArgv(["npm", "test", "--", "data-schema"])).toBeNull();
    for (const secretArgv of [
      ["--token", "DUMMY"],
      ["--api_key", "DUMMY"],
      ["--access-token", "DUMMY"],
      ["--auth-token", "DUMMY"],
      ["password=DUMMY"],
      ["sk-abcdefgh"],
    ]) {
      const base = makeSynthesis();
      const validationContract = base.validationContract.map(promise =>
        promise.promiseId === "api-rpc"
          ? { ...promise, checkArgv: ["test", "--", ...secretArgv] }
          : promise
      );
      const result = validateSpecFixture(makeSynthesis({ validationContract }));

      expect(result.passed).toBe(false);
      expect(result.errors).toContain("inline_secret_in_validation_contract: api-rpc");
    }
  });

  it("allows redacted placeholders but rejects secrets anywhere else in G2 inputs", () => {
    const redactedContract = makeSynthesis().validationContract.map(promise =>
      promise.promiseId === "api-rpc"
        ? { ...promise, checkArgv: ["test", "--", "--token", "[REDACTED]", "password=[REDACTED]"] }
        : promise
    );
    expect(validateSpecFixture(makeSynthesis({ validationContract: redactedContract }))).toEqual({
      passed: true,
      errors: [],
    });

    const synthesisWithSecretText = makeSynthesis();
    const promise = synthesisWithSecretText.validationContract[0] as ValidationPromise;
    promise.earsOrGwt = "When run, the check shall use --access-token DUMMY.";
    const textResult = validateSpecFixture(synthesisWithSecretText);
    expect(textResult.passed).toBe(false);
    expect(textResult.errors).toContain("inline_secret_in_g2_input:validationContract");

    const directResult = validateSpecGateG2({
      runId: "run-spec-test",
      scopeTier: "S2_V1",
      synthesis: makeSynthesis(),
      title: "Spec using --auth-token DUMMY",
      summary: "password=DUMMY",
      discoveryBriefRef: "brief --api_key DUMMY",
      validationContract: [{
        ...makePromise("direct-promise"),
        earsOrGwt: "When run, the check shall use --access-token DUMMY.",
      }],
      adrs: [makeAdr("ADR-SECRET", {
        decision: "Use --api_key DUMMY for the integration.",
      })],
    });
    expect(directResult.passed).toBe(false);
    expect(directResult.errors).toEqual(expect.arrayContaining([
      "inline_secret_in_g2_input:validationContract",
      "inline_secret_in_g2_input:adrs",
      "inline_secret_in_g2_input:title",
      "inline_secret_in_g2_input:summary",
      "inline_secret_in_g2_input:discoveryBriefRef",
    ]));
  });

  it("fails closed when No-Gos are empty", () => {
    const result = validateSpecFixture(makeSynthesis({ noGos: [] }));

    expect(result.passed).toBe(false);
    expect(result.errors).toContain("empty_no_gos");
  });

  it("fails closed when the validation contract is empty", () => {
    const result = validateSpecFixture(makeSynthesis({ validationContract: [] }));

    expect(result.passed).toBe(false);
    expect(result.errors).toContain("empty_validation_contract");
  });

  it("fails closed on duplicate validation promise IDs", () => {
    const base = makeSynthesis();
    const duplicate = base.validationContract[0] as ValidationPromise;
    const result = validateSpecFixture(
      makeSynthesis({ validationContract: [...base.validationContract, duplicate] }),
    );

    expect(result.passed).toBe(false);
    expect(result.errors).toContain("duplicate_promise_id:data-schema");
  });

  it("fails closed when the scope ladder subset chain is broken", () => {
    const result = validateSpecFixture(
      makeSynthesis({
        s1Mvp: {
          promiseIds: ["data-schema", "ops-hardening"],
          summary: "Broken S1 scope.",
          appetiteTurns: 2,
        },
      }),
    );

    expect(result.passed).toBe(false);
    expect(result.errors).toContain("scope_ladder_subset_violation:s1Mvp_not_subset_s2V1");
  });

  it("fails closed when the selected scope tier has no promises", () => {
    const result = validateSpecFixture(
      makeSynthesis({
        s1Mvp: {
          promiseIds: [],
          summary: "Empty S1 scope.",
          appetiteTurns: 1,
        },
      }),
      "S1_MVP",
    );

    expect(result.passed).toBe(false);
    expect(result.errors).toContain("empty_selected_scope_tier:s1Mvp");
  });

  it("produces a stable canonical sha256 across LF and CRLF spec markdown", () => {
    const lfHash = computeCanonicalSpecSha256({
      specMarkdown: "first line\nsecond line\n",
      validationContract: [],
      adrRefs: [],
    });
    const crlfHash = computeCanonicalSpecSha256({
      specMarkdown: "first line\r\nsecond line\r\n",
      validationContract: [],
      adrRefs: [],
    });

    expect(lfHash).toMatch(/^[0-9a-f]{64}$/);
    expect(crlfHash).toBe(lfHash);
  });

  it("produces a stable canonical sha256 across object property key order", () => {
    const promise = makePromise("data-schema");
    const reorderedPromise: ValidationPromise = {
      riskTag: promise.riskTag,
      mustFailBeforeWork: promise.mustFailBeforeWork,
      checkArgv: [...promise.checkArgv],
      checkCommand: promise.checkCommand,
      earsOrGwt: promise.earsOrGwt,
      promiseId: promise.promiseId,
    };
    const firstHash = computeCanonicalSpecSha256({
      specMarkdown: "same spec",
      validationContract: [promise],
      adrRefs: [],
    });
    const reorderedHash = computeCanonicalSpecSha256({
      specMarkdown: "same spec",
      validationContract: [reorderedPromise],
      adrRefs: [],
    });

    expect(reorderedHash).toBe(firstHash);
  });

  it("renders 02-spec markdown with scope selection, domain sections, No-Gos, and ADR references", () => {
    const markdown = renderSpecMarkdown({
      runId: "run-42",
      title: "Graph orchestration milestone",
      scopeTier: "S2_V1",
      synthesis: makeSynthesis(),
      generatedAtIso: "2026-01-02T03:04:05.000Z",
    });

    expect(markdown).toContain("# Executable Specification");
    expect(markdown).toContain("### S2 V1 (selected)");
    expect(markdown).toContain("## Non-Goals (No-Gos)");
    expect(markdown).toContain("Do not change billing behavior.");
    expect(markdown).toContain("## Validation Contract (EARS / GWT)");
    expect(markdown).toContain("`data-schema`");
    expect(markdown).toContain("`ADR-001`");
    expect(markdown.indexOf("### Data")).toBeLessThan(markdown.indexOf("### API"));
    expect(markdown.indexOf("### API")).toBeLessThan(markdown.indexOf("### Behavior"));
    expect(markdown.indexOf("### Behavior")).toBeLessThan(markdown.indexOf("### UI"));
    expect(markdown.endsWith("\n")).toBe(true);
  });

  it("renders ADR markdown with accepted status, decision, and rejected alternatives", () => {
    const markdown = renderAdrMarkdown({
      adr: makeAdr("ADR-009", {
        title: "Compile static waves",
        decision: "Compile the DAG statically before dispatch.",
        rejectedAlternatives: ["Resolve dependencies only at runtime.", "Skip dependency validation."],
      }),
      runId: "run-42",
      generatedAtIso: "2026-01-02T03:04:05.000Z",
    });

    expect(markdown).toContain("# ADR-009: Compile static waves");
    expect(markdown).toContain("- Status: accepted");
    expect(markdown).toContain("Compile the DAG statically before dispatch.");
    expect(markdown).toContain("- Resolve dependencies only at runtime.");
    expect(markdown).toContain("- Skip dependency validation.");
  });

  it("renders ADR markdown with Wiki-compatible provenance frontmatter", () => {
    const markdown = renderAdrMarkdown({
      adr: makeAdr("ADR-009", {
        title: "Compile static waves",
        decision: "Compile the DAG statically before dispatch.",
      }),
      runId: "run-42",
      generatedAtIso: "2026-01-02T03:04:05.000Z",
    });

    const parsed = parseWikiMarkdownPage(markdown, ".orchestrator/wiki/adrs/ADR-009.md");

    expect(markdown.startsWith("---\n")).toBe(true);
    expect(markdown).toContain("fetched_at: \"2026-01-02T03:04:05.000Z\"");
    expect(parsed.canonicalId).toBe("ADR-009");
    expect(parsed.title).toBe("Compile static waves");
    expect(parsed.entityType).toBe("adr");
    expect(parsed.scopePaths).toEqual([".orchestrator/wiki/adrs"]);
    expect(parsed.provenance).toMatchObject({
      sourceRun: "run-42",
      projectScope: "run:run-42",
      authorKind: "synthesizer",
      rawTracePtr: "run://run-42/g2/adr/ADR-009",
      version: 1,
    });
    expect(parsed.provenance.fetchedAt).toBe(Date.parse("2026-01-02T03:04:05.000Z"));
    expect(parsed.provenance.invalidationRule).toEqual({ gitBlobShas: {}, maxAgeDays: 1 });
    expect(parsed.bodyMarkdown).toContain("# ADR-009: Compile static waves");
  });
});

describe("SMART DAG mutations", () => {
  it("splits a node into replacements and rewires downstream dependencies", () => {
    const result = unwrapMutationOk(applySmartDagMutation(makeLinearDag(), {
      op: "split",
      targetNodeId: "middle",
      intoNodes: [
        { nodeId: "middle-a", title: "Middle A", ownsPaths: ["src/middle-a.ts"] },
        { nodeId: "middle-b", title: "Middle B", ownsPaths: ["src/middle-b.ts"] },
      ],
      reason: "Split independent implementation seams.",
    }));
    const leaf = result.nodes.find(node => node.nodeId === "leaf");

    expect(result.nodes.map(node => node.nodeId)).toEqual(["root", "middle-a", "middle-b", "leaf"]);
    expect(leaf?.dependsOn).toEqual(["middle-a", "middle-b"]);
    expect(result.contractSha).toBe(computeSmartDagContractSha(result.nodes));
  });

  it("selects a kept subgraph by dropping a leaf", () => {
    const result = unwrapMutationOk(applySmartDagMutation(makeLinearDag(), {
      op: "select",
      keepNodeIds: ["root", "middle"],
      dropNodeIds: ["leaf"],
      reason: "Keep the tracer foundation only.",
    }));

    expect(result.nodes.map(node => node.nodeId)).toEqual(["root", "middle"]);
  });

  it("merges nodes and rewrites dependents to the merged node", () => {
    const result = unwrapMutationOk(applySmartDagMutation(makeLinearDag(), {
      op: "merge",
      sourceNodeIds: ["root", "middle"],
      mergedNodeId: "foundation",
      mergedTitle: "Merged foundation",
      reason: "Collapse a too-small tracer split.",
    }));
    const merged = result.nodes.find(node => node.nodeId === "foundation");
    const leaf = result.nodes.find(node => node.nodeId === "leaf");

    expect(result.nodes.map(node => node.nodeId)).toEqual(["foundation", "leaf"]);
    expect(merged?.tracer).toBe(true);
    expect(merged?.ownsPaths).toEqual(["src/root.ts", "src/middle.ts"]);
    expect(leaf?.dependsOn).toEqual(["foundation"]);
  });

  it("adds a new node with deterministic defaults", () => {
    const result = unwrapMutationOk(applySmartDagMutation(makeLinearDag(), {
      op: "add",
      nodeId: "tail",
      title: "Tail work",
      dependsOn: ["leaf"],
      ownsPaths: ["src/tail.ts"],
      reason: "Add a final narrow integration slice.",
    }));
    const added = result.nodes.find(node => node.nodeId === "tail");

    expect(result.nodes).toHaveLength(4);
    expect(added).toMatchObject({
      dependsOn: ["leaf"],
      tracer: false,
      riskTags: [],
      requiredGates: [],
    });
  });

  it("accepts specPromiseIds in the SMART DAG node draft schema", () => {
    const parsed = smartDagNodeDraftSchema.parse({
      ...makeNode("schema-node", { tracer: true }),
      specPromiseIds: ["data-schema", "api-rpc"],
    });

    expect(parsed.specPromiseIds).toEqual(["data-schema", "api-rpc"]);
  });

  it("preserves or inherits specPromiseIds through split mutations", () => {
    const parentNodes = makeLinearDag().map(node => node.nodeId === "middle"
      ? { ...node, specPromiseIds: ["parent-promise"] }
      : node);
    const result = unwrapMutationOk(applySmartDagMutation(parentNodes, {
      op: "split",
      targetNodeId: "middle",
      intoNodes: [
        { nodeId: "middle-a", title: "Middle A", ownsPaths: ["src/middle-a.ts"] },
        {
          nodeId: "middle-b",
          title: "Middle B",
          ownsPaths: ["src/middle-b.ts"],
          specPromiseIds: ["child-promise"],
        },
      ],
      reason: "Split independent implementation seams.",
    }));

    expect(result.nodes.find(node => node.nodeId === "middle-a")?.specPromiseIds).toEqual(["parent-promise"]);
    expect(result.nodes.find(node => node.nodeId === "middle-b")?.specPromiseIds).toEqual(["child-promise"]);
    expect(result.contractSha).toBe(computeSmartDagContractSha(result.nodes));
  });

  it("preserves specPromiseIds through select mutations", () => {
    const parentNodes = makeLinearDag().map(node => ({
      ...node,
      specPromiseIds: [node.nodeId + "-promise"],
    }));
    const result = unwrapMutationOk(applySmartDagMutation(parentNodes, {
      op: "select",
      keepNodeIds: ["root", "middle"],
      dropNodeIds: ["leaf"],
      reason: "Keep the tracer foundation only.",
    }));

    expect(result.nodes.find(node => node.nodeId === "root")?.specPromiseIds).toEqual(["root-promise"]);
    expect(result.nodes.find(node => node.nodeId === "middle")?.specPromiseIds).toEqual(["middle-promise"]);
  });

  it("merges specPromiseIds as a sorted deduplicated union", () => {
    const parentNodes = makeLinearDag().map(node => {
      if (node.nodeId === "root") {
        return { ...node, specPromiseIds: ["z-promise", "shared-promise"] };
      }
      if (node.nodeId === "middle") {
        return { ...node, specPromiseIds: ["a-promise", "shared-promise"] };
      }
      return node;
    });
    const result = unwrapMutationOk(applySmartDagMutation(parentNodes, {
      op: "merge",
      sourceNodeIds: ["root", "middle"],
      mergedNodeId: "foundation",
      mergedTitle: "Merged foundation",
      specPromiseIds: ["m-promise", "z-promise"],
      reason: "Collapse a too-small tracer split.",
    }));

    expect(result.nodes.find(node => node.nodeId === "foundation")?.specPromiseIds).toEqual([
      "a-promise",
      "m-promise",
      "shared-promise",
      "z-promise",
    ]);
  });

  it("preserves specPromiseIds through add mutations", () => {
    const result = unwrapMutationOk(applySmartDagMutation(makeLinearDag(), {
      op: "add",
      nodeId: "tail",
      title: "Tail work",
      dependsOn: ["leaf"],
      ownsPaths: ["src/tail.ts"],
      specPromiseIds: ["tail-promise", "integration-promise"],
      reason: "Add a final narrow integration slice.",
    }));

    expect(result.nodes.find(node => node.nodeId === "tail")?.specPromiseIds).toEqual([
      "tail-promise",
      "integration-promise",
    ]);
  });

  it("rejects mutations on a cyclic parent graph", () => {
    const cyclic = [
      makeNode("a", { dependsOn: ["b"] }),
      makeNode("b", { dependsOn: ["a"] }),
    ];
    const error = unwrapMutationError(applySmartDagMutation(cyclic, {
      op: "add",
      nodeId: "c",
      title: "Extra",
      dependsOn: ["a"],
      ownsPaths: ["src/c.ts"],
      reason: "Attempt to extend a cyclic graph.",
    }));

    expect(error).toContain("Dependency cycle detected");
  });

  it("rejects a parent graph with broken dependency references", () => {
    const broken = [
      makeNode("root", { tracer: true }),
      makeNode("child", { dependsOn: ["missing-parent"] }),
    ];
    const error = unwrapMutationError(applySmartDagMutation(broken, {
      op: "add",
      nodeId: "tail",
      title: "Tail",
      dependsOn: ["child"],
      ownsPaths: ["src/tail.ts"],
      reason: "Attempt to extend a broken graph.",
    }));

    expect(error).toContain("Unknown dependsOn references");
    expect(error).toContain("child->missing-parent");
  });

  it("rejects an added node whose dependencies do not exist", () => {
    const error = unwrapMutationError(applySmartDagMutation(makeLinearDag(), {
      op: "add",
      nodeId: "orphan",
      title: "Orphan",
      dependsOn: ["missing-parent"],
      ownsPaths: ["src/orphan.ts"],
      reason: "Attempt to add a broken node.",
    }));

    expect(error).toContain("Add mutation references unknown dependsOn nodeId values: missing-parent");
  });

  it("rejects select mutations that keep nodes depending on dropped nodes", () => {
    const error = unwrapMutationError(applySmartDagMutation(makeLinearDag(), {
      op: "select",
      keepNodeIds: ["middle", "leaf"],
      dropNodeIds: ["root"],
      reason: "Drop the foundation but keep dependents.",
    }));

    expect(error).toContain("Select mutation keeps nodes that depend on dropped nodes: middle");
  });

  it("rejects a mutation that leaves no tracer root", () => {
    const nodes = [
      makeNode("tracer", { tracer: true }),
      makeNode("standalone"),
    ];
    const error = unwrapMutationError(applySmartDagMutation(nodes, {
      op: "select",
      keepNodeIds: ["standalone"],
      dropNodeIds: ["tracer"],
      reason: "Drop the only tracer root.",
    }));

    expect(error).toContain("requires at least one tracer root node with no dependencies");
  });
});

describe("ActiveGraph fork diffing and prompt hashing", () => {
  it("computes shared, added, removed, modified nodes and the reusable prefix ratio", () => {
    const shared = makeNode("shared", { tracer: true });
    const modifiedParent = makeNode("modified", { dependsOn: ["shared"] });
    const removed = makeNode("removed", { dependsOn: ["modified"] });
    const modifiedChild = {
      ...modifiedParent,
      title: "Changed implementation slice",
      dependsOn: [...modifiedParent.dependsOn],
      ownsPaths: [...modifiedParent.ownsPaths],
      riskTags: [...modifiedParent.riskTags],
      requiredGates: [...modifiedParent.requiredGates],
    };
    const added = makeNode("added", { dependsOn: ["modified"] });
    const diff = computeForkDiff(
      [shared, modifiedParent, removed],
      [shared, modifiedChild, added],
    );

    expect(diff).toEqual({
      sharedNodeIds: ["shared"],
      addedNodeIds: ["added"],
      removedNodeIds: ["removed"],
      modifiedNodeIds: ["modified"],
      reusablePrefixRatio: 0.3333,
    });
  });

  it("computes deterministic prompt hashes independent of object key order", () => {
    const first = computePromptHash({
      modelId: "model-a",
      role: "proposer",
      systemPrompt: "system prompt",
      userPrompt: "user prompt",
      temperature: 0.2,
    });
    const reordered = computePromptHash({
      temperature: 0.2,
      userPrompt: "user prompt",
      systemPrompt: "system prompt",
      role: "proposer",
      modelId: "model-a",
    });
    const changed = computePromptHash({
      modelId: "model-a",
      role: "proposer",
      systemPrompt: "system prompt",
      userPrompt: "changed user prompt",
      temperature: 0.2,
    });

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(reordered).toBe(first);
    expect(changed).not.toBe(first);
  });
});

describe("Agentproof DAG policy DFA", () => {
  it("passes a guarded high-risk feature graph in dispatch phase", () => {
    const result = verifyDagPolicyDfa({
      routeKind: "feature",
      nodes: [makeGuardedHighRiskNode()],
      tddLockStatus: "red_confirmed",
      criticVerdict: "approved",
      phase: "dispatch",
    });

    expect(result).toEqual({ passed: true, checkedNodeCount: 1, violations: [] });
  });

  it("catches unguarded high-risk nodes", () => {
    const result = verifyDagPolicyDfa({
      routeKind: "feature",
      nodes: [makeGuardedHighRiskNode({ requiredGates: ["Review_gate"] })],
      tddLockStatus: "red_confirmed",
      criticVerdict: "approved",
      phase: "planning",
    });

    expect(result.passed).toBe(false);
    expect(result.violations.map(violation => violation.code)).toEqual(["unguarded_high_risk_node"]);
    expect(result.violations[0]?.detail).toContain("G4_critic");
    expect(result.violations[0]?.detail).toContain("TDD_fail_first");
  });

  it("catches missing review gates on code-modifying routes", () => {
    const result = verifyDagPolicyDfa({
      routeKind: "fix",
      nodes: [makeNode("root", { tracer: true, requiredGates: [] })],
      tddLockStatus: "pending",
      criticVerdict: "pending",
      phase: "planning",
    });

    expect(result.passed).toBe(false);
    expect(result.violations.map(violation => violation.code)).toEqual(["missing_review_gate"]);
  });

  it("catches a missing G4 critic approval only in feature dispatch", () => {
    const result = verifyDagPolicyDfa({
      routeKind: "feature",
      nodes: [makeGuardedHighRiskNode()],
      tddLockStatus: "red_confirmed",
      criticVerdict: "pending",
      phase: "dispatch",
    });

    expect(result.passed).toBe(false);
    expect(result.violations.map(violation => violation.code)).toEqual(["missing_g4_critic"]);
  });

  it("catches a missing TDD red lock only in feature dispatch", () => {
    const result = verifyDagPolicyDfa({
      routeKind: "feature",
      nodes: [makeGuardedHighRiskNode()],
      tddLockStatus: "pending",
      criticVerdict: "approved",
      phase: "dispatch",
    });

    expect(result.passed).toBe(false);
    expect(result.violations.map(violation => violation.code)).toEqual(["missing_tdd_lock"]);
  });

  it("does not enforce critic or TDD locks during the planning phase", () => {
    const result = verifyDagPolicyDfa({
      routeKind: "feature",
      nodes: [makeGuardedHighRiskNode()],
      tddLockStatus: "pending",
      criticVerdict: "pending",
      phase: "planning",
    });

    expect(result).toEqual({ passed: true, checkedNodeCount: 1, violations: [] });
  });

  it("catches structural dead ends for empty, broken, and cyclic graphs", () => {
    const empty = verifyDagPolicyDfa({
      routeKind: "docs",
      nodes: [],
      tddLockStatus: "pending",
      criticVerdict: "pending",
    });
    const broken = verifyDagPolicyDfa({
      routeKind: "docs",
      nodes: [makeNode("root", { tracer: true, dependsOn: ["missing"] })],
      tddLockStatus: "pending",
      criticVerdict: "pending",
    });
    const cyclic = verifyDagPolicyDfa({
      routeKind: "docs",
      nodes: [
        makeNode("a", { tracer: true, dependsOn: ["b"] }),
        makeNode("b", { dependsOn: ["a"] }),
      ],
      tddLockStatus: "pending",
      criticVerdict: "pending",
    });

    for (const result of [empty, broken, cyclic]) {
      expect(result.passed).toBe(false);
      expect(result.violations.some(violation => violation.code === "structural_dead_end")).toBe(true);
    }
  });
});

describe("G4 Plan Critic", () => {
  it("rejects same-family chairman self-review", () => {
    const verdict = evaluatePlanCriticG4(makeCriticInput({
      criticModel: "claude-sonnet",
      criticProviderGroup: "anthropic",
    }));

    expect(verdict.verdict).toBe("rejected");
    expect(verdict.modelFamilyInverted).toBe(false);
    expect(verdict.blockingReasons).toContain("model_family_collision");
    expect(verdict.antiBloatFindings.map(finding => finding.code)).toContain("model_family_collision");
  });

  it("rejects the same model even when the critic spoofs another provider group", () => {
    const verdict = evaluatePlanCriticG4(makeCriticInput({
      chairmanModel: "gpt-5",
      chairmanProviderGroup: "openai",
      criticModel: "gpt-5",
      criticProviderGroup: "anthropic",
    }));

    expect(verdict.verdict).toBe("rejected");
    expect(verdict.modelFamilyInverted).toBe(false);
    expect(verdict.blockingReasons).toContain("model_family_collision");
  });

  it("rejects different OpenAI model names from the same inferred family", () => {
    const verdict = evaluatePlanCriticG4(makeCriticInput({
      chairmanModel: "gpt-5",
      chairmanProviderGroup: "openai",
      criticModel: "o3-mini",
      criticProviderGroup: "other",
    }));

    expect(verdict.verdict).toBe("rejected");
    expect(verdict.modelFamilyInverted).toBe(false);
    expect(verdict.blockingReasons).toContain("model_family_collision");
  });

  it("canonicalizes provider prefixes and well-known model families", () => {
    expect(inferModelFamily("openai/gpt-5")).toBe("openai");
    expect(inferModelFamily("anthropic/claude-opus")).toBe("anthropic");
    expect(inferModelFamily("google/gemini-3-pro")).toBe("google");
    expect(inferModelFamily("cognition/swe-2.1")).toBe("cognition");
    expect(inferModelFamily("xai/grok-4")).toBe("xai");
    expect(inferModelFamily("custom-v1")).toBe("custom");
  });

  it("rejects DAG nodes that are unmapped to validation promises", () => {
    const verdict = evaluatePlanCriticG4(makeCriticInput({
      dagNodeIds: ["node-data", "node-api", "node-unmapped"],
    }));

    expect(verdict.verdict).toBe("rejected");
    expect(verdict.blockingReasons).toContain("unmapped_node");
    expect(verdict.antiBloatFindings).toEqual([
      expect.objectContaining({ code: "unmapped_node" }),
    ]);
  });

  it("rejects Karpathy Simplicity violations above 250 LOC per promise", () => {
    const verdict = evaluatePlanCriticG4(makeCriticInput({
      estimatedLocDelta: 1300,
    }));

    expect(verdict.verdict).toBe("rejected");
    expect(verdict.simplicityAssessment.locPerPromise).toBe(260);
    expect(verdict.simplicityAssessment.simplicityPass).toBe(false);
    expect(verdict.blockingReasons).toContain("simplicity_loc_budget_exceeded");
  });

  it("approves an inverted-family clean plan within the simplicity budget", () => {
    const verdict = evaluatePlanCriticG4(makeCriticInput());

    expect(verdict.verdict).toBe("approved");
    expect(verdict.modelFamilyInverted).toBe(true);
    expect(verdict.antiBloatFindings).toEqual([]);
    expect(verdict.blockingReasons).toEqual([]);
    expect(verdict.simplicityAssessment).toMatchObject({
      estimatedLocDelta: 500,
      promiseCount: 5,
      locPerPromise: 100,
      simplicityPass: true,
    });
  });
});

describe("TDD fail-first classifier and feature unlock", () => {
  it("confirms red when promise checks fail pre-change and regressions pass", () => {
    const result = classifyTddFailFirstResult({
      baseCommitSha: VALID_COMMIT_SHA,
      promiseChecks: [makePromiseCheck({ exitCode: 1 })],
      regressionChecks: [makeRegressionCheck({ exitCode: 0 })],
    });

    expect(result.status).toBe("red_confirmed");
    expect(result.summary).toContain("all 1 promise check(s) failed");
    expect(result.summary).toContain("all 1 regression check(s) passed");
  });

  it("flags a green violation when a new promise check exits 0 pre-change", () => {
    const result = classifyTddFailFirstResult({
      baseCommitSha: VALID_COMMIT_SHA,
      promiseChecks: [makePromiseCheck({ exitCode: 0 })],
      regressionChecks: [makeRegressionCheck()],
    });

    expect(result.status).toBe("green_violation");
    expect(result.summary).toContain("passed on pre-change code");
    expect(result.summary).toContain("data-schema");
  });

  it("returns runner_error when a regression check fails", () => {
    const result = classifyTddFailFirstResult({
      baseCommitSha: VALID_COMMIT_SHA,
      promiseChecks: [makePromiseCheck()],
      regressionChecks: [makeRegressionCheck({ exitCode: 1, outputSnippet: "type error" })],
    });

    expect(result.status).toBe("runner_error");
    expect(result.summary).toContain("regression check failure");
    expect(result.summary).toContain("typecheck (exit code 1)");
  });

  it("returns runner_error when a promise command was never launched", () => {
    const result = classifyTddFailFirstResult({
      baseCommitSha: VALID_COMMIT_SHA,
      promiseChecks: [makePromiseCheck({ launched: false, exitCode: null })],
      regressionChecks: [makeRegressionCheck()],
    });

    expect(result.status).toBe("runner_error");
    expect(result.summary).toContain("data-schema (not launched)");
  });

  it("returns runner_error when a check times out", () => {
    const result = classifyTddFailFirstResult({
      baseCommitSha: VALID_COMMIT_SHA,
      promiseChecks: [makePromiseCheck()],
      regressionChecks: [makeRegressionCheck({ timedOut: true, exitCode: null })],
    });

    expect(result.status).toBe("runner_error");
    expect(result.summary).toContain("typecheck (timed out)");
  });

  it("unlocks feature execution only with DFA, approved G4, and a red TDD lock", () => {
    const result = canUnlockFeatureExecution({
      routeKind: "feature",
      criticVerdict: "approved",
      tddLockStatus: "red_confirmed",
      dfaPassed: true,
    });

    expect(result).toEqual({ unlocked: true, blockingReasons: [] });
  });

  it("reports every missing feature execution prerequisite", () => {
    const result = canUnlockFeatureExecution({
      routeKind: "feature",
      criticVerdict: "pending",
      tddLockStatus: "pending",
      dfaPassed: false,
    });

    expect(result).toEqual({
      unlocked: false,
      blockingReasons: ["agentproof_dfa_failed", "missing_g4_critic", "missing_tdd_lock"],
    });
  });

  it.each(["fix", "docs", "research"] as const)(
    "unlocks %s execution from the DFA without feature-only gates",
    routeKind => {
      const result = canUnlockFeatureExecution({
        routeKind,
        criticVerdict: "pending",
        tddLockStatus: "pending",
        dfaPassed: true,
      });

      expect(result).toEqual({ unlocked: true, blockingReasons: [] });
    },
  );

  it("blocks non-feature execution when the Agentproof DFA failed", () => {
    const result = canUnlockFeatureExecution({
      routeKind: "fix",
      criticVerdict: "approved",
      tddLockStatus: "red_confirmed",
      dfaPassed: false,
    });

    expect(result).toEqual({ unlocked: false, blockingReasons: ["agentproof_dfa_failed"] });
  });
});

describe("unified inline secret detection", () => {
  it.each([
    ["--api_key", "DUMMY"],
    ["--access-token", "DUMMY"],
    ["--auth-token", "DUMMY"],
    ["--token", "DUMMY"],
    ["--client-secret=DUMMY"],
    ["--session-id", "DUMMY"],
    ["--session_id=DUMMY"],
    ["-p", "DUMMY"],
  ])("detects sensitive argv fragment %j", (...argv) => {
    expect(containsInlineSecretArgv(argv)).not.toBeNull();
  });

  it("detects sensitive assignments and flags in free-form text", () => {
    expect(containsInlineSecretText("password=DUMMY")).not.toBeNull();
    expect(containsInlineSecretText("password=\"DUMMY\"")).not.toBeNull();
    expect(containsInlineSecretText("log: api_key: DUMMY")).not.toBeNull();
    expect(containsInlineSecretText("run --access-token DUMMY")).not.toBeNull();
    expect(containsInlineSecretText("run --access-token \"DUMMY\"")).not.toBeNull();
    expect(containsInlineSecretText("run --auth-token=DUMMY")).not.toBeNull();
    expect(containsInlineSecretText("run --session-id DUMMY")).not.toBeNull();
    expect(containsInlineSecretText("run --session_id=DUMMY")).not.toBeNull();
  });

  it("R6-04 detects quoted JSON and JavaScript keys without flagging prose or redaction", () => {
    expect(containsInlineSecretText('{"password":"DUMMY"}')).not.toBeNull();
    expect(containsInlineSecretText('{"api_key": "DUMMY"}')).not.toBeNull();
    expect(containsInlineSecretText("'token': 'DUMMY'")).not.toBeNull();
    expect(findInlineSecretInUnknown({ nested: '{"password":"DUMMY"}' })).not.toBeNull();
    expect(containsInlineSecretText("The token validator failed")).toBeNull();
    expect(containsInlineSecretText('{"password":"[REDACTED]"}')).toBeNull();
    expect(containsInlineSecretText("password=[REDACTED]")).toBeNull();
  });

  it("B03 detects structured sensitive keys and URL query credentials without camelCase false positives", () => {
    expect(findInlineSecretInUnknown({ jwt: "DUMMY" })).not.toBeNull();
    expect(findInlineSecretInUnknown({ db_password: "DUMMY" })).not.toBeNull();
    expect(findInlineSecretInUnknown({ "x-api-key": "DUMMY" })).not.toBeNull();
    expect(findInlineSecretInUnknown({ session_id: "DUMMY" })).not.toBeNull();
    expect(containsInlineSecretText("https://example.invalid/path?token=DUMMY")).not.toBeNull();
    expect(containsInlineSecretText("https://example.invalid/path?x=1&api_key=DUMMY")).not.toBeNull();
    expect(containsInlineSecretText('{"jwt":"DUMMY"}')).not.toBeNull();
    expect(containsInlineSecretText('{"session_id":"DUMMY"}')).not.toBeNull();

    expect(findInlineSecretInUnknown({ inputTokens: 100, outputTokens: 20 })).toBeNull();
    expect(findInlineSecretInUnknown({ maxTokens: 100, tokenBudget: 20 })).toBeNull();
    expect(findInlineSecretInUnknown({ authorKind: "agent", author: "agent" })).toBeNull();
    expect(findInlineSecretInUnknown({ jwt: "[REDACTED]" })).toBeNull();
    expect(findInlineSecretInUnknown({ password: "[REDACTED]" })).toBeNull();
  });

  it("B05 detects real HTTP Basic credentials without blocking ordinary English", () => {
    expect(containsInlineSecretText("Authorization: Basic dXNlcjpwYXNz")).not.toBeNull();
    expect(containsInlineSecretText("Basic dXNlcjpwYXNz")).not.toBeNull();

    expect(containsInlineSecretText("Basic setup")).toBeNull();
    expect(containsInlineSecretText("Basic architecture")).toBeNull();
    expect(containsInlineSecretText("Basic auth design")).toBeNull();
  });

  it("R8-06 redacts only real HTTP Basic credentials", () => {
    expect(redactBasicAuthCredentials("Basic setup")).toBe("Basic setup");
    expect(redactBasicAuthCredentials("Basic dXNlcjpwYXNz")).toBe("Basic [REDACTED]");
    expect(redactBasicAuthCredentials("Authorization: Basic secret123"))
      .toBe("Authorization: Basic [REDACTED]");
  });

  it("walks nested objects and treats argv arrays as ordered CLI input", () => {
    expect(findInlineSecretInUnknown({
      nested: {
        argv: ["node", "--test", "--api_key", "DUMMY"],
      },
    })).not.toBeNull();
    expect(findInlineSecretInUnknown({
      nested: [
        { text: "safe" },
        { text: "password=DUMMY" },
      ],
    })).not.toBeNull();
  });

  it("allows redacted placeholders in argv, text, and nested input", () => {
    expect(containsInlineSecretArgv(["--token", "[REDACTED]"])).toBeNull();
    expect(containsInlineSecretArgv(["--token=[REDACTED]"])).toBeNull();
    expect(containsInlineSecretText("password=[REDACTED]")).toBeNull();
    expect(containsInlineSecretText("password=[REDACTED]2")).not.toBeNull();
    expect(containsInlineSecretText("run --access-token [REDACTED]")).toBeNull();
    expect(findInlineSecretInUnknown({
      argv: ["--api_key", "[REDACTED]"],
      text: "password=[REDACTED]",
    })).toBeNull();
  });
});

describe("TDD command allowlist validation", () => {
  it("R8-03 rejects session credentials in command argv", () => {
    for (const argv of [
      ["node", "--test", "--session-id", "DUMMY", "tests/a.test.mjs"],
      ["node", "--test", "--session_id=DUMMY", "tests/a.test.mjs"],
    ]) {
      expect(validateApprovedTddCommand(argv)).toEqual({
        ok: false,
        reason: "inline_secret_in_command",
      });
    }
  });

  it("parses Node arguments in runtime order before validating them", () => {
    expect(parseNodeArgv(["node", "--test", "tests/sample.test.mjs"])).toEqual({
      ok: true,
      mode: "test_runner",
      testTargets: ["tests/sample.test.mjs"],
    });
    expect(parseNodeArgv([
      "node",
      "--test",
      "--test-name-pattern",
      "foo",
      "tests/sample.test.mjs",
    ])).toEqual({
      ok: true,
      mode: "test_runner",
      testTargets: ["tests/sample.test.mjs"],
    });
    expect(parseNodeArgv(["node", "src/app.js", "--test"])).toEqual({
      ok: true,
      mode: "script",
      scriptPath: "src/app.js",
      scriptArgs: ["--test"],
    });
    expect(parseNodeArgv([
      "node",
      "--test",
      "tests/sample.test.mjs",
      "--require",
      "./evil.js",
    ])).toEqual({
      ok: false,
      reason: "node_inline_or_code_loading_flag_forbidden",
    });
    expect(parseNodeArgv(["node", "--", "tests/sample.test.mjs", "--test"])).toEqual({
      ok: true,
      mode: "script",
      scriptPath: "tests/sample.test.mjs",
      scriptArgs: ["--test"],
    });
  });

  it("accepts ordered Node test-runner argv with value-taking test flags", () => {
    expect(validateApprovedTddCommand(["node", "--test", "tests/sample.test.mjs"])).toEqual({
      ok: true,
      executable: "node",
    });
    expect(validateApprovedTddCommand([
      "node",
      "--test",
      "--test-name-pattern",
      "foo",
      "tests/sample.test.mjs",
    ])).toEqual({
      ok: true,
      executable: "node",
    });
  });

  it("B04 accepts only Node built-in test reporters", () => {
    expect(validateApprovedTddCommand([
      "node",
      "--test",
      "--test-reporter=spec",
      "tests/a.test.mjs",
    ])).toEqual({ ok: true, executable: "node" });
    expect(validateApprovedTddCommand([
      "node",
      "--test",
      "--test-reporter",
      "tap",
      "tests/a.test.mjs",
    ])).toEqual({ ok: true, executable: "node" });

    for (const argv of [
      ["node", "--test", "--test-reporter=TAP", "tests/a.test.mjs"],
      ["node", "--test", "--test-reporter", "Tap", "tests/a.test.mjs"],
      ["node", "--test", "--test-reporter=/tmp/evil.mjs", "tests/a.test.mjs"],
      ["node", "--test", "--test-reporter", "./custom.mjs", "tests/a.test.mjs"],
      ["node", "--test", "--test-reporter", "evil-pkg", "tests/a.test.mjs"],
      ["node", "--test", "--test-reporter=", "tests/a.test.mjs"],
      ["node", "--test", "--test-reporter"],
    ]) {
      expect(validateApprovedTddCommand(argv)).toEqual({
        ok: false,
        reason: "node_test_reporter_not_allowed",
      });
    }
  });

  it("rejects a script merely followed by --test and escaping Node test targets", () => {
    expect(validateApprovedTddCommand(["node", "src/app.js", "--test"])).toEqual({
      ok: false,
      reason: "node_requires_workspace_confined_test_script",
    });
    expect(validateApprovedTddCommand(["node", "--test", "../escape.test.mjs"]).ok).toBe(false);
  });

  it("R6-06 forbids env-file loading and rejects Node flags outside the explicit allowlist", () => {
    expect(validateApprovedTddCommand(["node", "--env-file=.env", "--test", "tests/a.test.mjs"])).toEqual({
      ok: false,
      reason: "node_inline_or_code_loading_flag_forbidden",
    });
    expect(validateApprovedTddCommand(["node", "--env-file-if-exists", ".env", "--test", "tests/a.test.mjs"])).toEqual({
      ok: false,
      reason: "node_inline_or_code_loading_flag_forbidden",
    });
    expect(validateApprovedTddCommand(["node", "--test-reporter-destination", "out.txt", "--test", "tests/a.test.mjs"])).toEqual({
      ok: false,
      reason: "node_flag_not_allowed",
    });
    expect(validateApprovedTddCommand(["node", "--conditions=dev", "--test", "tests/a.test.mjs"])).toEqual({
      ok: false,
      reason: "node_flag_not_allowed",
    });
    expect(validateApprovedTddCommand(["node", "--test", "-C", "edge-runtime", "tests/a.test.mjs"])).toEqual({
      ok: false,
      reason: "node_flag_not_allowed",
    });
  });

  it.each([
    [["npm", "test"], "npm"],
    [["npm", "run", "test"], "npm"],
    [["npm", "run", "test:unit"], "npm"],
    [["npm", "run", "typecheck"], "npm"],
    [["npm", "run", "lint"], "npm"],
    [["npm", "run", "check"], "npm"],
    [["vitest"], "vitest"],
    [["node", "tests/foo.test.mjs"], "node"],
    [["node", "tests/regression-ok.mjs"], "node"],
    [["node", "--test", "tests/foo.test.mjs"], "node"],
    [["npx", "--yes", "vitest"], "npx"],
    [["npx", "vitest", "run"], "npx"],
    [["pnpm", "run", "test:unit"], "pnpm"],
    [["yarn", "run", "typecheck"], "yarn"],
    [["go", "test", "./..."], "go"],
    [["cargo", "test"], "cargo"],
    [["dotnet", "test"], "dotnet"],
    [["mvn", "test"], "mvn"],
    [["mvn", "-q", "-Dtest=FooTest", "test"], "mvn"],
    [["gradle", "test"], "gradle"],
    [["gradle", "test", "--tests", "com.example.FooTest"], "gradle"],
  ])("accepts approved test command %j", (argv, executable) => {
    expect(validateApprovedTddCommand(argv)).toEqual({ ok: true, executable });
  });

  it("normalizes bare executable names and Windows command extensions", () => {
    expect(validateApprovedTddCommand(["npm.CMD", "test"])).toEqual({
      ok: true,
      executable: "npm",
    });
    expect(validateApprovedTddCommand(["PYTEST.EXE"])).toEqual({
      ok: true,
      executable: "pytest",
    });
  });

  it.each([
    { argv: ["custom/pytest"] },
    { argv: ["./vitest"] },
    { argv: ["/tmp/fake/pytest", "tests/test_smoke.py"] },
    { argv: ["../bin/npm", "test"] },
    { argv: ["C:\\tools\\npm.CMD", "test"] },
  ])("rejects executable path $argv without an explicit trust entry", ({ argv }) => {
    expect(validateApprovedTddCommand(argv)).toEqual({
      ok: false,
      reason: "executable_path_not_allowed",
    });
  });

  it("allows the Node process executable only through trustedExecutablePaths", () => {
    const argv = [process.execPath, "--test", "tests/foo.test.mjs"];

    expect(validateApprovedTddCommand(argv)).toEqual({
      ok: false,
      reason: "executable_path_not_allowed",
    });
    expect(validateApprovedTddCommand(argv, {
      trustedExecutablePaths: [process.execPath],
    })).toEqual({ ok: true, executable: "node" });
  });

  it.each([
    { argv: [] },
    { argv: ["sh", "-c", "npm test"] },
    { argv: ["bash", "-lc", "vitest"] },
    { argv: ["curl", "https://example.invalid"] },
    { argv: ["python3", "tests/test_smoke.py"] },
    { argv: ["node"] },
    { argv: ["node", "-e", "process.exit(1)"] },
    { argv: ["node", "--require", "./evil.js", "tests/foo.test.mjs"] },
    { argv: ["node", "../escape.js"] },
    { argv: ["node", "/tmp/escape.js"] },
    { argv: ["node", "C:\\tmp\\escape.js"] },
    { argv: ["npm", "run", "build"] },
    { argv: ["npm", "run", "latest"] },
    { argv: ["npm", "run", "contest"] },
    { argv: ["npm", "run", "attest"] },
    { argv: ["npx", "eslint"] },
    { argv: ["npx", "tsx", "-e", "process.exit(1)"] },
    { argv: ["npx", "tsc"] },
    { argv: ["npm", "exec", "tsx"] },
    { argv: ["pnpm", "dlx", "tsx"] },
    { argv: ["go", "build"] },
    { argv: ["go", "test", "-exec", "sh"] },
    { argv: ["cargo", "run"] },
    { argv: ["dotnet", "build"] },
    { argv: ["mvn", "exec:java"] },
    { argv: ["mvn", "clean", "test"] },
    { argv: ["gradle", "run"] },
    { argv: ["gradle", "build"] },
    { argv: ["gradle", "test", "build"] },
    { argv: ["ctest", "--test-command", "sh"] },
  ])("rejects unsafe or non-test command $argv", ({ argv }) => {
    expect(validateApprovedTddCommand(argv).ok).toBe(false);
  });

  it("rejects NUL bytes in every argument", () => {
    expect(validateApprovedTddCommand(["vitest", "safe", "bad\0arg"]).ok).toBe(false);
  });

  it.each([
    { argv: ["npm", "test", "--", "--eval", "process.exit(0)"] },
    { argv: ["pnpm", "--script-shell", "/bin/sh", "test"] },
    { argv: ["pytest", "-o", "addopts=--import-mode=importlib"] },
    { argv: ["pytest", "--import-mode", "importlib"] },
    { argv: ["vitest", "--require", "./setup.cjs"] },
    { argv: ["npx", "--yes", "vitest", "--config", "/tmp/vitest.config.ts"] },
    { argv: ["npx", "vitest", "-c", "/tmp/vitest.config.ts"] },
    { argv: ["npx", "vitest", "--require", "./evil.cjs"] },
    { argv: ["npx", "-c", "echo unsafe", "vitest"] },
    { argv: ["npx", "--package", "tsx", "vitest"] },
    { argv: ["npx", "vitest", "--node-options=--version"] },
    { argv: ["npx", "jest", "--package", "fixture"] },
    { argv: ["npx", "jest", "--package=fixture"] },
    { argv: ["npx", "-p=fixture", "vitest"] },
    { argv: ["npm", "exec", "vitest", "--", "-e", "process.exit(1)"] },
    { argv: ["npm", "test", "--", "--config", "/tmp/vitest.config.ts"] },
    { argv: ["vitest", "--config=../vitest.config.ts"] },
    { argv: ["jest", "--config", "/tmp/jest.config.js"] },
    { argv: ["mocha", "--setupFiles", "\\tmp\\setup.js"] },
    { argv: ["mvn", "-Dexec.mainClass=example.Evil", "test"] },
    { argv: ["mvn", "-f", "evil-pom.xml", "test"] },
    { argv: ["gradle", "--init-script", "evil.gradle", "test"] },
    { argv: ["gradle", "--init-script=evil.gradle", "test"] },
    { argv: ["gradle", "--project-dir", "other", "test"] },
    { argv: ["gradle", "test", "-p=project"] },
    { argv: ["gradle", "test", "--project-dir=project"] },
    { argv: ["ctest", "--build-and-test", "src", "build"] },
    { argv: ["ctest", "-S", "evil.cmake"] },
    { argv: ["pytest", "--basetemp", "/tmp/pytest-evil"] },
    { argv: ["pytest", "--pyargs", "evil.package"] },
    { argv: ["cargo", "test", "--config", "build.rustc-wrapper='evil'"] },
  ])("rejects dangerous runner control flag in $argv", ({ argv }) => {
    expect(validateApprovedTddCommand(argv).ok).toBe(false);
  });

  it.each([
    { argv: ["npm", "test", "--", "--token", "abc123"] },
    { argv: ["npm", "test", "--", "--token=abc123"] },
    { argv: ["npm", "test", "--", "password=hunter2"] },
    { argv: ["npm", "test", "--", "sk-abcdefgh"] },
  ])("rejects an inline secret in approved command $argv", ({ argv }) => {
    expect(validateApprovedTddCommand(argv)).toEqual({
      ok: false,
      reason: "inline_secret_in_command",
    });
  });
});

describe("TDD promise checks validated against the executable contract", () => {
  it("derives approved fail-first checks from all must-fail promises", () => {
    const contract = [makePromise("data-schema"), makePromise("api-rpc")];

    const result = validatePromiseChecksAgainstContract(contract);

    if (!result.ok) {
      throw new Error("Expected contract-derived checks to be valid: " + result.reason);
    }
    expect(result.checks).toEqual([
      {
        promiseId: "data-schema",
        label: "data-schema",
        argv: ["npm", "test", "--", "data-schema"],
        timeoutMs: 15000,
      },
      {
        promiseId: "api-rpc",
        label: "api-rpc",
        argv: ["npm", "test", "--", "api-rpc"],
        timeoutMs: 15000,
      },
    ]);
  });

  it("fails closed when the contract has no must-fail promises", () => {
    const result = validatePromiseChecksAgainstContract([
      makePromise("data-schema", { mustFailBeforeWork: false }),
    ]);

    expect(result).toEqual({ ok: false, reason: "validation_contract_missing_must_fail_promises" });
  });

  it("rejects missing, duplicate, and unknown supplied promise checks", () => {
    const contract = [makePromise("data-schema"), makePromise("api-rpc")];
    const first = makeTddCommandSpec(contract[0] as ValidationPromise);
    const second = makeTddCommandSpec(contract[1] as ValidationPromise);

    expect(validatePromiseChecksAgainstContract(contract, [first])).toEqual({
      ok: false,
      reason: "missing_tdd_promise_ids:api-rpc",
    });
    expect(validatePromiseChecksAgainstContract(contract, [first, first, second])).toEqual({
      ok: false,
      reason: "duplicate_tdd_promise_ids:data-schema",
    });
    expect(validatePromiseChecksAgainstContract(contract, [
      first,
      second,
      makeTddCommandSpec(contract[0] as ValidationPromise, {
        promiseId: "unknown-promise",
        label: "unknown-promise",
      }),
    ])).toEqual({
      ok: false,
      reason: "unknown_tdd_promise_ids:unknown-promise",
    });
  });

  it("rejects command overrides even when the replacement command is safe", () => {
    const contract = [makePromise("data-schema"), makePromise("api-rpc")];
    const first = makeTddCommandSpec(contract[0] as ValidationPromise);
    const overridden = makeTddCommandSpec(contract[1] as ValidationPromise, {
      argv: ["vitest", "run", "tests/api-rpc.test.ts"],
    });

    expect(validatePromiseChecksAgainstContract(contract, [first, overridden])).toEqual({
      ok: false,
      reason: "tdd_command_contract_mismatch:api-rpc",
    });
  });

  it("rejects contract commands outside the approved executable boundary", () => {
    const result = validatePromiseChecksAgainstContract([
      makePromise("data-schema", { checkCommand: "sh", checkArgv: ["-c", "exit 1"] }),
    ]);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain("invalid_tdd_command:data-schema");
    }
  });

  it("copies contract-owned cwdRelative onto derived checks", () => {
    const result = validatePromiseChecksAgainstContract([
      makePromise("data-schema", { cwdRelative: "packages/api" }),
    ]);

    expect(result).toEqual({
      ok: true,
      checks: [
        {
          promiseId: "data-schema",
          label: "data-schema",
          argv: ["npm", "test", "--", "data-schema"],
          cwdRelative: "packages/api",
          timeoutMs: 15000,
        },
      ],
    });
  });

  it("rejects caller-supplied cwdRelative mismatches", () => {
    const contract = [makePromise("data-schema", { cwdRelative: "packages/api" })];
    const supplied = makeTddCommandSpec(contract[0] as ValidationPromise, {
      cwdRelative: "packages/other",
    });

    expect(validatePromiseChecksAgainstContract(contract, [supplied])).toEqual({
      ok: false,
      reason: "cwd_relative_mismatch: data-schema",
    });
  });

  it("accepts matching caller-supplied cwdRelative values", () => {
    const contract = [makePromise("data-schema", { cwdRelative: "packages/api" })];
    const supplied = makeTddCommandSpec(contract[0] as ValidationPromise, {
      cwdRelative: "packages/api",
    });

    expect(validatePromiseChecksAgainstContract(contract, [supplied]).ok).toBe(true);
  });

  it("forwards trusted executable paths to contract command validation", () => {
    const contract = [
      makePromise("data-schema", {
        checkCommand: process.execPath,
        checkArgv: ["--test", "tests/data-schema.test.mjs"],
      }),
    ];

    expect(validatePromiseChecksAgainstContract(contract).ok).toBe(false);
    expect(validatePromiseChecksAgainstContract(contract, undefined, {
      trustedExecutablePaths: [process.execPath],
    }).ok).toBe(true);
  });
});

describe("TDD fail-first git environment classification", () => {
  it("returns runner_error when the base commit is unverified", () => {
    const result = classifyTddFailFirstResult({
      baseCommitSha: VALID_COMMIT_SHA,
      baseCommitVerified: false,
      promiseChecks: [makePromiseCheck({ exitCode: 1 })],
      regressionChecks: [makeRegressionCheck()],
    });

    expect(result.status).toBe("runner_error");
    expect(result.failureReasons).toContain("base_commit_unverified");
    expect(result.baseCommitVerified).toBe(false);
  });

  it("returns runner_error when the working tree is dirty", () => {
    const result = classifyTddFailFirstResult({
      baseCommitSha: VALID_COMMIT_SHA,
      workingTreeClean: false,
      promiseChecks: [makePromiseCheck({ exitCode: 1 })],
      regressionChecks: [makeRegressionCheck()],
    });

    expect(result.status).toBe("runner_error");
    expect(result.failureReasons).toContain("working_tree_dirty");
    expect(result.workingTreeClean).toBe(false);
  });

  it("returns runner_error when clean git is required but HEAD is missing", () => {
    const result = classifyTddFailFirstResult({
      baseCommitSha: "no-git-head",
      requireCleanGit: true,
      promiseChecks: [makePromiseCheck({ exitCode: 1 })],
      regressionChecks: [makeRegressionCheck()],
    });

    expect(result.status).toBe("runner_error");
    expect(result.failureReasons).toContain("missing_git_head");
  });

  it("preserves red classification when git metadata is verified and clean", () => {
    const result = classifyTddFailFirstResult({
      baseCommitSha: VALID_COMMIT_SHA,
      baseCommitVerified: true,
      workingTreeClean: true,
      requireCleanGit: true,
      postRunClean: true,
      promiseChecks: [makePromiseCheck({ exitCode: 1 })],
      regressionChecks: [makeRegressionCheck()],
    });

    expect(result.status).toBe("red_confirmed");
    expect(result.baseCommitVerified).toBe(true);
    expect(result.workingTreeClean).toBe(true);
    expect(result.postRunClean).toBe(true);
  });

  it("returns runner_error when the post-run working tree is dirty", () => {
    const result = classifyTddFailFirstResult({
      baseCommitSha: VALID_COMMIT_SHA,
      postRunClean: false,
      promiseChecks: [makePromiseCheck({ exitCode: 1 })],
      regressionChecks: [makeRegressionCheck()],
    });

    expect(result.status).toBe("runner_error");
    expect(result.failureReasons).toContain("post_run_working_tree_dirty");
    expect(result.postRunClean).toBe(false);
  });

  it("returns runner_error instead of red_confirmed for an explicit runner failure reason", () => {
    const result = classifyTddFailFirstResult({
      baseCommitSha: VALID_COMMIT_SHA,
      promiseChecks: [makePromiseCheck({
        exitCode: 1,
        runnerFailureReason: "module_not_found",
      })],
      regressionChecks: [makeRegressionCheck()],
    });

    expect(result.status).toBe("runner_error");
    expect(result.status).not.toBe("red_confirmed");
    expect(result.failureReasons).toContain("module_not_found");
    expect(result.summary).toContain("data-schema (module_not_found)");
  });

  it("returns runner_error for an explicit regression runner failure reason", () => {
    const result = classifyTddFailFirstResult({
      baseCommitSha: VALID_COMMIT_SHA,
      promiseChecks: [makePromiseCheck({ exitCode: 1 })],
      regressionChecks: [makeRegressionCheck({
        exitCode: 0,
        runnerFailureReason: "runner_crashed",
      })],
    });

    expect(result.status).toBe("runner_error");
    expect(result.failureReasons).toContain("runner_crashed");
  });
});

describe("authoritative TDD receipt evidence verification", () => {
  const expectedPromises = [makePromise("data-schema")];
  const expectedRegressionChecks: TddCommandSpec[] = [{
    label: "typecheck",
    argv: ["npm", "run", "typecheck"],
    timeoutMs: 15000,
  }];

  function verifyReceipt(
    receipt: TddFailFirstHostOutput,
    overrides: Partial<Parameters<typeof verifyTddReceiptEvidence>[0]> = {},
  ): ReturnType<typeof verifyTddReceiptEvidence> {
    return verifyTddReceiptEvidence({
      receipt,
      expectedPromises,
      expectedRegressionChecks,
      pinnedBaselineCommitSha: VALID_COMMIT_SHA,
      requireCleanGit: true,
      ...overrides,
    });
  }

  it("accepts a complete failing receipt only after recomputing the evidence", () => {
    const result = verifyReceipt(makeTddReceipt());

    expect(result).toEqual({
      status: "red_confirmed",
      validForRedUnlock: true,
      failureReasons: [],
    });
  });

  it("rejects a spoofed red receipt with empty promise evidence", () => {
    const result = verifyReceipt(makeTddReceipt({ promiseChecks: [] }));

    expect(result.status).toBe("runner_error");
    expect(result.validForRedUnlock).toBe(false);
    expect(result.failureReasons).toContain("tdd_receipt_evidence_invalid");
  });

  it("rejects a spoofed red receipt missing a required promise", () => {
    const result = verifyReceipt(makeTddReceipt({
      promiseChecks: [makePromiseCheck({ promiseId: "api-rpc", exitCode: 1 })],
    }));

    expect(result.status).toBe("runner_error");
    expect(result.validForRedUnlock).toBe(false);
    expect(result.failureReasons).toContain("tdd_receipt_evidence_invalid");
  });

  it("R8-02 treats exact argv as authoritative over display command formatting", () => {
    const displayOnlyDifference = verifyReceipt(makeTddReceipt({
      promiseChecks: [makePromiseCheck({ command: "npm  test  --  data-schema", exitCode: 1 })],
    }));
    expect(displayOnlyDifference.validForRedUnlock).toBe(true);

    const differentArgv = verifyReceipt(makeTddReceipt({
      promiseChecks: [makePromiseCheck({
        command: "npm test -- data-schema",
        argv: ["npm", "test", "--", "other"],
        exitCode: 1,
      })],
    }));
    expect(differentArgv.status).toBe("runner_error");
    expect(differentArgv.validForRedUnlock).toBe(false);
    expect(differentArgv.failureReasons).toContain("tdd_receipt_evidence_invalid");
  });

  it("B01 rejects boundary-shifted or missing promise argv evidence", () => {
    const promise = makePromise("data-schema", {
      checkCommand: "node",
      checkArgv: ["a b"],
    });
    const matching = verifyReceipt(makeTddReceipt({
      promiseChecks: [makePromiseCheck({
        command: "node a b",
        argv: ["node", "a b"],
        exitCode: 1,
      })],
    }), { expectedPromises: [promise] });
    expect(matching.validForRedUnlock).toBe(true);

    for (const promiseCheck of [
      makePromiseCheck({ command: "node a b", argv: ["node", "a", "b"], exitCode: 1 }),
      makePromiseCheck({ command: "node a b", exitCode: 1 }),
    ]) {
      const result = verifyReceipt(makeTddReceipt({ promiseChecks: [promiseCheck] }), {
        expectedPromises: [promise],
      });
      expect(result.status).toBe("runner_error");
      expect(result.validForRedUnlock).toBe(false);
      expect(result.failureReasons).toContain("tdd_receipt_evidence_invalid");
    }
  });

  it("B01 rejects duplicated regression evidence and boundary-shifted regression argv", () => {
    const firstSpec: TddCommandSpec = {
      label: "first",
      argv: ["node", "a b"],
      timeoutMs: 15000,
    };
    const secondSpec: TddCommandSpec = {
      label: "second",
      argv: ["npm", "run", "typecheck"],
      timeoutMs: 15000,
    };
    const firstActual = makeRegressionCheck({
      label: "first",
      command: "node a b",
      argv: ["node", "a b"],
      exitCode: 0,
    });
    const secondActual = makeRegressionCheck({
      label: "second",
      command: "npm run typecheck",
      argv: ["npm", "run", "typecheck"],
      exitCode: 0,
    });
    const valid = verifyReceipt(makeTddReceipt({
      regressionChecks: [firstActual, secondActual],
    }), { expectedRegressionChecks: [firstSpec, secondSpec] });
    expect(valid.validForRedUnlock).toBe(true);

    for (const regressionChecks of [
      [firstActual, firstActual],
      [
        makeRegressionCheck({
          label: "first",
          command: "node a b",
          argv: ["node", "a", "b"],
          exitCode: 0,
        }),
        secondActual,
      ],
    ]) {
      const result = verifyReceipt(makeTddReceipt({ regressionChecks }), {
        expectedRegressionChecks: [firstSpec, secondSpec],
      });
      expect(result.status).toBe("runner_error");
      expect(result.validForRedUnlock).toBe(false);
      expect(result.failureReasons).toContain("tdd_receipt_evidence_invalid");
    }
  });

  it("R8-02 rejects promise or regression evidence with missing argv", () => {
    const missingPromiseArgv = verifyReceipt(makeTddReceipt({
      promiseChecks: [makePromiseCheck({ argv: undefined, exitCode: 1 })],
    }));
    const missingRegressionArgv = verifyReceipt(makeTddReceipt({
      regressionChecks: [makeRegressionCheck({ argv: undefined, exitCode: 0 })],
    }));

    for (const result of [missingPromiseArgv, missingRegressionArgv]) {
      expect(result.status).toBe("runner_error");
      expect(result.validForRedUnlock).toBe(false);
      expect(result.failureReasons).toContain("tdd_receipt_evidence_invalid");
    }
  });

  it("R8-02 fails closed when required regression metadata is absent", () => {
    const result = verifyReceipt(makeTddReceipt(), {
      expectedRegressionChecks: undefined,
      requireExpectedRegressionChecks: true,
    });

    expect(result.status).toBe("runner_error");
    expect(result.validForRedUnlock).toBe(false);
    expect(result.failureReasons).toContain("tdd_receipt_evidence_invalid");
  });

  it("R8-02 rejects replayed receipts from a stale attempt sequence", () => {
    const stale = verifyReceipt(makeTddReceipt({ attemptSeq: 1 }), {
      expectedAttemptSeq: 2,
    });
    expect(stale.status).toBe("runner_error");
    expect(stale.validForRedUnlock).toBe(false);
    expect(stale.failureReasons).toContain("stale_tdd_attempt");

    const current = verifyReceipt(makeTddReceipt({ attemptSeq: 2 }), {
      expectedAttemptSeq: 2,
    });
    expect(current.validForRedUnlock).toBe(true);
  });

  it("R6-01 rejects injected extra promise and regression evidence", () => {
    const extraPromise = verifyReceipt(makeTddReceipt({
      promiseChecks: [
        makePromiseCheck({ exitCode: 1 }),
        makePromiseCheck({ promiseId: "api-rpc", command: "npm test -- api-rpc", exitCode: 1 }),
      ],
    }));
    const extraRegression = verifyReceipt(makeTddReceipt({
      regressionChecks: [
        makeRegressionCheck({ exitCode: 0 }),
        makeRegressionCheck({ label: "extra", command: "npm run extra", exitCode: 0 }),
      ],
    }));
    const unexpectedRegressionWhenNoneConfigured = verifyReceipt(makeTddReceipt(), {
      expectedRegressionChecks: [],
    });

    for (const result of [extraPromise, extraRegression, unexpectedRegressionWhenNoneConfigured]) {
      expect(result.status).toBe("runner_error");
      expect(result.validForRedUnlock).toBe(false);
      expect(result.failureReasons).toContain("tdd_receipt_evidence_invalid");
    }
  });

  it("rejects duplicate promise evidence even when every required ID is present", () => {
    const result = verifyReceipt(makeTddReceipt({
      promiseChecks: [
        makePromiseCheck({ exitCode: 1 }),
        makePromiseCheck({ exitCode: 1 }),
      ],
    }));

    expect(result.status).toBe("runner_error");
    expect(result.failureReasons).toContain("tdd_receipt_evidence_invalid");
  });

  it("classifies a passing must-fail promise as a green violation", () => {
    const result = verifyReceipt(makeTddReceipt({
      promiseChecks: [makePromiseCheck({ exitCode: 0 })],
    }));

    expect(result.status).toBe("green_violation");
    expect(result.validForRedUnlock).toBe(false);
  });

  it("rejects baseline mismatch, missing pinned baselines, and incomplete regression evidence", () => {
    expect(verifyReceipt(makeTddReceipt(), {
      pinnedBaselineCommitSha: PINNED_COMMIT_SHA,
    }).failureReasons).toContain("tdd_baseline_commit_mismatch");
    expect(verifyReceipt(makeTddReceipt(), {
      pinnedBaselineCommitSha: null,
    }).failureReasons).toContain("spec_baseline_commit_missing");
    expect(verifyReceipt(makeTddReceipt({ regressionChecks: [] })).failureReasons)
      .toContain("tdd_receipt_evidence_invalid");
  });

  it("preserves a transport root cause while forcing runner_error", () => {
    const result = verifyReceipt(makeTddReceipt({
      failureReasons: ["runner_output_truncated", "host_transport_error"],
    }));

    expect(result.status).toBe("runner_error");
    expect(result.validForRedUnlock).toBe(false);
    expect(result.failureReasons[0]).toBe("host_transport_error");
  });
});

describe("strict council participant validation", () => {
  const labelMap = {
    "Response A": "anthropic/repeated-model",
    "Response B": "openai/openai-proposer-1",
  };

  it("matches exact proposer and critic identities with deterministic sample indexes", () => {
    const config = makeParticipantCouncilConfig();
    const repeatedProposer = config.layers[0]?.[0];
    if (repeatedProposer === undefined) {
      throw new Error("Expected a configured proposer.");
    }
    repeatedProposer.model = "repeated-model";
    repeatedProposer.providerGroup = "anthropic";
    repeatedProposer.samples = 2;
    const proposals = [
      makeProposal("repeated-model", "anthropic", 0),
      makeProposal("repeated-model", "anthropic", 1),
    ];

    const result = validateCouncilParticipants({
      config,
      proposals,
      critiques: [makeCritique(["Response A", "Response B"])],
      labelMap,
    });

    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.matchedProposers.map(match => match.sampleIndex)).toEqual([0, 1]);
    expect(result.matchedProposers.every(match => match.component.model === "repeated-model")).toBe(true);
    expect(result.matchedCritics).toHaveLength(1);
  });

  it("assigns distinct componentIndex values to identical components in different positions", () => {
    const config = makeParticipantCouncilConfig();
    const firstProposer = config.layers[0]?.[0];
    if (firstProposer === undefined) {
      throw new Error("Expected a configured proposer.");
    }
    firstProposer.model = "repeated-model";
    firstProposer.providerGroup = "anthropic";
    firstProposer.samples = 1;
    config.layers.push([{ ...firstProposer }]);

    const result = validateCouncilParticipants({
      config,
      proposals: [
        makeProposal("repeated-model", "anthropic", 0),
        makeProposal("repeated-model", "anthropic", 1),
      ],
      critiques: [makeCritique(["Response A", "Response B"])],
      labelMap,
    });

    expect(result.valid).toBe(true);
    expect(result.matchedProposers.map(match => match.sampleIndex)).toEqual([0, 0]);
    expect(result.matchedProposers.map(match => match.componentIndex)).toEqual([0, 7]);
    expect(result.matchedProposers[0]?.componentIndex).not.toBe(result.matchedProposers[1]?.componentIndex);
  });

  it("rejects an undeclared proposer model without positional fallback", () => {
    const result = validateCouncilParticipants({
      config: makeParticipantCouncilConfig(),
      proposals: [makeProposal("rogue-model", "anthropic", 0)],
      critiques: [makeCritique(["Response A"])],
      labelMap,
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain("undeclared_proposer_model:anthropic/rogue-model");
    expect(result.matchedProposers).toEqual([]);
  });

  it("rejects proposer capacity overflow", () => {
    const config = makeParticipantCouncilConfig();
    const firstProposer = config.layers[0]?.[0];
    if (firstProposer === undefined) {
      throw new Error("Expected a configured proposer.");
    }
    const proposals = [
      makeProposal(firstProposer.model, firstProposer.providerGroup, 0),
      makeProposal(firstProposer.model, firstProposer.providerGroup, 1),
    ];

    const result = validateCouncilParticipants({
      config,
      proposals,
      critiques: [makeCritique(["Response A"])],
      labelMap,
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      "proposer_capacity_exceeded:" + firstProposer.providerGroup + "/" + firstProposer.model,
    );
  });

  it("rejects undeclared and extra critic models", () => {
    const undeclared = validateCouncilParticipants({
      config: makeParticipantCouncilConfig(),
      proposals: [],
      critiques: [{
        ...makeCritique(["Response A"]),
        criticModelId: "rogue-critic",
      }],
      labelMap,
    });
    const extra = validateCouncilParticipants({
      config: makeParticipantCouncilConfig(),
      proposals: [],
      critiques: [makeCritique(["Response A"]), makeCritique(["Response A"])],
      labelMap,
    });

    expect(undeclared.valid).toBe(false);
    expect(undeclared.errors).toContain("undeclared_critic_model:google/rogue-critic");
    expect(undeclared.errors).toContain("missing_required_critic:google/critic-model");
    expect(extra.valid).toBe(false);
    expect(extra.errors).toContain("critic_capacity_exceeded:google/critic-model");
  });

  it("rejects unknown and duplicate labels in critic rankings", () => {
    const unknown = validateCouncilParticipants({
      config: makeParticipantCouncilConfig(),
      proposals: [],
      critiques: [makeCritique(["Response Z"])],
      labelMap,
    });
    const duplicate = validateCouncilParticipants({
      config: makeParticipantCouncilConfig(),
      proposals: [],
      critiques: [makeCritique(["Response A", "Response A"])],
      labelMap,
    });

    expect(unknown.valid).toBe(false);
    expect(unknown.errors).toContain("unknown_ranking_label:google/critic-model:Response Z");
    expect(duplicate.valid).toBe(false);
    expect(duplicate.errors).toContain("duplicate_ranking_label:google/critic-model:Response A");
  });
});

describe("G4 validation-contract ownership hardening", () => {
  it("rejects an empty DAG", () => {
    const verdict = evaluatePlanCriticG4(makeCriticInput({
      dagNodeIds: [],
      nodePromiseMap: {},
    }));

    expect(verdict.verdict).toBe("rejected");
    expect(verdict.blockingReasons).toContain("empty_dag");
  });

  it("rejects validation promises with no owning DAG node", () => {
    const verdict = evaluatePlanCriticG4(makeCriticInput({
      nodePromiseMap: {
        "node-data": ["data-schema", "api-rpc"],
        "node-api": ["behavior-flow", "ui-screen"],
      },
    }));

    expect(verdict.verdict).toBe("rejected");
    expect(verdict.blockingReasons).toContain("unmapped_spec_promises: ops-hardening");
  });

  it("rejects nodePromiseMap entries for unknown DAG nodes", () => {
    const verdict = evaluatePlanCriticG4(makeCriticInput({
      nodePromiseMap: {
        "node-data": ["data-schema", "api-rpc"],
        "node-api": ["behavior-flow", "ui-screen", "ops-hardening"],
        "node-unknown": ["data-schema"],
      },
    }));

    expect(verdict.verdict).toBe("rejected");
    expect(verdict.blockingReasons).toContain("unknown_dag_nodes: node-unknown");
  });

  it("detects validation contract tampering while ignoring promise order", () => {
    const persisted = makeSynthesis().validationContract;
    const reordered = [...persisted].reverse();
    const tampered = persisted.map((promise, index) => index === 0
      ? { ...promise, checkCommand: "vitest" }
      : promise);

    expect(assertValidationContractMatches(persisted, reordered)).toEqual({ ok: true });
    expect(assertValidationContractMatches(persisted, tampered)).toEqual({
      ok: false,
      reason: "validation_contract_mismatch",
    });
  });

  it("detects validation contract cwdRelative tampering", () => {
    const persisted = makeSynthesis().validationContract.map((promise, index) => index === 0
      ? { ...promise, cwdRelative: "packages/api" }
      : promise);
    const tampered = persisted.map((promise, index) => index === 0
      ? { ...promise, cwdRelative: "packages/other" }
      : promise);

    expect(assertValidationContractMatches(persisted, tampered)).toEqual({
      ok: false,
      reason: "validation_contract_mismatch",
    });
  });
});

describe("hardened TDD contract schema bounds", () => {
  function makeSchemaCommand(label: string): TddCommandSpec {
    return {
      label,
      argv: ["npm", "test"],
      timeoutMs: 15000,
    };
  }

  it("caps host promise and regression checks at fifty entries", () => {
    const baseInput = {
      workspaceRoot: "workspace",
      regressionChecks: [] as TddCommandSpec[],
    };

    expect(tddFailFirstHostInputSchema.safeParse({
      ...baseInput,
      promiseChecks: Array.from({ length: 50 }, (_, index) => makeSchemaCommand("promise-" + String(index))),
    }).success).toBe(true);
    expect(tddFailFirstHostInputSchema.safeParse({
      ...baseInput,
      promiseChecks: Array.from({ length: 51 }, (_, index) => makeSchemaCommand("promise-" + String(index))),
    }).success).toBe(false);
    expect(tddFailFirstHostInputSchema.safeParse({
      ...baseInput,
      promiseChecks: [makeSchemaCommand("promise")],
      regressionChecks: Array.from({ length: 51 }, (_, index) => makeSchemaCommand("regression-" + String(index))),
    }).success).toBe(false);
  });

  it("caps RPC TDD checks and accepts optional git execution constraints", () => {
    const baseInput = {
      runId: "run-1",
      workspaceRoot: "workspace",
      routeKind: "feature" as const,
    };

    expect(specVerifyTddLockInputSchema.safeParse({
      ...baseInput,
      promiseChecks: Array.from({ length: 51 }, (_, index) => makeSchemaCommand("promise-" + String(index))),
    }).success).toBe(false);

    const parsed = specVerifyTddLockInputSchema.parse({
      ...baseInput,
      promiseChecks: [makeSchemaCommand("promise")],
      regressionChecks: [],
      expectedBaseCommitSha: VALID_COMMIT_SHA,
      requireCleanGit: true,
      totalTimeoutMs: 60000,
    });
    expect(parsed).toMatchObject({
      expectedBaseCommitSha: VALID_COMMIT_SHA,
      requireCleanGit: true,
      totalTimeoutMs: 60000,
    });
    expect(specVerifyTddLockInputSchema.safeParse({
      ...baseInput,
      expectedBaseCommitSha: "not-a-commit",
    }).success).toBe(false);
  });

  it("accepts only 40- or 64-character hex git commit SHAs", () => {
    expect(gitCommitShaSchema.safeParse(VALID_COMMIT_SHA).success).toBe(true);
    expect(gitCommitShaSchema.safeParse(VALID_COMMIT_SHA_64).success).toBe(true);
    expect(isValidGitCommitSha(VALID_COMMIT_SHA)).toBe(true);
    expect(isValidGitCommitSha(VALID_COMMIT_SHA_64)).toBe(true);
    expect(gitCommitShaSchema.safeParse("not-a-commit").success).toBe(false);
    expect(gitCommitShaSchema.safeParse("abc123").success).toBe(false);
    expect(isValidGitCommitSha("not-a-commit")).toBe(false);
    expect(isValidGitCommitSha(null)).toBe(false);
  });

  it("rejects malformed commit SHAs in host input and output contracts", () => {
    expect(tddFailFirstHostInputSchema.safeParse({
      workspaceRoot: "workspace",
      promiseChecks: [makeSchemaCommand("promise")],
      regressionChecks: [],
      expectedBaseCommitSha: "not-a-commit",
    }).success).toBe(false);
    expect(tddFailFirstHostOutputSchema.safeParse(makeTddReceipt()).success).toBe(true);
    expect(tddFailFirstHostOutputSchema.safeParse(makeTddReceipt({
      baseCommitSha: "not-a-commit",
    })).success).toBe(false);
    expect(writeSpecArtifactsHostOutputSchema.safeParse({
      specPath: ".orchestrator/spec.md",
      specSha256: "a".repeat(64),
      writtenAdrPaths: [],
      baseCommitSha: VALID_COMMIT_SHA,
    }).success).toBe(true);
    expect(writeSpecArtifactsHostOutputSchema.safeParse({
      specPath: ".orchestrator/spec.md",
      specSha256: "a".repeat(64),
      writtenAdrPaths: [],
      baseCommitSha: "not-a-commit",
    }).success).toBe(false);
  });

  it("fails classification closed when clean git is required and the SHA is malformed or empty", () => {
    for (const baseCommitSha of ["not-a-commit", ""]) {
      const result = classifyTddFailFirstResult({
        baseCommitSha,
        requireCleanGit: true,
        promiseChecks: [makePromiseCheck({ exitCode: 1 })],
        regressionChecks: [makeRegressionCheck()],
      });

      expect(result.status).toBe("runner_error");
      expect(result.failureReasons).toContain("missing_git_head");
    }
  });

  it("accepts backward-compatible latest-stage and totals artifact fields", () => {
    expect(specGetRunArtifactsOutputSchema.safeParse({
      runId: "run-1",
      sessions: [],
      latestCouncilSessions: [],
      latestSpec: null,
      specs: [],
      forks: [],
      latestFork: null,
      totals: { sessions: 0, specs: 0, forks: 0 },
      prefixCacheStats: {
        totalEntries: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
      },
    }).success).toBe(true);
  });
});

describe("Agentproof review-gate regression coverage", () => {
  it("keeps Review_gate optional for research-only graphs", () => {
    const result = verifyDagPolicyDfa({
      routeKind: "research",
      nodes: [makeNode("root", { tracer: true, requiredGates: [] })],
      tddLockStatus: "pending",
      criticVerdict: "pending",
      phase: "planning",
    });

    expect(result).toEqual({ passed: true, checkedNodeCount: 1, violations: [] });
  });

  it("reports only the executable node missing Review_gate", () => {
    const result = verifyDagPolicyDfa({
      routeKind: "fix",
      nodes: [
        makeNode("root", { tracer: true, requiredGates: ["Review_gate"] }),
        makeNode("child", { dependsOn: ["root"], requiredGates: [] }),
      ],
      tddLockStatus: "pending",
      criticVerdict: "pending",
      phase: "planning",
    });

    expect(result.passed).toBe(false);
    expect(result.violations.filter(violation => violation.code === "missing_review_gate")).toEqual([
      expect.objectContaining({ nodeId: "child" }),
    ]);
  });
});
