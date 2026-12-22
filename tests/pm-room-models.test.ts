import { describe, expect, it } from "vitest";
import {
  APPETITE_PRESET_DEFAULTS,
  BRIEF_AUTHORITY_KEYS,
  WORLD_MODEL_PATHS,
  analyzeBrownfieldGrounding,
  buildDagRunHandoffFromBrief,
  buildGreenfieldWorldModelSeed,
  classifyProjectMode,
  computeDiscoveryBriefSha,
  evaluateDiscoveryGateG1,
  parseAdrSummary,
  parseInFlightMarkdown,
  parseProductMapMarkdown,
  renderDiscoveryBriefMarkdown,
  renderHtmlScreenSketch,
  renderInFlightMarkdown,
  renderProductMapMarkdown,
  stripBriefAuthorityFields,
  validateAbcBrainstorm,
  type InFlightWorkEntry,
} from "@/src/modules/pm-room";
import { parseWikiMarkdownPage } from "@/src/modules/memory-hub";
import type {
  AbcOption,
  AbcOptionId,
  DiscoveryBriefCore,
  WorldModelSnapshot,
} from "@/src/contracts/pm-schemas";

const NO_GOS = ["Do not touch billing internals."];

function makeOption(id: AbcOptionId, overrides: Partial<AbcOption> = {}): AbcOption {
  return {
    id,
    title: "Option " + id,
    summary: "Summary for option " + id,
    recommended: id === "A",
    estimatedMinutes: 30,
    estimatedWaves: 1,
    riskTier: "low",
    touchedPaths: ["src/feature.ts"],
    tradeOffs: ["Keeps the first slice narrow."],
    ...overrides,
  };
}

function makeBrief(overrides: Partial<DiscoveryBriefCore> = {}): DiscoveryBriefCore {
  return {
    title: "Add invoice recovery",
    problemStatement: "Merchants cannot recover failed invoices without support intervention.",
    mode: "brownfield",
    routeKind: "feature",
    appetite: APPETITE_PRESET_DEFAULTS.medium,
    noGos: NO_GOS,
    options: [
      makeOption("A"),
      makeOption("B", {
        recommended: false,
        estimatedMinutes: 45,
        estimatedWaves: 2,
      }),
    ],
    selectedOptionId: "A",
    rollbackStrategy: "Revert the isolated recovery slice and restore the prior invoice flow.",
    touchesUi: false,
    sketchRelPath: null,
    walkingSkeletonRequired: false,
    targetPaths: ["src/billing/recovery.ts"],
    ...overrides,
  };
}

function ownerApprovalFor(brief: DiscoveryBriefCore): { approvedByOwner: boolean; approvedBriefSha: string } {
  return {
    approvedByOwner: true,
    approvedBriefSha: computeDiscoveryBriefSha(brief),
  };
}

function makeWorldModel(overrides: Partial<WorldModelSnapshot> = {}): WorldModelSnapshot {
  return {
    projectId: "project-alpha",
    workspaceRoot: null,
    hostId: null,
    initialized: true,
    productMapMarkdown: renderProductMapMarkdown({
      projectId: "project-alpha",
      productTitle: "InvoiceOps",
      features: [{ featureId: "FEAT-BILLING", title: "Billing invoice recovery" }],
      noGos: NO_GOS,
      nowMs: 100,
    }),
    architectureMarkdown: "",
    inFlightMarkdown: renderInFlightMarkdown([], { projectId: "project-alpha", nowMs: 100 }),
    adrSummaries: [],
    featureIds: [],
    noGos: [],
    slopFreeZonePatterns: [],
    syncedAt: 100,
    ...overrides,
  };
}

