import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { hostContract } from "@/src/contracts/host";
import {
  composerPrefsSchema,
  pmGetProjectPassportInputSchema,
  pmGetProjectPassportOutputSchema,
  pmOnboardProjectInputSchema,
  pmOnboardProjectOutputSchema,
  pmSaveIdeaOrMilestoneInputSchema,
  pmSaveIdeaOrMilestoneOutputSchema,
  type PmOnboardProjectOutput,
  type PmGetProjectPassportOutput,
  type PmSaveIdeaOrMilestoneOutput,
} from "@/src/contracts/pm-schemas";
import { rpcContract } from "@/src/contracts/rpc";
import { createCoreBridgeService, type CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createDagRunService, createDagSqliteRepo, createHostClientRepo } from "@/src/modules/dag-engine/server";
import {
  createMemoryHostClientRepo,
  createMemoryHubService,
  createMemorySqliteRepo,
} from "@/src/modules/memory-hub/server";
import { createMemoryHostHandlers } from "@/src/modules/memory-hub/server/host";
import {
  ONBOARDING_WIKI_PATHS,
  appendIdeaMarkdown,
  appendRoadmapMilestoneMarkdown,
  buildDialogModeInstructions,
  buildProjectPassport,
  generateOnboardingArtifacts,
  parseIdeasList,
  parseRoadmapMilestones,
} from "@/src/modules/pm-room";
import {
  createCodeIntelRepo,
  createPmHostClientRepo,
  createPmRpcHandlers,
  createPmRoomService,
  createPmSqliteRepo,
  createSettingsKvRepo,
  createSettingsService,
  parseResilientComposerPrefs,
  registerPmTools,
  type PmRoomService,
} from "@/src/modules/pm-room/server";
import {
  inspectProjectRulesOnHost,
  inspectRepoGroundingOnHost,
  writePmPlanningArtifactsOnHost,
} from "@/src/modules/pm-room/server/host";

const ENROLLED_HOST_ID = "host_pm_onboarding_test";
const TEST_NOW_MS = 1770000000000;

const onboardingRpcContract = defineRpcContract({
  pmGetWorldModel: rpcContract.pmGetWorldModel,
  pmGroundProject: rpcContract.pmGroundProject,
  pmSaveDiscoveryDraft: rpcContract.pmSaveDiscoveryDraft,
  pmRequestAbcChoice: rpcContract.pmRequestAbcChoice,
  pmApproveDiscoveryBrief: rpcContract.pmApproveDiscoveryBrief,
  pmListDiscoveryBriefs: rpcContract.pmListDiscoveryBriefs,
  pmGetComposerPrefs: rpcContract.pmGetComposerPrefs,
  pmSetComposerPrefs: rpcContract.pmSetComposerPrefs,
  settingsGet: rpcContract.settingsGet,
  settingsUpdate: rpcContract.settingsUpdate,
  pmGetProjectPassport: {
    input: pmGetProjectPassportInputSchema,
    output: pmGetProjectPassportOutputSchema,
  },
  pmOnboardProject: {
    input: pmOnboardProjectInputSchema,
    output: pmOnboardProjectOutputSchema,
  },
  pmSaveIdeaOrMilestone: {
    input: pmSaveIdeaOrMilestoneInputSchema,
    output: pmSaveIdeaOrMilestoneOutputSchema,
  },
});

const onboardingHostContract = defineRpcContract({
  inspectRepoGrounding: hostContract.inspectRepoGrounding,
  inspectProjectRules: hostContract.inspectProjectRules,
  writePmPlanningArtifacts: hostContract.writePmPlanningArtifacts,
  readWikiDirectory: hostContract.readWikiDirectory,
  computeGitBlobShas: hostContract.computeGitBlobShas,
  writeWikiPage: hostContract.writeWikiPage,
});

type SpawnFn = (
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
) => Promise<{ exitCode: number | null; stdout: string }>;

const unavailableAstGrepSpawn: SpawnFn = async () => ({ exitCode: 1, stdout: "" });

function createOnboardingHostWorker() {
  const memoryHostHandlers = createMemoryHostHandlers();
  return experimental_defineHostEntry({
    contract: onboardingHostContract,
    handlers: {
      async inspectRepoGrounding(input) {
        return inspectRepoGroundingOnHost(input, { spawnFn: unavailableAstGrepSpawn });
      },
      inspectProjectRules: (input) => inspectProjectRulesOnHost(input),
      writePmPlanningArtifacts: writePmPlanningArtifactsOnHost,
      readWikiDirectory: memoryHostHandlers.readWikiDirectory,
      computeGitBlobShas: memoryHostHandlers.computeGitBlobShas,
      writeWikiPage: memoryHostHandlers.writeWikiPage,
    },
  });
}