describe("pm-room world model markdown", () => {
  it("parses feature headings, feature bullets, and No-Gos from a product map", () => {
    const parsed = parseProductMapMarkdown([
      "# Product Map",
      "",
      "## Features",
      "",
      "### [FEAT-001] Owner dashboard",
      "",
      "### FEAT-002: Billing recovery",
      "",
      "- **FEAT-003** - Federated memory",
      "",
      "## No-Gos",
      "",
      "- No silent billing changes",
      "- Do not exfiltrate secrets",
    ].join("\n"));

    expect(parsed.featureIds).toEqual(["FEAT-001", "FEAT-002", "FEAT-003"]);
    expect(parsed.features.map(feature => feature.title)).toEqual([
      "Owner dashboard",
      "Billing recovery",
      "Federated memory",
    ]);
    expect(parsed.noGos).toEqual(["No silent billing changes", "Do not exfiltrate secrets"]);
  });

  it("renders an empty product map that parses back to empty feature and No-Go lists", () => {
    const markdown = renderProductMapMarkdown({
      projectId: "project-alpha",
      productTitle: "Empty Product",
      nowMs: 42,
    });

    expect(markdown).toContain("_No features recorded yet._");
    expect(markdown).toContain("_No No-Gos recorded yet._");
    expect(parseProductMapMarkdown(markdown)).toEqual({
      featureIds: [],
      features: [],
      noGos: [],
    });
  });

  it("treats a product map with missing sections as empty instead of throwing", () => {
    expect(parseProductMapMarkdown("# Product Map\n\nNo structured sections yet.")).toEqual({
      featureIds: [],
      features: [],
      noGos: [],
    });
    expect(parseProductMapMarkdown("")).toEqual({
      featureIds: [],
      features: [],
      noGos: [],
    });
  });

  it("round-trips in-flight entries without losing paths, titles, or nullable brief ids", () => {
    const entries: InFlightWorkEntry[] = [
      {
        runId: "run-auth",
        briefId: "brief-auth",
        title: "Rework auth login",
        routeKind: "fix",
        claimedPaths: ["src/auth/login.ts", "tests/auth.test.ts"],
        updatedAt: 1_700_000_000_000,
      },
      {
        runId: "run-docs",
        briefId: null,
        title: "Document memory hub",
        routeKind: "docs",
        claimedPaths: ["docs/memory.md"],
        updatedAt: 1_700_000_000_100,
      },
    ];

    expect(parseInFlightMarkdown(renderInFlightMarkdown(entries, {
      projectId: "project-alpha",
      nowMs: 1_700_000_000_200,
    }))).toEqual(entries);
  });

  it("parses ADR id, clean title, status, and relative path from a summary", () => {
    const summary = parseAdrSummary([
      "---",
      "adr_id: ADR-7",
      "title: \"ADR-0007: Use SQLite for run state\"",
      "status: accepted",
      "---",
      "",
      "# ADR-0007: Use SQLite for run state",
    ].join("\n"), ".orchestrator/wiki/DECISIONS/ADR-0007-use-sqlite.md");

    expect(summary).toEqual({
      adrId: "ADR-0007",
      title: "Use SQLite for run state",
      status: "accepted",
      relPath: ".orchestrator/wiki/DECISIONS/ADR-0007-use-sqlite.md",
    });
  });

  it("builds a greenfield seed with a tracer walking skeleton and parseable 7-field wiki provenance", () => {
    const seed = buildGreenfieldWorldModelSeed({
      projectId: "project-green",
      productTitle: "Green Product",
      primaryGoal: "Prove the thinnest end-to-end product loop.",
      stackTags: ["typescript", "sqlite"],
      noGos: NO_GOS,
      nowMs: 1_700_000_000_000,
    });

    expect(seed.walkingSkeletonSlice).toEqual({
      nodeId: "wave0-walking-skeleton",
      waveIndex: 0,
      tracer: true,
      title: "Walking Skeleton: Green Product",
    });
    expect(seed.files.map(file => file.relPath)).toEqual([
      WORLD_MODEL_PATHS.productMap,
      WORLD_MODEL_PATHS.architecture,
      WORLD_MODEL_PATHS.decisionsDir + "/ADR-0001-initial-stack.md",
      WORLD_MODEL_PATHS.inFlight,
    ]);

    for (const file of seed.files) {
      const parsed = parseWikiMarkdownPage(file.content, file.relPath);
      expect(parsed.relPath).toBe(file.relPath);
      expect(Object.keys(parsed.provenance).sort()).toEqual([
        "authorKind",
        "fetchedAt",
        "invalidationRule",
        "projectScope",
        "rawTracePtr",
        "sourceRun",
        "version",
      ]);
      expect(parsed.provenance.sourceRun).toMatch(/^pm-room:/);
      expect(parsed.provenance).toMatchObject({
        fetchedAt: 1_700_000_000_000,
        projectScope: "project-green",
        authorKind: "pm",
        rawTracePtr: "pm-room://world-model",
        version: 1,
      });
    }

    expect(parseAdrSummary(seed.initialAdrMarkdown, WORLD_MODEL_PATHS.decisionsDir + "/ADR-0001-initial-stack.md")).toMatchObject({
      adrId: "ADR-0001",
      title: "Initial stack",
      status: "proposed",
    });
    expect(parseProductMapMarkdown(seed.productMapMarkdown).noGos).toEqual(NO_GOS);
  });
});

describe("pm-room brownfield grounding", () => {
  it("classifies greenfield only when neither source files nor a product map exist", () => {
    expect(classifyProjectMode({
      hasSourceFiles: false,
      hasPackageOrBuildManifest: false,
      productMapExists: false,
    })).toBe("greenfield");
    expect(classifyProjectMode({
      hasSourceFiles: true,
      hasPackageOrBuildManifest: false,
      productMapExists: false,
    })).toBe("brownfield");
    expect(classifyProjectMode({
      hasSourceFiles: false,
      hasPackageOrBuildManifest: false,
      productMapExists: true,
    })).toBe("brownfield");
    expect(classifyProjectMode({
      hasSourceFiles: false,
      hasPackageOrBuildManifest: true,
      productMapExists: false,
    })).toBe("greenfield");
  });

  it("detects segment collisions from active DAG nodes only, without confusing sibling path prefixes", () => {
    const inFlightMarkdown = renderInFlightMarkdown([
      {
        runId: "run-auth",
        briefId: "brief-auth",
        title: "Rework auth login",
        routeKind: "fix",
        claimedPaths: ["src/auth/login.ts"],
        updatedAt: 100,
      },
    ], { projectId: "project-alpha", nowMs: 100 });

    const analysis = analyzeBrownfieldGrounding({
      candidateTitle: "Adjust login flow",
      candidateKeywords: [],
      candidatePaths: ["src/auth", "src/author/index.ts"],
      worldModel: makeWorldModel({ inFlightMarkdown }),
      activeDagNodes: [{ runId: "run-live", nodeId: "node-auth", ownsPaths: ["src/auth/login.ts"] }],
    });

    expect(analysis.inFlightCollisions).toEqual([
      {
        runId: "run-live",
        nodeId: "node-auth",
        collidingPath: "src/auth",
      },
    ]);
    expect(analysis.inFlightCollisions.some(collision => collision.collidingPath === "src/author/index.ts")).toBe(false);
  });

  it("marks billing, migrations, and AGENTS.md as Slop-Free hits and escalates risk to high", () => {
    const analysis = analyzeBrownfieldGrounding({
      candidateTitle: "Infrastructure hardening",
      candidateKeywords: [],
      candidatePaths: [
        "src/modules/billing/stripe.ts",
        "migrations/001.sql",
        "AGENTS.md",
        "src/modules/billing/stripe.ts",
      ],
      worldModel: makeWorldModel(),
      activeDagNodes: [],
    });

    expect(analysis.slopFreeHits).toEqual([
      "src/modules/billing/stripe.ts",
      "migrations/001.sql",
      "AGENTS.md",
    ]);
    expect(analysis.recommendedMinRiskTier).toBe("high");
  });

  it("detects overlap between the candidate and PRODUCT-MAP features", () => {
    const analysis = analyzeBrownfieldGrounding({
      candidateTitle: "Add invoice recovery automation",
      candidateKeywords: ["failed invoice retry"],
      candidatePaths: ["src/invoices/recovery.ts"],
      worldModel: makeWorldModel(),
      activeDagNodes: [],
    });

    expect(analysis.overlappingFeatures).toEqual(["FEAT-BILLING"]);
    expect(analysis.recommendedMinRiskTier).toBe("low");
  });
});