interface OnboardingIntegrationEnv {
  dataDir: string;
  scratchDir: string;
  host: ReturnType<typeof createFakePluginHost>;
  hostHarness: ReturnType<typeof experimental_createHostEntryHarness>;
  coreBridgeService: CoreBridgeService;
  pmRoomService: PmRoomService;
}

function createOnboardingIntegrationEnv(): OnboardingIntegrationEnv {
  const dataDir = mkdtempSync(join(tmpdir(), "go-onboarding-data-"));
  const scratchDir = mkdtempSync(join(tmpdir(), "go-onboarding-host-"));
  const hostHarness = experimental_createHostEntryHarness(createOnboardingHostWorker(), {
    experimental_paths: { dataDir: scratchDir, tempDir: scratchDir },
  });
  const forward = hostHarness as unknown as {
    experimental_call: (method: string, input: unknown) => Promise<unknown>;
  };
  const host = createFakePluginHost({
    dataDir,
    pluginId: "graph-orchestrator",
    experimental_callHostRpc: async (call) => forward.experimental_call(call.method, call.input),
  });

  const coreBridgeService = createCoreBridgeService(host.bb);
  const pmSqliteRepo = createPmSqliteRepo(host.bb);
  pmSqliteRepo.migrate();
  const memorySqliteRepo = createMemorySqliteRepo(host.bb);
  const memoryHubService = createMemoryHubService({
    memorySqliteRepo,
    coreBridgeService,
    callHost: createMemoryHostClientRepo(host.bb),
    nowFn: () => TEST_NOW_MS,
  });
  const dagRunService = createDagRunService({
    sqliteRepo: createDagSqliteRepo(host.bb),
    hostClientRepo: createHostClientRepo(host.bb),
  });
  const settingsService = createSettingsService({
    settingsKvRepo: createSettingsKvRepo({ coreBridgeService }),
    coreBridgeService,
  });
  const pmRoomService = createPmRoomService({
    pmSqliteRepo,
    settingsService,
    codeIntelRepo: createCodeIntelRepo({ timeoutMs: 100 }),
    memoryHubService,
    dagRunService,
    coreBridgeService,
    callHost: createPmHostClientRepo(host.bb),
    nowFn: () => TEST_NOW_MS,
  });

  host.bb.rpc.register(onboardingRpcContract, createPmRpcHandlers({
    pmRoomService,
    settingsService,
    coreBridgeService,
    includeOnboardingHandlers: true,
  }));
  registerPmTools(host.bb, {
    pmRoomService,
    coreBridgeService,
    includeOnboardingTools: true,
  });

  return {
    dataDir,
    scratchDir,
    host,
    hostHarness,
    coreBridgeService,
    pmRoomService,
  };
}