describe("pm-room A/B/C brainstorm validation", () => {
  it("rejects a feature brainstorm with only one option", () => {
    const result = validateAbcBrainstorm({
      routeKind: "feature",
      appetite: APPETITE_PRESET_DEFAULTS.medium,
      noGos: NO_GOS,
      options: [makeOption("A")],
    });

    expect(result.valid).toBe(false);
    expect(result.reasons).toContain("invalid_option_count");
  });

  it("accepts a feature brainstorm with two valid options", () => {
    const result = validateAbcBrainstorm({
      routeKind: "feature",
      appetite: APPETITE_PRESET_DEFAULTS.medium,
      noGos: NO_GOS,
      options: [makeOption("A"), makeOption("B", { recommended: false })],
    });

    expect(result).toEqual({ valid: true, reasons: [] });
  });

  it("accepts a feature brainstorm with three valid options", () => {
    const result = validateAbcBrainstorm({
      routeKind: "feature",
      appetite: APPETITE_PRESET_DEFAULTS.medium,
      noGos: NO_GOS,
      options: [
        makeOption("A"),
        makeOption("B", { recommended: false }),
        makeOption("C", { recommended: false }),
      ],
    });

    expect(result).toEqual({ valid: true, reasons: [] });
  });

  it("rejects a feature brainstorm when every option exceeds the appetite", () => {
    const result = validateAbcBrainstorm({
      routeKind: "feature",
      appetite: APPETITE_PRESET_DEFAULTS.small,
      noGos: NO_GOS,
      options: [
        makeOption("A", { estimatedMinutes: 30, estimatedWaves: 2 }),
        makeOption("B", { recommended: false, estimatedMinutes: 45, estimatedWaves: 2 }),
      ],
    });

    expect(result.valid).toBe(false);
    expect(result.reasons).toContain("all_options_exceed_appetite");
  });

  it("rejects a brainstorm with an empty No-Gos list", () => {
    const result = validateAbcBrainstorm({
      routeKind: "feature",
      appetite: APPETITE_PRESET_DEFAULTS.medium,
      noGos: [],
      options: [makeOption("A"), makeOption("B", { recommended: false })],
    });

    expect(result.valid).toBe(false);
    expect(result.reasons).toContain("missing_no_gos");
  });
});

describe("pm-room HTML screen sketch", () => {
  function renderSketch(heading = "Owner review"): string {
    return renderHtmlScreenSketch({
      briefId: "brief-ui",
      title: "Invoice recovery",
      selectedOptionId: "A",
      routeKind: "feature",
      screens: [{
        id: "main-screen",
        heading,
        purpose: "Review the selected recovery path.",
        components: ["Status banner", "Retry button"],
        states: ["empty", "retrying"],
      }],
      noGos: NO_GOS,
    });
  }

  it("declares light and dark color scheme support in meta and CSS", () => {
    const html = renderSketch();

    expect(html).toContain('<meta name="color-scheme" content="light dark">');
    expect(html).toContain("color-scheme: light dark;");
  });

  it("escapes injected markup instead of embedding it as executable HTML", () => {
    const html = renderSketch("<script>alert(1)</script>");

    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("is self-contained and references no external http or https assets", () => {
    expect(renderSketch()).not.toMatch(/https?:\/\//);
  });
});

describe("pm-room Discovery Gate G1", () => {
  it("strips every owner-authority field without touching ordinary brief fields", () => {
    const raw = {
      title: "Brief title",
      approved: true,
      approvedBy: "owner",
      approvedAt: 123,
      gateStatus: "approved",
      handoffRunId: "run-existing",
      approvedBriefSha: "f".repeat(64),
      nested: { approved: true },
    };

    expect(stripBriefAuthorityFields(raw)).toEqual({
      sanitized: {
        title: "Brief title",
        nested: { approved: true },
      },
      strippedKeys: [...BRIEF_AUTHORITY_KEYS],
    });
  });

  it("rejects a brief missing a problem statement or rollback strategy", () => {
    for (const brief of [
      makeBrief({ problemStatement: "" }),
      makeBrief({ rollbackStrategy: "  " }),
    ]) {
      const evaluation = evaluateDiscoveryGateG1({
        brief,
        sketchExistsOnDisk: false,
        ownerApproval: ownerApprovalFor(brief),
      });

      expect(evaluation.passed).toBe(false);
      expect(evaluation.blockingReasons).toContain("missing_problem_or_rollback");
    }
  });

  it("propagates brainstorm validation failures as blocking gate reasons", () => {
    const cases: Array<{ brief: DiscoveryBriefCore; reason: string }> = [
      { brief: makeBrief({ noGos: [] }), reason: "missing_no_gos" },
      { brief: makeBrief({ options: [makeOption("A")] }), reason: "invalid_option_count" },
      {
        brief: makeBrief({
          options: [
            makeOption("A"),
            makeOption("B", { recommended: true }),
          ],
        }),
        reason: "invalid_recommended_count",
      },
      {
        brief: makeBrief({
          appetite: APPETITE_PRESET_DEFAULTS.small,
          options: [
            makeOption("A", { estimatedMinutes: 30 }),
            makeOption("B", { recommended: false, estimatedMinutes: 45 }),
          ],
        }),
        reason: "all_options_exceed_appetite",
      },
    ];

    for (const { brief, reason } of cases) {
      const evaluation = evaluateDiscoveryGateG1({
        brief,
        sketchExistsOnDisk: false,
        ownerApproval: ownerApprovalFor(brief),
      });

      expect(evaluation.passed).toBe(false);
      expect(evaluation.blockingReasons).toContain(reason);
    }
  });

  it("rejects a selected option that is absent from the evaluated options", () => {
    const brief = makeBrief({ selectedOptionId: "C" });
    const evaluation = evaluateDiscoveryGateG1({
      brief,
      sketchExistsOnDisk: false,
      ownerApproval: ownerApprovalFor(brief),
    });

    expect(evaluation.passed).toBe(false);
    expect(evaluation.blockingReasons).toContain("invalid_selected_option");
  });

  it("rejects a selected option that exceeds the approved appetite", () => {
    const brief = makeBrief({
      selectedOptionId: "B",
      options: [
        makeOption("A"),
        makeOption("B", {
          recommended: false,
          estimatedMinutes: APPETITE_PRESET_DEFAULTS.medium.maxMinutes + 1,
          estimatedWaves: 2,
        }),
      ],
    });
    const evaluation = evaluateDiscoveryGateG1({
      brief,
      sketchExistsOnDisk: false,
      ownerApproval: ownerApprovalFor(brief),
    });

    expect(evaluation.passed).toBe(false);
    expect(evaluation.blockingReasons).toContain("selected_option_exceeds_appetite");
    expect(evaluation.blockingReasons).not.toContain("all_options_exceed_appetite");
  });

  it("rejects a greenfield feature brief without the walking skeleton requirement", () => {
    const brief = makeBrief({
      mode: "greenfield",
      walkingSkeletonRequired: false,
    });
    const evaluation = evaluateDiscoveryGateG1({
      brief,
      sketchExistsOnDisk: false,
      ownerApproval: ownerApprovalFor(brief),
    });

    expect(evaluation.passed).toBe(false);
    expect(evaluation.blockingReasons).toContain("missing_greenfield_walking_skeleton");
  });

  it("rejects UI work when the sketch artifact is missing or absent on disk", () => {
    const missingPathBrief = makeBrief({ touchesUi: true, sketchRelPath: null });
    const absentOnDiskBrief = makeBrief({
      touchesUi: true,
      sketchRelPath: ".orchestrator/sketches/brief-ui.html",
    });

    for (const [brief, sketchExistsOnDisk] of [
      [missingPathBrief, true],
      [absentOnDiskBrief, false],
    ] as const) {
      const evaluation = evaluateDiscoveryGateG1({
        brief,
        sketchExistsOnDisk,
        ownerApproval: ownerApprovalFor(brief),
      });

      expect(evaluation.passed).toBe(false);
      expect(evaluation.blockingReasons).toContain("missing_ui_sketch_artifact");
    }
  });

  it("fails closed while owner approval is absent or negative", () => {
    const brief = makeBrief();

    for (const ownerApproval of [
      null,
      { approvedByOwner: false, approvedBriefSha: computeDiscoveryBriefSha(brief) },
    ]) {
      const evaluation = evaluateDiscoveryGateG1({
        brief,
        sketchExistsOnDisk: false,
        ownerApproval,
      });

      expect(evaluation.passed).toBe(false);
      expect(evaluation.blockingReasons).toContain("awaiting_owner_approval");
    }
  });

  it("rejects owner approval for a stale or mismatched brief sha", () => {
    const brief = makeBrief();
    const evaluation = evaluateDiscoveryGateG1({
      brief,
      sketchExistsOnDisk: false,
      ownerApproval: {
        approvedByOwner: true,
        approvedBriefSha: "0".repeat(64),
      },
    });

    expect(evaluation.passed).toBe(false);
    expect(evaluation.blockingReasons).toContain("stale_or_mismatched_brief_sha");
  });

  it("passes a valid owner-approved brief and preserves stripped authority key metadata", () => {
    const brief = makeBrief();
    const evaluation = evaluateDiscoveryGateG1({
      brief,
      sketchExistsOnDisk: false,
      ownerApproval: ownerApprovalFor(brief),
      strippedAuthorityKeys: ["approved", "handoffRunId"],
    });

    expect(evaluation).toEqual({
      passed: true,
      briefSha: computeDiscoveryBriefSha(brief),
      blockingReasons: [],
      strippedAuthorityKeys: ["approved", "handoffRunId"],
    });
  });

  it("renders a discovery brief markdown artifact with gate, option, path, rollback, and sketch details", () => {
    const brief = makeBrief({
      touchesUi: true,
      sketchRelPath: ".orchestrator/sketches/brief-ui.html",
    });
    const evaluation = evaluateDiscoveryGateG1({
      brief,
      sketchExistsOnDisk: true,
      ownerApproval: ownerApprovalFor(brief),
    });
    const markdown = renderDiscoveryBriefMarkdown({ ...brief, briefId: "brief-ui" }, evaluation);

    expect(evaluation.passed).toBe(true);
    expect(markdown).toContain("brief_id: brief-ui");
    expect(markdown).toContain("brief_sha: " + evaluation.briefSha);
    expect(markdown).toContain("gate_status: passed");
    expect(markdown).toContain("# Discovery Brief: Add invoice recovery");
    expect(markdown).toContain("### Option A: Option A");
    expect(markdown).toContain("- Selected direction: Option A: Option A");
    expect(markdown).toContain("- `src/billing/recovery.ts`");
    expect(markdown).toContain("Revert the isolated recovery slice");
    expect(markdown).toContain("Sketch artifact: `.orchestrator/sketches/brief-ui.html`");
    expect(markdown).toContain("- No-Gos:\n  - Do not touch billing internals.");
  });

  it("builds a DAG run handoff carrying only project, title, route, and mode", () => {
    const brief = {
      ...makeBrief({ mode: "greenfield" }),
      projectId: "project-green",
    };

    expect(buildDagRunHandoffFromBrief(brief)).toEqual({
      projectId: "project-green",
      title: "Add invoice recovery",
      routeKind: "feature",
      projectMode: "greenfield",
    });
  });
});