async function disposeOnboardingIntegrationEnv(env: OnboardingIntegrationEnv, extraDirs: string[] = []): Promise<void> {
  try {
    await env.host.harness.lifecycle.dispose();
  } finally {
    try {
      await env.hostHarness.experimental_dispose();
    } finally {
      for (const dir of [...new Set([env.dataDir, env.scratchDir, ...extraDirs])]) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
}

function makeWorkspace(): string {
  return mkdtempSync(join(tmpdir(), "go-onboarding-workspace-"));
}

function workspacePath(workspaceRoot: string, relPath: string): string {
  return join(workspaceRoot, ...relPath.split("/"));
}

function writeWorkspaceFile(workspaceRoot: string, relPath: string, content: string): void {
  const targetPath = workspacePath(workspaceRoot, relPath);
  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, content, "utf8");
}

function writeBrownfieldWorkspace(workspaceRoot: string): void {
  writeWorkspaceFile(workspaceRoot, "package.json", JSON.stringify({
    name: "brownfield-fixture",
    private: true,
    dependencies: { react: "19.0.0", zod: "4.0.0" },
    devDependencies: { typescript: "5.7.0", vitest: "4.0.0" },
  }, null, 2));
  writeWorkspaceFile(workspaceRoot, "tsconfig.json", "{}");
  writeWorkspaceFile(workspaceRoot, "src/index.ts", "export function startBrownfieldFixture(): boolean { return true; }\n");
  writeWorkspaceFile(workspaceRoot, ".ai-factory/DESCRIPTION.md", "# Product\n\nBrownfield customer billing portal for operators.\n");
  writeWorkspaceFile(workspaceRoot, ".ai-factory/ARCHITECTURE.md", "# Existing Architecture\n\nLegacy Express routes call billing services directly.\n");
  writeWorkspaceFile(workspaceRoot, ".ai-factory/ROADMAP.md", "# Existing Roadmap\n\n- [ ] **M7: Imported audit**\n");
}

function stubThreadWorkspace(env: OnboardingIntegrationEnv, params: {
  threadId: string;
  projectId: string;
  workspaceRoot: string;
}): void {
  env.host.harness.sdk.stub("threads.get", async (args: { threadId: string }) => {
    if (args.threadId !== params.threadId) {
      throw new Error("unknown thread");
    }
    return {
      projectId: params.projectId,
      environmentId: "env_onboarding_test",
    };
  });
  env.host.harness.sdk.stub("environments.get", async (args: { environmentId: string }) => {
    if (args.environmentId !== "env_onboarding_test") {
      throw new Error("unknown environment");
    }
    return {
      path: params.workspaceRoot,
      hostId: ENROLLED_HOST_ID,
      isGitRepo: false,
      branchName: null,
    };
  });
}

function parseToolJson(result: unknown): Record<string, unknown> {
  if (typeof result === "string") {
    return JSON.parse(result) as Record<string, unknown>;
  }
  return result as Record<string, unknown>;
}

describe("pm onboarding pure models", () => {
  it("parses roadmap milestones with status, stable IDs, titles, and raw lines", () => {
    const milestones = parseRoadmapMilestones([
      "---",
      "entity_type: project",
      "---",
      "# Roadmap",
      "",
      "- [x] **M1: Foundation** — completed shell",
      "- [~] **M2:** Cockpit migration (in progress)",
      "- [ ] **M3: Import audit**",
      "- [ ] **M3: Duplicate ignored**",
    ].join("\n"));

    expect(milestones).toHaveLength(3);
    expect(milestones.map((milestone) => milestone.id)).toEqual(["M1", "M2", "M3"]);
    expect(milestones.map((milestone) => milestone.status)).toEqual(["done", "in_progress", "pending"]);
    expect(milestones[0]?.title).toBe("Foundation");
    expect(milestones[1]?.title).toBe("Cockpit migration");
    expect(milestones[2]?.rawLine).toBe("- [ ] **M3: Import audit**");
    expect(parseRoadmapMilestones(null)).toEqual([]);
  });

  it("parses idea entries with statuses, creation dates, and duplicate suppression", () => {
    const ideas = parseIdeasList([
      "# Ideas",
      "",
      "- [backlog] **IDEA-0001:** Capture operator pain — interview support _(created: 2026-01-03)_",
      "- [promoted] **IDEA-0002:** Promote cockpit cockpit",
      "- [archived] **IDEA-0003:** Old experiment",
      "- [backlog] **IDEA-0002:** Duplicate ignored",
    ].join("\n"));

    expect(ideas).toHaveLength(3);
    expect(ideas[0]).toMatchObject({
      id: "IDEA-0001",
      title: "Capture operator pain",
      status: "backlog",
      createdAt: "2026-01-03",
    });
    expect(ideas[1]?.status).toBe("promoted");
    expect(ideas[2]?.status).toBe("archived");
    expect(parseIdeasList(null)).toEqual([]);
  });

  it("parses plain bullets inside an explicit Ideas section", () => {
    const ideas = parseIdeasList([
      "# Ideas",
      "",
      "## Ideas",
      "",
      "- Capture operator pain",
      "- Audit imported architecture",
    ].join("\n"));

    expect(ideas.map((idea) => idea.id)).toEqual(["IDEA-0001", "IDEA-0002"]);
    expect(ideas.map((idea) => idea.title)).toEqual(["Capture operator pain", "Audit imported architecture"]);
  });

  it("generates a compact greenfield onboarding package", () => {
    const artifacts = generateOnboardingArtifacts({
      projectId: "proj-greenfield",
      primaryGoal: "Prove a walking skeleton for a greenfield operator console.",
      mode: "greenfield",
      targetArchitecture: "feature-sliced",
      initialMilestones: ["Walking skeleton", "First operator workflow"],
      nowMs: TEST_NOW_MS,
    });

    expect(artifacts.files.map((file) => file.relPath)).toEqual([
      ".orchestrator/wiki/PRODUCT-MAP.md",
      ".orchestrator/wiki/ARCHITECTURE.md",
      ".orchestrator/wiki/ROADMAP.md",
      ".orchestrator/wiki/IDEAS.md",
      ".orchestrator/wiki/IN-FLIGHT.md",
      ".orchestrator/wiki/DECISIONS/ADR-0001-architecture.md",
    ]);
    expect(artifacts.importedFromAiFactory).toBe(false);
    expect(artifacts.architectureMarkdown).toContain("## Target Architecture & Strangler Fig Migration Rules");
    expect(artifacts.architectureMarkdown).toContain("- Mode: greenfield");
    expect(artifacts.architectureMarkdown).toContain("Feature-Sliced");
    expect(artifacts.roadmapMarkdown).toContain("**M1: Walking skeleton**");
    expect(artifacts.roadmapMarkdown).toContain("**M2: First operator workflow**");
    expect(artifacts.inFlightMarkdown).toContain("# In-Flight");
  });

  it("leaves an existing roadmap as it is and names each milestone it does not list once", () => {
    const existing = "# Roadmap\n\nRoll out to pilots first.\n\n## Milestones\n\n- [x] **M7: Existing migration**\n";
    const artifacts = generateOnboardingArtifacts({
      projectId: "proj-renumber",
      primaryGoal: "Continue a roadmap safely.",
      mode: "brownfield",
      existingRoadmapMarkdown: existing,
      initialMilestones: ["Existing migration", "Next migration slice", "Next migration slice"],
      nowMs: TEST_NOW_MS,
    });

    expect(artifacts.roadmapMarkdown).toBe(existing);
    expect(artifacts.unlistedMilestones).toEqual(["Next migration slice"]);
  });

  it("generates brownfield Strangler Fig rules and imports .ai-factory excerpts", () => {
    const artifacts = generateOnboardingArtifacts({
      projectId: "proj-brownfield",
      productTitle: "Billing Portal",
      primaryGoal: "Modernize billing without stopping product work.",
      mode: "brownfield",
      detectedStacks: ["node", "react", "typescript"],
      entryPoints: ["src/index.ts"],
      targetArchitecture: "structured-modules",
      stranglerRules: ["Every touched legacy route receives a port and adapter."],
      noGos: ["No big-bang rewrite."],
      importAiFactory: true,
      initialMilestones: ["Audit billing seams"],
      aiFactoryDescriptionMarkdown: "# Product\n\nImported product context for billing operators.\n",
      aiFactoryArchitectureMarkdown: "# Architecture\n\nImported legacy coupling notes.\n",
      aiFactoryRoadmapMarkdown: "# Roadmap\n\n- [ ] **M9: Imported legacy milestone**\n",
      nowMs: TEST_NOW_MS,
    });

    expect(artifacts.importedFromAiFactory).toBe(true);
    expect(artifacts.productMapMarkdown).toContain("Imported product context for billing operators.");
    expect(artifacts.architectureMarkdown).toContain("- Mode: brownfield");
    expect(artifacts.architectureMarkdown).toContain("Legacy files migrate opportunistically");
    expect(artifacts.architectureMarkdown).toContain("Every touched legacy route receives a port and adapter.");
    expect(artifacts.architectureMarkdown).toContain("Imported legacy coupling notes.");
    expect(artifacts.roadmapMarkdown).toContain("](../../.ai-factory/ROADMAP.md)");
    expect(artifacts.roadmapMarkdown).not.toContain("Imported legacy milestone");
    const ownMilestones = parseRoadmapMilestones(artifacts.roadmapMarkdown);
    expect(ownMilestones.map((milestone) => [milestone.id, milestone.title])).toEqual([["M10", "Audit billing seams"]]);
    expect(artifacts.adrMarkdown).toContain("Structured Modules");
  });

  it("builds project passports from onboarding and imported planning markdown", () => {
    const artifacts = generateOnboardingArtifacts({
      projectId: "proj-passport-model",
      primaryGoal: "Build a safer migration cockpit.",
      mode: "brownfield",
      targetArchitecture: "clean-hexagonal",
      noGos: ["Never bypass owner approval."],
      initialMilestones: ["Map legacy seams"],
      nowMs: TEST_NOW_MS,
    });
    const passport = buildProjectPassport({
      projectId: "proj-passport-model",
      connected: true,
      workspaceRoot: "/tmp/project",
      hostId: "host_test",
      productMapMarkdown: artifacts.productMapMarkdown,
      architectureMarkdown: artifacts.architectureMarkdown,
      roadmapMarkdown: artifacts.roadmapMarkdown,
      ideasMarkdown: artifacts.ideasMarkdown,
      adrCount: 1,
      detectedStacks: ["typescript"],
    });

    expect(passport.connected).toBe(true);
    expect(passport.mode).toBe("brownfield");
    expect(passport.targetArchitecture).toBe("clean-hexagonal");
    expect(passport.noGos).toContain("Never bypass owner approval.");
    expect(passport.roadmapMilestones.map((milestone) => milestone.title)).toContain("Map legacy seams");
    expect(passport.ideasCount).toBe(0);
    expect(passport.wikiPaths).toEqual({
      productMap: ".orchestrator/wiki/PRODUCT-MAP.md",
      architecture: ".orchestrator/wiki/ARCHITECTURE.md",
      roadmap: ".orchestrator/wiki/ROADMAP.md",
      ideas: ".orchestrator/wiki/IDEAS.md",
      inFlight: ".orchestrator/wiki/IN-FLIGHT.md",
    });
  });

  it("appends ideas and milestones inside their planning sections with sequential IDs", () => {
    const artifacts = generateOnboardingArtifacts({
      projectId: "proj-append",
      primaryGoal: "Append cleanly.",
      mode: "greenfield",
      initialMilestones: ["First milestone"],
      nowMs: TEST_NOW_MS,
    });
    const withIdea = appendIdeaMarkdown(artifacts.ideasMarkdown, {
      title: "Interview billing operators",
      summary: "Capture the highest-friction workflow.",
      createdAt: "2026-01-04",
    });
    const withMilestone = appendRoadmapMilestoneMarkdown(artifacts.roadmapMarkdown, {
      title: "Second milestone",
      summary: "Prove the next slice.",
      status: "in_progress",
    });

    expect(withIdea).toContain("- [backlog] **IDEA-0001:** Interview billing operators");
    expect(withIdea).not.toContain("_No ideas captured yet._");
    expect(parseIdeasList(withIdea)[0]?.createdAt).toBe("2026-01-04");
    expect(withMilestone).toContain("- [~] **M2: Second milestone** — Prove the next slice.");
    expect(parseRoadmapMilestones(withMilestone).map((milestone) => milestone.id)).toEqual(["M1", "M2"]);
    expect(withMilestone.indexOf("## Milestones")).toBeLessThan(withMilestone.indexOf("**M2: Second milestone**"));
  });

  it("defaults legacy composer preferences to standard while preserving non-standard dialog modes", () => {
    const legacyPrefs = {
      participationMode: "pm-and-graph",
      routeOverride: "auto",
      qualityLoopMode: "blockers-only",
      appetitePreset: "medium",
    } as const;

    expect(composerPrefsSchema.parse(legacyPrefs).dialogMode).toBe("standard");
    expect(parseResilientComposerPrefs(legacyPrefs)).toEqual(legacyPrefs);
    expect(parseResilientComposerPrefs({ ...legacyPrefs, dialogMode: "grill-me" }).dialogMode).toBe("grill-me");
  });

  it("builds distinct dialog-mode instructions for all four modes", () => {
    const basePrefs = {
      participationMode: "pm-and-graph",
      routeOverride: "auto",
      qualityLoopMode: "blockers-only",
      appetitePreset: "medium",
    } as const;

    const standard = buildDialogModeInstructions({ ...basePrefs, dialogMode: "standard" });
    const grillMe = buildDialogModeInstructions({ ...basePrefs, dialogMode: "grill-me" });
    const brainstorm = buildDialogModeInstructions({ ...basePrefs, dialogMode: "brainstorm" });
    const roadmap = buildDialogModeInstructions({ ...basePrefs, dialogMode: "roadmap" });

    expect(standard).toContain("dialog mode: standard");
    expect(grillMe).toContain("1-2");
    expect(grillMe).toContain("Do not write code");
    expect(brainstorm).toContain("A/B/C");
    expect(brainstorm).toContain("graph_orchestrator_pm_save_idea");
    expect(roadmap).toContain("ROADMAP.md");
    expect(roadmap).toContain("next milestone");
    expect(new Set([standard, grillMe, brainstorm, roadmap]).size).toBe(4);
  });
});

describe("pm onboarding host filesystem grounding", () => {
  it("reads roadmap, ideas, and .ai-factory markdown without following symlink escapes", async () => {
    const workspaceRoot = makeWorkspace();
    const outsideDir = mkdtempSync(join(tmpdir(), "go-onboarding-outside-"));
    try {
      writeBrownfieldWorkspace(workspaceRoot);
      writeWorkspaceFile(workspaceRoot, ".orchestrator/wiki/IDEAS.md", "# Ideas\n\n- [backlog] **IDEA-0001:** Real idea\n");
      writeWorkspaceFile(workspaceRoot, ".orchestrator/wiki/IN-FLIGHT.md", "# In-Flight\n");
      writeWorkspaceFile(workspaceRoot, ".orchestrator/wiki/DECISIONS/ADR-0001-test.md", "# ADR\n");
      writeWorkspaceFile(outsideDir, "secret.md", "outside secret");
      let symlinksCreated = true;
      try {
        symlinkSync(join(outsideDir, "secret.md"), workspacePath(workspaceRoot, ".orchestrator/wiki/ROADMAP.md"));
        rmSync(workspacePath(workspaceRoot, ".ai-factory/ARCHITECTURE.md"), { force: true });
        symlinkSync(join(outsideDir, "secret.md"), workspacePath(workspaceRoot, ".ai-factory/ARCHITECTURE.md"));
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === "EPERM" || code === "EACCES") {
          symlinksCreated = false;
        } else {
          throw err;
        }
      }

      const grounding = await inspectRepoGroundingOnHost({
        workspaceRoot,
        maxFiles: 100,
        astGrepCandidates: [],
        disableAstGrep: true,
      });

      expect(grounding.canonicalWorkspaceRoot).not.toBe("");
      expect(grounding.hasSourceFiles).toBe(true);
      expect(grounding.hasPackageOrBuildManifest).toBe(true);
      expect(grounding.detectedStacks).toEqual(expect.arrayContaining(["node", "react", "typescript", "vitest"]));
      expect(grounding.entryPoints).toContain("src/index.ts");
      expect(grounding.roadmapMarkdown).toBeNull();
      expect(grounding.ideasMarkdown).toContain("IDEA-0001");
      expect(grounding.aiFactoryDescriptionMarkdown).toContain("Brownfield customer billing portal");
      if (symlinksCreated) {
        expect(grounding.aiFactoryArchitectureMarkdown).toBeNull();
      } else {
        expect(grounding.aiFactoryArchitectureMarkdown).not.toContain("outside secret");
      }
      expect(grounding.aiFactoryRoadmapMarkdown).toContain("Imported audit");
      expect(grounding.adrFiles.map((file) => file.relPath)).toEqual([".orchestrator/wiki/DECISIONS/ADR-0001-test.md"]);
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe("pm onboarding service end-to-end", () => {
  it("returns a disconnected passport when no workspace can be resolved", async () => {
    const env = createOnboardingIntegrationEnv();
    try {
      const passport = await env.pmRoomService.getProjectPassport({ projectId: "proj-unconnected" });
      expect(passport).toMatchObject({
        projectId: "proj-unconnected",
        connected: false,
        mode: "unknown",
        workspaceRoot: null,
        hostId: null,
        detectedStacks: [],
        roadmapMilestones: [],
        ideasCount: 0,
        hasAiFactory: false,
      });
    } finally {
      await disposeOnboardingIntegrationEnv(env);
    }
  });

  it("onboards a brownfield project through RPC, auto-resolves the thread workspace, and serves the passport", async () => {
    const env = createOnboardingIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      writeBrownfieldWorkspace(workspaceRoot);
      stubThreadWorkspace(env, {
        threadId: "thr_onboarding",
        projectId: "proj-onboarded",
        workspaceRoot,
      });

      const onboarded = await env.host.harness.behavior.callRpc("pmOnboardProject", {
        projectId: "proj-onboarded",
        threadId: "thr_onboarding",
        productTitle: "Billing Portal",
        primaryGoal: "Modernize billing while product work continues.",
        targetArchitecture: "structured-modules",
        noGos: ["No big-bang rewrite."],
        initialMilestones: ["Audit billing seams", "Isolate first module"],
      }) as PmOnboardProjectOutput;

      expect(onboarded.ok).toBe(true);
      expect(onboarded.mode).toBe("brownfield");
      expect(onboarded.importedFromAiFactory).toBe(true);
      expect(onboarded.hostId).toBe(ENROLLED_HOST_ID);
      expect(onboarded.writtenFiles).toEqual([
        ".orchestrator/wiki/PRODUCT-MAP.md",
        ".orchestrator/wiki/ARCHITECTURE.md",
        ".orchestrator/wiki/ROADMAP.md",
        ".orchestrator/wiki/IDEAS.md",
        ".orchestrator/wiki/IN-FLIGHT.md",
        ".orchestrator/wiki/DECISIONS/ADR-0001-architecture.md",
        ".orchestrator/wiki/RULES.md",
        ".agents/skills/project-typescript-strict/SKILL.md",
        ".agents/skills/project-vitest-testing/SKILL.md",
      ]);
      for (const relPath of onboarded.writtenFiles) {
        expect(existsSync(workspacePath(workspaceRoot, relPath))).toBe(true);
      }
      expect(onboarded.keptFiles).toEqual([]);
      expect(onboarded.agentsFile.state).toBe("missing");
      expect(existsSync(workspacePath(workspaceRoot, "AGENTS.md"))).toBe(false);
      const architecture = readFileSync(workspacePath(workspaceRoot, ONBOARDING_WIKI_PATHS.architecture), "utf8");
      expect(architecture).toContain("## Target Architecture & Strangler Fig Migration Rules");
      expect(architecture).toContain("Legacy files migrate opportunistically");
      expect(architecture).toContain("Legacy Express routes call billing services directly.");
      expect(onboarded.passport).toMatchObject({
        connected: true,
        mode: "brownfield",
        targetArchitecture: "structured-modules",
        adrCount: 1,
        ideasCount: 0,
        hasAiFactory: true,
      });
      expect(onboarded.passport.roadmapMilestones.map((milestone) => milestone.title)).toEqual([
        "Imported audit",
        "Audit billing seams",
        "Isolate first module",
      ]);
      expect(onboarded.passport.roadmapMilestones.map((milestone) => milestone.id)).toEqual(["M7", "M8", "M9"]);
      const ownRoadmap = readFileSync(workspacePath(workspaceRoot, ONBOARDING_WIKI_PATHS.roadmap), "utf8");
      expect(ownRoadmap).toContain("](../../.ai-factory/ROADMAP.md)");
      expect(ownRoadmap).not.toContain("Imported audit");
      expect(readFileSync(workspacePath(workspaceRoot, ".ai-factory/ROADMAP.md"), "utf8"))
        .toBe("# Existing Roadmap\n\n- [ ] **M7: Imported audit**\n");

      const passport = await env.host.harness.behavior.callRpc("pmGetProjectPassport", {
        projectId: "proj-onboarded",
        threadId: "thr_onboarding",
      }) as PmGetProjectPassportOutput;
      expect(passport.connected).toBe(true);
      expect(passport.mode).toBe("brownfield");
      expect(passport.detectedStacks).toEqual(expect.arrayContaining(["node", "react", "typescript"]));
      expect(passport.entryPoints).toContain("src/index.ts");
      expect(passport.productSummary).toContain("Modernize billing");
      expect(passport.noGos).toContain("No big-bang rewrite.");
      expect(passport.roadmapMilestones).toHaveLength(3);

      const toolPassport = parseToolJson(await env.host.harness.behavior.callAgentTool("graph_orchestrator_pm_passport", {
        projectId: "proj-onboarded",
        threadId: "thr_onboarding",
      })) as unknown as PmGetProjectPassportOutput;
      expect(toolPassport.connected).toBe(true);
      expect(toolPassport.targetArchitecture).toBe("structured-modules");
    } finally {
      await disposeOnboardingIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("uses the structure AI Factory describes, and a second setup keeps what was corrected by hand", async () => {
    const env = createOnboardingIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    const read = (relPath: string) => readFileSync(workspacePath(workspaceRoot, relPath), "utf8");
    try {
      writeBrownfieldWorkspace(workspaceRoot);
      writeWorkspaceFile(workspaceRoot, "AGENTS.md", "Rules of the owner.\n");
      stubThreadWorkspace(env, { threadId: "thr_twice", projectId: "proj-twice", workspaceRoot });
      const setUp = (primaryGoal: string) =>
        env.pmRoomService.onboardProject({ projectId: "proj-twice", threadId: "thr_twice", primaryGoal });

      const first = await setUp("Modernize billing.");
      // The page names the mode and leads to the one description there is.
      expect(read(ONBOARDING_WIKI_PATHS.architecture)).toContain("[.ai-factory/ARCHITECTURE.md](../../.ai-factory/ARCHITECTURE.md)");
      expect(read(ONBOARDING_WIKI_PATHS.architecture)).not.toContain("Legacy Express routes");
      expect(first.notApplied).toEqual([]);
      expect(first.passport.architectureSummary).toContain("Legacy Express routes");
      expect(first.agentsFile.state).toBe("present");

      const corrected = read(ONBOARDING_WIKI_PATHS.productMap) + "\nCorrected by hand.\n";
      writeWorkspaceFile(workspaceRoot, ONBOARDING_WIKI_PATHS.productMap, corrected);
      const roadmap = read(ONBOARDING_WIKI_PATHS.roadmap);
      const second = await env.pmRoomService.onboardProject({
        projectId: "proj-twice",
        threadId: "thr_twice",
        primaryGoal: "Another goal.",
        initialMilestones: ["Imported audit", "A later slice"],
      });
      expect(second.keptFiles).toEqual([
        ONBOARDING_WIKI_PATHS.productMap, ONBOARDING_WIKI_PATHS.architecture, ONBOARDING_WIKI_PATHS.roadmap, ONBOARDING_WIKI_PATHS.ideas,
        ONBOARDING_WIKI_PATHS.decisionsDir + "/ADR-0001-architecture.md",
      ]);
      expect(second.notApplied).toEqual(["primaryGoal: Another goal.", "initialMilestone: A later slice"]);
      expect(read(ONBOARDING_WIKI_PATHS.roadmap)).toBe(roadmap);
      expect(second.passport.roadmapMilestones.map((milestone) => milestone.id)).toEqual(["M7", "M8"]);
      expect(second.passport.architectureSummary).toContain("Legacy Express routes");
      expect(read(ONBOARDING_WIKI_PATHS.productMap)).toBe(corrected);
      expect(second.passport.productSummary).toContain("Modernize billing");
      expect(read("AGENTS.md")).toBe("Rules of the owner.\n");
    } finally {
      await disposeOnboardingIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("keeps the wiki link and manual edits while AI Factory milestones are temporarily absent", async () => {
    const env = createOnboardingIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    const target = { projectId: "proj-linked", threadId: "thr_linked" };
    const setup = { ...target, primaryGoal: "Modernize billing." };
    const read = (relPath: string) => readFileSync(workspacePath(workspaceRoot, relPath), "utf8");
    try {
      writeBrownfieldWorkspace(workspaceRoot);
      stubThreadWorkspace(env, { ...target, workspaceRoot });
      await env.pmRoomService.onboardProject({ ...setup, initialMilestones: ["Local slice"] });
      const source = ".ai-factory/ROADMAP.md";
      const original = read(source);
      const wiki = ONBOARDING_WIKI_PATHS.roadmap;
      const edited = read(wiki) + "\nRoll out to pilot customers first.\n";
      writeWorkspaceFile(workspaceRoot, wiki, edited);
      writeWorkspaceFile(workspaceRoot, source, "# Roadmap\n\nReorganizing milestones.\n");

      const repeated = await env.pmRoomService.onboardProject({ ...setup, initialMilestones: ["Later slice"] });
      expect(repeated.keptFiles).toContain(wiki);
      expect(repeated.writtenFiles).not.toContain(wiki);
      expect(repeated.notApplied).toEqual(["initialMilestone: Later slice"]);
      expect(read(wiki)).toBe(edited);
      expect(repeated.passport.roadmapMilestones.map((m) => m.title)).toEqual(["Local slice"]);

      writeWorkspaceFile(workspaceRoot, source, original);
      const refreshed = await env.pmRoomService.getProjectPassport(target);
      expect(refreshed.roadmapMilestones.map((m) => m.title)).toEqual(["Imported audit", "Local slice"]);
    } finally {
      await disposeOnboardingIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("keeps a greenfield project greenfield after onboarding artifacts are written", async () => {
    const env = createOnboardingIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      stubThreadWorkspace(env, {
        threadId: "thr_greenfield",
        projectId: "proj-greenfield-service",
        workspaceRoot,
      });

      const onboarded = await env.pmRoomService.onboardProject({
        projectId: "proj-greenfield-service",
        threadId: "thr_greenfield",
        primaryGoal: "Prove the walking skeleton before scaling scope.",
        targetArchitecture: "structured-modules",
      });
      expect(onboarded.mode).toBe("greenfield");
      expect(onboarded.passport.mode).toBe("greenfield");

      const passport = await env.pmRoomService.getProjectPassport({
        projectId: "proj-greenfield-service",
        threadId: "thr_greenfield",
      });
      expect(passport.mode).toBe("greenfield");
      expect(passport.connected).toBe(true);
    } finally {
      await disposeOnboardingIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("saves ideas and milestones end-to-end and refreshes passport counts", async () => {
    const env = createOnboardingIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      writeBrownfieldWorkspace(workspaceRoot);
      stubThreadWorkspace(env, {
        threadId: "thr_planning",
        projectId: "proj-planning",
        workspaceRoot,
      });
      await env.pmRoomService.onboardProject({
        projectId: "proj-planning",
        threadId: "thr_planning",
        primaryGoal: "Plan the migration in small slices.",
        targetArchitecture: "modular-monolith",
        initialMilestones: ["Initial seam audit"],
      });

      const ideaResult = parseToolJson(await env.host.harness.behavior.callAgentTool("graph_orchestrator_pm_save_idea", {
        projectId: "proj-planning",
        threadId: "thr_planning",
        kind: "idea",
        title: "Interview billing operators",
        summary: "Capture the highest-friction workflow.",
      })) as unknown as PmSaveIdeaOrMilestoneOutput;
      expect(ideaResult).toEqual({
        ok: true,
        kind: "idea",
        relPath: ".orchestrator/wiki/IDEAS.md",
        totalCount: 1,
      });

      const milestoneResult = await env.host.harness.behavior.callRpc("pmSaveIdeaOrMilestone", {
        projectId: "proj-planning",
        threadId: "thr_planning",
        kind: "milestone",
        title: "Isolate invoice writes",
        summary: "Move the first write path behind a port.",
        status: "in_progress",
      }) as PmSaveIdeaOrMilestoneOutput;
      expect(milestoneResult).toEqual({
        ok: true,
        kind: "milestone",
        relPath: ".orchestrator/wiki/ROADMAP.md",
        totalCount: 2,
      });

      const ideasMarkdown = readFileSync(workspacePath(workspaceRoot, ".orchestrator/wiki/IDEAS.md"), "utf8");
      const roadmapMarkdown = readFileSync(workspacePath(workspaceRoot, ".orchestrator/wiki/ROADMAP.md"), "utf8");
      expect(ideasMarkdown).toContain("- [backlog] **IDEA-0001:** Interview billing operators");
      expect(ideasMarkdown).not.toContain("_No ideas captured yet._");
      expect(roadmapMarkdown).toContain("- [~] **M9: Isolate invoice writes** — Move the first write path behind a port.");
      expect(parseRoadmapMilestones(roadmapMarkdown).map((milestone) => milestone.status)).toEqual(["pending", "in_progress"]);

      const passport = await env.pmRoomService.getProjectPassport({
        projectId: "proj-planning",
        threadId: "thr_planning",
      });
      expect(passport.ideasCount).toBe(1);
      expect(passport.roadmapMilestones).toHaveLength(3);
      expect(passport.roadmapMilestones[2]?.title).toBe("Isolate invoice writes");
    } finally {
      await disposeOnboardingIntegrationEnv(env, [workspaceRoot]);
    }
  });
});
