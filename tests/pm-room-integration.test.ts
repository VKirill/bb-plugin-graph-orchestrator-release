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
import { delimiter, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { hostContract } from "@/src/contracts/host";
import type {
  AbcOption,
  AbcOptionId,
  ComposerPrefs,
  DiscoveryBriefRecord,
  GroundingReport,
  SettingsGetOutput,
  WorldModelSnapshot,
} from "@/src/contracts/pm-schemas";
import { rpcContract } from "@/src/contracts/rpc";
import {
  CORE_BRIDGE_MIGRATION_STATEMENTS,
  createCoreBridgeService,
  type CoreBridgeService,
} from "@/src/modules/core-bridge/server";
import {
  DAG_SQLITE_MIGRATION_STATEMENTS,
  createDagRunService,
  createDagSqliteRepo,
  createHostClientRepo,
  type DagRunService,
} from "@/src/modules/dag-engine/server";
import {
  canonicalizeWorkspacePaths,
  probeHostEnvironment,
  verifyDiskArtifactReceipt,
} from "@/src/modules/dag-engine/server/host";
import {
  MEMORY_HUB_MIGRATION_STATEMENTS,
  createMemoryHostClientRepo,
  createMemoryHubService,
  createMemorySqliteRepo,
  type MemoryHubService,
  type MemorySqliteRepo,
} from "@/src/modules/memory-hub/server";
import { createMemoryHostHandlers } from "@/src/modules/memory-hub/server/host";
import {
  IN_FLIGHT_MARKDOWN_NODE_ID,
  WORLD_MODEL_PATHS,
  renderInFlightMarkdown,
  renderProductMapMarkdown,
} from "@/src/modules/pm-room";
import {
  COMPOSER_DEFAULT_KV_KEY,
  DEFAULT_ORCHESTRATOR_SETTINGS,
  PM_ROOM_MIGRATION_STATEMENTS,
  SETTINGS_KV_KEY,
  composerThreadKvKey,
  createCodeIntelRepo,
  createPmHostClientRepo,
  createPmRpcHandlers,
  createPmRoomService,
  createPmSqliteRepo,
  createSettingsKvRepo,
  createSettingsService,
  registerPmTools,
  type PmRoomService,
  type PmSqliteRepo,
  type SettingsService,
} from "@/src/modules/pm-room/server";
import {
  createPmHostHandlers,
  inspectRepoGroundingOnHost,
  writePmPlanningArtifactsOnHost,
} from "@/src/modules/pm-room/server/host";
import { createExecutionHostHandlers } from "@/src/modules/execution-pool/server/host";
import { createReviewHostHandlers } from "@/src/modules/review-gate/server/host";
import { createSpecHostHandlers } from "@/src/modules/spec-planner/server/host";

type FakeHost = ReturnType<typeof createFakePluginHost>;
type HostHarness = ReturnType<typeof experimental_createHostEntryHarness>;
type SpawnFn = (
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
) => Promise<{ exitCode: number | null; stdout: string }>;

const ENROLLED_HOST_ID = "host_pm_integration";
const TEST_NOW_MS = 1770000000000;
const NO_GOS = ["Do not weaken owner approval gates."];

const pmOnlyRpcContract = defineRpcContract({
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
});

const unavailableAstGrepSpawn: SpawnFn = async () => ({ exitCode: 1, stdout: "" });
const memoryHostHandlers = createMemoryHostHandlers();
const pmHostHandlers = createPmHostHandlers();

function createPmIntegrationHostWorker(options?: { spawnFn?: SpawnFn }) {
  const spawnFn = options?.spawnFn ?? unavailableAstGrepSpawn;
  return experimental_defineHostEntry({
    contract: hostContract,
    handlers: {
      async probe(_input, { experimental_paths: paths }) {
        return probeHostEnvironment(paths.dataDir);
      },
      async canonicalizePaths(input) {
        return canonicalizeWorkspacePaths(input);
      },
      async verifyArtifactReceipt(input) {
        return verifyDiskArtifactReceipt(input);
      },
      readWikiDirectory: memoryHostHandlers.readWikiDirectory,
      computeGitBlobShas: memoryHostHandlers.computeGitBlobShas,
      writeWikiPage: memoryHostHandlers.writeWikiPage,
      readEvolveBlockSkill: memoryHostHandlers.readEvolveBlockSkill,
      writeEvolveBlockSkill: memoryHostHandlers.writeEvolveBlockSkill,
      computeIdentityManifestSha: memoryHostHandlers.computeIdentityManifestSha,
      async inspectRepoGrounding(input) {
        return inspectRepoGroundingOnHost(input, { spawnFn });
      },
      inspectProjectRules: pmHostHandlers.inspectProjectRules,
      writePmPlanningArtifacts: pmHostHandlers.writePmPlanningArtifacts,
      async runNightReviewModel() {
        throw new Error("Endpoint is outside the PM integration harness scope.");
      },
      async probeNightReviewModel() {
        throw new Error("Endpoint is outside the PM integration harness scope.");
      },
      ...createSpecHostHandlers(),
      ...createExecutionHostHandlers(),
      ...createReviewHostHandlers(),
    },
  });
}

interface PmIntegrationEnvOptions {
  migratePm?: boolean;
  fetchFn?: typeof fetch;
  spawnFn?: SpawnFn;
}

interface PmIntegrationEnv {
  dataDir: string;
  scratchDir: string;
  host: FakeHost;
  hostHarness: HostHarness;
  coreBridgeService: CoreBridgeService;
  memorySqliteRepo: MemorySqliteRepo;
  memoryHubService: MemoryHubService;
  dagRunService: DagRunService;
  pmSqliteRepo: PmSqliteRepo;
  settingsService: SettingsService;
  pmRoomService: PmRoomService;
}

function createPmIntegrationEnv(options?: PmIntegrationEnvOptions): PmIntegrationEnv {
  const dataDir = mkdtempSync(join(tmpdir(), "go-m3-data-"));
  const scratchDir = mkdtempSync(join(tmpdir(), "go-m3-host-"));
  const hostHarness = experimental_createHostEntryHarness(
    createPmIntegrationHostWorker({ spawnFn: options?.spawnFn }),
    { experimental_paths: { dataDir: scratchDir, tempDir: scratchDir } },
  );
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
  if (options?.migratePm !== false) {
    pmSqliteRepo.migrate();
  }
  const memorySqliteRepo = createMemorySqliteRepo(host.bb);
  const memoryHostCaller = createMemoryHostClientRepo(host.bb);
  const memoryHubService = createMemoryHubService({
    memorySqliteRepo,
    coreBridgeService,
    callHost: memoryHostCaller,
    nowFn: () => TEST_NOW_MS,
  });
  const dagSqliteRepo = createDagSqliteRepo(host.bb);
  const hostClientRepo = createHostClientRepo(host.bb);
  const dagRunService = createDagRunService({
    sqliteRepo: dagSqliteRepo,
    hostClientRepo,
  });
  const settingsKvRepo = createSettingsKvRepo({ coreBridgeService });
  const settingsService = createSettingsService({
    settingsKvRepo,
    coreBridgeService,
  });
  const codeIntelRepo = createCodeIntelRepo({
    ...(options?.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
    timeoutMs: 100,
  });
  const pmHostCaller = createPmHostClientRepo(host.bb);
  const pmRoomService = createPmRoomService({
    pmSqliteRepo,
    settingsService,
    codeIntelRepo,
    memoryHubService,
    dagRunService,
    coreBridgeService,
    callHost: pmHostCaller,
    nowFn: () => TEST_NOW_MS,
  });

  host.bb.rpc.register(pmOnlyRpcContract, createPmRpcHandlers({
    pmRoomService,
    settingsService,
    coreBridgeService,
  }));
  registerPmTools(host.bb, {
    pmRoomService,
    coreBridgeService,
  });

  return {
    dataDir,
    scratchDir,
    host,
    hostHarness,
    coreBridgeService,
    memorySqliteRepo,
    memoryHubService,
    dagRunService,
    pmSqliteRepo,
    settingsService,
    pmRoomService,
  };
}

async function disposePmIntegrationEnv(env: PmIntegrationEnv, extraDirs: string[] = []): Promise<void> {
  try {
    await env.host.harness.lifecycle.dispose();
  } finally {
    try {
      await env.hostHarness.experimental_dispose();
    } finally {
      const dirs = [...new Set([env.dataDir, env.scratchDir, ...extraDirs])];
      for (const dir of dirs) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
}

function makeWorkspace(): string {
  return mkdtempSync(join(tmpdir(), "go-m3-"));
}

function workspacePath(workspaceRoot: string, relPath: string): string {
  return join(workspaceRoot, ...relPath.split("/"));
}

function writeWorkspaceFile(workspaceRoot: string, relPath: string, content: string): void {
  const targetPath = workspacePath(workspaceRoot, relPath);
  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, content, "utf8");
}

function parseToolJson(result: unknown): Record<string, unknown> {
  if (typeof result === "string") {
    return JSON.parse(result) as Record<string, unknown>;
  }
  if (typeof result === "object" && result !== null && "content" in result) {
    const parts = (result as { content: Array<{ type: string; text?: string }> }).content;
    const text = parts.filter((part) => part.type === "text").map((part) => part.text ?? "").join("");
    return JSON.parse(text) as Record<string, unknown>;
  }
  throw new Error("Unexpected agent tool result shape");
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 1500;
  while (!condition() && Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  expect(condition()).toBe(true);
}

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

function makeBriefInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "Add guided checkout recovery",
    problemStatement: "Operators cannot recover a failed checkout without manual database work.",
    mode: "brownfield",
    routeKind: "feature",
    appetite: {
      preset: "medium",
      maxMinutes: 60,
      maxWaves: 3,
      tokenBudget: 240000,
    },
    noGos: NO_GOS,
    options: [
      makeOption("A"),
      makeOption("B", {
        recommended: false,
        estimatedMinutes: 45,
        estimatedWaves: 2,
        riskTier: "medium",
      }),
      makeOption("C", {
        recommended: false,
        estimatedMinutes: 55,
        estimatedWaves: 3,
        riskTier: "high",
      }),
    ],
    selectedOptionId: null,
    rollbackStrategy: "Revert the isolated recovery slice and restore the prior checkout flow.",
    touchesUi: false,
    walkingSkeletonRequired: false,
    targetPaths: ["src/feature.ts"],
    screens: [],
    briefId: "brief_pm_integration",
    projectId: "proj-pm-integration",
    ...overrides,
  };
}

function makeScreenSections(): Array<Record<string, unknown>> {
  return [{
    id: "recovery-main",
    heading: "Recovery queue",
    purpose: "Review failed checkout attempts and choose a recovery action.",
    components: ["queue table", "recovery detail panel"],
    states: ["empty", "loading", "ready"],
  }];
}

function writeBrownfieldFixture(workspaceRoot: string, projectId: string): void {
  writeWorkspaceFile(workspaceRoot, "package.json", JSON.stringify({
    name: "brownfield-fixture",
    private: true,
    dependencies: { react: "19.0.0" },
    devDependencies: { typescript: "5.7.0", vitest: "4.0.0" },
  }, null, 2) + "\n");
  writeWorkspaceFile(workspaceRoot, "billing/checkout.ts", "export function checkoutCart(): boolean {\n  return true;\n}\n");
  writeWorkspaceFile(
    workspaceRoot,
    WORLD_MODEL_PATHS.productMap,
    renderProductMapMarkdown({
      projectId,
      productTitle: "CheckoutOps",
      features: [{ featureId: "FEAT-CHECKOUT", title: "Checkout billing recovery" }],
      noGos: NO_GOS,
      nowMs: TEST_NOW_MS,
    }),
  );
  writeWorkspaceFile(
    workspaceRoot,
    WORLD_MODEL_PATHS.inFlight,
    renderInFlightMarkdown([{
      runId: "run_markdown_inflight",
      briefId: "brief_markdown_inflight",
      title: "Existing checkout recovery work",
      routeKind: "feature",
      claimedPaths: ["billing/checkout.ts"],
      updatedAt: TEST_NOW_MS,
    }], { projectId, nowMs: TEST_NOW_MS }),
  );
}

async function createActiveDagNode(
  env: PmIntegrationEnv,
  workspaceRoot: string,
  projectId: string,
  ownsPath: string,
): Promise<string> {
  const run = env.dagRunService.createRun({
    projectId,
    title: "Existing active DAG work",
    routeKind: "docs",
    projectMode: "brownfield",
  });
  const compiled = await env.dagRunService.compileWaveDag({
    runId: run.runId,
    workspaceRoot,
    hostId: ENROLLED_HOST_ID,
    nodes: [{
      nodeId: "active-checkout-node",
      title: "Active checkout document slice",
      dependsOn: [],
      ownsPaths: [ownsPath],
    }],
  });
  expect(compiled.ok).toBe(true);
  return run.runId;
}

function trySymlink(target: string, linkPath: string): boolean {
  try {
    symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") {
      return false;
    }
    throw error;
  }
}

function tamperedSha(sha: string): string {
  return (sha.startsWith("0") ? "1" : "0") + sha.slice(1);
}

describe("pm-room SQLite migrations and durability", () => {
  it("applies migration indices 0..24 and preserves pending briefs across a fake-host reload", async () => {
    const env = createPmIntegrationEnv({ migratePm: false });
    try {
      expect(CORE_BRIDGE_MIGRATION_STATEMENTS.length).toBe(1);
      expect(DAG_SQLITE_MIGRATION_STATEMENTS.length).toBe(13);
      expect(MEMORY_HUB_MIGRATION_STATEMENTS.length).toBe(7);
      expect(PM_ROOM_MIGRATION_STATEMENTS.length).toBe(4);
      env.pmSqliteRepo.migrate();
      const rows = env.host.bb.storage.database()
        .prepare("SELECT id FROM _bb_migrations ORDER BY id ASC")
        .all() as Array<{ id: number }>;
      expect(rows.map((row) => row.id)).toEqual(Array.from({ length: 25 }, (_unused, index) => index));

      const saved = await env.pmRoomService.saveDiscoveryDraft(makeBriefInput({
        briefId: "brief-durable",
        projectId: "proj-durable",
      }));
      expect(saved.status).toBe("awaiting_approval");
      expect(env.pmRoomService.countPendingDecisions()).toBe(1);

      const reloadedHost = await env.host.harness.lifecycle.reload(() => undefined);
      env.host = reloadedHost;
      const reopenedRepo = createPmSqliteRepo(reloadedHost.bb);
      expect(() => reopenedRepo.migrate()).not.toThrow();
      expect(reopenedRepo.getBrief("brief-durable")?.briefSha).toBe(saved.briefSha);
      expect(reopenedRepo.countPendingDecisions()).toBe(1);
      const rowsAfterReload = reloadedHost.bb.storage.database()
        .prepare("SELECT id FROM _bb_migrations ORDER BY id ASC")
        .all() as Array<{ id: number }>;
      expect(rowsAfterReload).toHaveLength(25);
    } finally {
      await disposePmIntegrationEnv(env);
    }
  });
});

describe("pm-room settings KV resilience", () => {
  it("falls back per corrupted field, preserves valid siblings, rejects unsafe caps, and mirrors composer prefs", async () => {
    const env = createPmIntegrationEnv();
    try {
      await env.host.bb.storage.kv.set(SETTINGS_KV_KEY, {
        autoEscalateFailures: 7,
        maxActiveReviews: 4,
        maxParallelWorkers: "corrupted",
        defaultQualityLoopMode: "legacy-everything",
        repowiseUrl: 42,
        nodeMemoryTokenCap: 9999,
        envCatalogBindings: "MCP_MESH_TOKEN",
        slopFreeZones: ["custom-slop/**"],
        legacyUnknownField: "kept-out",
      });
      const settings = await env.settingsService.getSettings();
      expect(settings.autoEscalateFailures).toBe(7);
      expect(settings.maxActiveReviews).toBe(4);
      expect(settings.slopFreeZones).toEqual(["custom-slop/**"]);
      expect(settings.maxParallelWorkers).toBe(DEFAULT_ORCHESTRATOR_SETTINGS.maxParallelWorkers);
      expect(settings.defaultQualityLoopMode).toBe(DEFAULT_ORCHESTRATOR_SETTINGS.defaultQualityLoopMode);
      expect(settings.repowiseUrl).toBe(DEFAULT_ORCHESTRATOR_SETTINGS.repowiseUrl);
      expect(settings.envCatalogBindings).toEqual(DEFAULT_ORCHESTRATOR_SETTINGS.envCatalogBindings);
      expect(settings.nodeMemoryTokenCap).toBe(4500);

      await expect(env.settingsService.updateSettings({
        ...settings,
        nodeMemoryTokenCap: 4501,
      })).rejects.toThrow();
      expect((await env.settingsService.getSettings()).nodeMemoryTokenCap).toBe(4500);

      const withEnvStatus = await env.settingsService.getSettingsWithEnvStatus();
      expect(withEnvStatus.envCatalogStatus["MCP_MESH_TOKEN"]).toEqual({
        present: false,
        source: "unavailable",
      });

      await env.host.bb.storage.kv.set(COMPOSER_DEFAULT_KV_KEY, {
        participationMode: "corrupted",
        routeOverride: "fix",
        qualityLoopMode: "zero-bug-hunt",
        appetitePreset: "huge",
      });
      const resilientDefaults = await env.settingsService.getComposerPrefs(null);
      expect(resilientDefaults.participationMode).toBe("pm-and-graph");
      expect(resilientDefaults.routeOverride).toBe("fix");
      expect(resilientDefaults.qualityLoopMode).toBe("zero-bug-hunt");
      expect(resilientDefaults.appetitePreset).toBe("medium");

      const metadataCalls: unknown[] = [];
      env.host.harness.sdk.stub("threads.updatePluginMetadata", async (args: unknown) => {
        metadataCalls.push(args);
        return {};
      });
      const prefs: ComposerPrefs = {
        participationMode: "on-demand",
        routeOverride: "docs",
        qualityLoopMode: "blockers-only",
        appetitePreset: "small",
      };
      await env.settingsService.setComposerPrefs("thr_pm_settings", prefs);
      expect(await env.settingsService.getComposerPrefs("thr_pm_settings")).toEqual(prefs);
      expect(await env.host.bb.storage.kv.get(composerThreadKvKey("thr_pm_settings"))).toEqual(prefs);
      expect(metadataCalls).toHaveLength(1);
      expect(metadataCalls[0]).toMatchObject({
        threadId: "thr_pm_settings",
        set: { composerPrefs: prefs },
      });
    } finally {
      await disposePmIntegrationEnv(env);
    }
  });
});

describe("pm-room 3-tier grounding", () => {
  it("seeds a greenfield world model and indexes PRODUCT-MAP, ARCHITECTURE, IN-FLIGHT, and ADR-0001 as fresh", async () => {
    const env = createPmIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const report = await env.pmRoomService.groundProject({
        projectId: "proj-greenfield",
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        candidateTitle: "Green Checkout Product",
        candidateKeywords: ["checkout"],
        candidatePaths: [],
        seedWorldModel: true,
      });
      expect(report.mode).toBe("greenfield");
      expect(report.groundingTier).toBe("filesystem-fallback");
      expect(report.degraded).toBe(true);
      expect(report.walkingSkeletonRequired).toBe(true);
      for (const relPath of [
        WORLD_MODEL_PATHS.productMap,
        WORLD_MODEL_PATHS.architecture,
        WORLD_MODEL_PATHS.inFlight,
        WORLD_MODEL_PATHS.decisionsDir + "/ADR-0001-initial-stack.md",
      ]) {
        expect(existsSync(workspacePath(workspaceRoot, relPath))).toBe(true);
      }
      expect(readFileSync(workspacePath(workspaceRoot, WORLD_MODEL_PATHS.decisionsDir + "/ADR-0001-initial-stack.md"), "utf8"))
        .toContain("ADR-0001: Initial stack");

      const nodes = env.memoryHubService.listProjectWiki({ projectId: "proj-greenfield", freshOnly: true });
      expect(nodes).toHaveLength(4);
      expect(nodes.every((node) => node.driftStatus === "fresh")).toBe(true);
      expect(nodes.map((node) => node.relPath).sort()).toEqual([
        WORLD_MODEL_PATHS.architecture,
        WORLD_MODEL_PATHS.inFlight,
        WORLD_MODEL_PATHS.productMap,
        WORLD_MODEL_PATHS.decisionsDir + "/ADR-0001-initial-stack.md",
      ].sort());
    } finally {
      await disposePmIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("uses the offline filesystem fallback and detects stacks, feature overlap, in-flight collisions, and slop-free hits", async () => {
    const env = createPmIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      writeBrownfieldFixture(workspaceRoot, "proj-brownfield");
      const activeRunId = await createActiveDagNode(env, workspaceRoot, "proj-brownfield", "billing/checkout.ts");
      const report = await env.pmRoomService.groundProject({
        projectId: "proj-brownfield",
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        candidateTitle: "Checkout billing recovery",
        candidateKeywords: ["checkout", "billing"],
        candidatePaths: ["billing/checkout.ts"],
        seedWorldModel: false,
      });
      expect(report.mode).toBe("brownfield");
      expect(report.groundingTier).toBe("filesystem-fallback");
      expect(report.degraded).toBe(true);
      expect(report.detectedStacks).toEqual(expect.arrayContaining(["react", "typescript", "vitest"]));
      expect(report.overlappingFeatures).toContain("FEAT-CHECKOUT");
      expect(report.slopFreeHits).toEqual(["billing/checkout.ts"]);
      expect(report.inFlightCollisions).toEqual(expect.arrayContaining([
        {
          runId: "run_markdown_inflight",
          nodeId: IN_FLIGHT_MARKDOWN_NODE_ID,
          collidingPath: "billing/checkout.ts",
        },
        {
          runId: activeRunId,
          nodeId: "active-checkout-node",
          collidingPath: "billing/checkout.ts",
        },
      ]));
    } finally {
      await disposePmIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("reaches the ast-grep-outline tier through inspectRepoGroundingOnHost with an injected spawn function", async () => {
    const successfulAstGrepSpawn: SpawnFn = async () => ({ exitCode: 0, stdout: "ast-grep 0.0.0\n" });
    const env = createPmIntegrationEnv({ spawnFn: successfulAstGrepSpawn });
    const workspaceRoot = makeWorkspace();
    const binDir = mkdtempSync(join(tmpdir(), "go-m3-bin-"));
    const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
    const originalPath = process.env[pathKey];
    try {
      writeBrownfieldFixture(workspaceRoot, "proj-ast");
      const executableName = process.platform === "win32" ? "ast-grep.exe" : "ast-grep";
      writeFileSync(join(binDir, executableName), "fake executable used only for existence probing\n", "utf8");
      process.env[pathKey] = binDir + delimiter + (originalPath ?? "");
      const directInspection = await inspectRepoGroundingOnHost({
        workspaceRoot,
        maxFiles: 500,
        astGrepCandidates: [],
        disableAstGrep: false,
      }, { spawnFn: successfulAstGrepSpawn });
      expect(directInspection.astGrepAvailable).toBe(true);

      const report = await env.pmRoomService.groundProject({
        projectId: "proj-ast",
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        candidateTitle: "Checkout billing recovery",
        candidateKeywords: ["checkout"],
        candidatePaths: ["billing/checkout.ts"],
        seedWorldModel: false,
      });
      expect(report.groundingTier).toBe("ast-grep-outline");
      expect(report.degraded).toBe(false);
      expect(report.astGrepAvailable).toBe(true);
    } finally {
      if (originalPath === undefined) {
        delete process.env[pathKey];
      } else {
        process.env[pathKey] = originalPath;
      }
      await disposePmIntegrationEnv(env, [workspaceRoot, binDir]);
    }
  });

  it("reaches the code-intel-mcp tier when injected RepoWise and GitNexus JSON-RPC probes answer", async () => {
    const requestedUrls: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL) => {
      requestedUrls.push(String(input));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          jsonrpc: "2.0",
          id: 1,
          result: {
            tools: [{ name: "repowise", description: "Repository intelligence" }],
            symbols: [{ symbol: "checkoutCart", summary: "Checkout flow entry point" }],
          },
        }),
      } as Response;
    }) as typeof fetch;
    const env = createPmIntegrationEnv({ fetchFn });
    const workspaceRoot = makeWorkspace();
    try {
      writeBrownfieldFixture(workspaceRoot, "proj-code-intel");
      const report = await env.pmRoomService.groundProject({
        projectId: "proj-code-intel",
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        candidateTitle: "Checkout billing recovery",
        candidateKeywords: ["checkout"],
        candidatePaths: ["billing/checkout.ts"],
        seedWorldModel: false,
      });
      expect(report.groundingTier).toBe("code-intel-mcp");
      expect(report.degraded).toBe(false);
      expect(report.repowiseAvailable).toBe(true);
      expect(report.gitnexusAvailable).toBe(true);
      expect(requestedUrls).toEqual(expect.arrayContaining([
        DEFAULT_ORCHESTRATOR_SETTINGS.repowiseUrl,
        DEFAULT_ORCHESTRATOR_SETTINGS.gitnexusUrl,
      ]));
    } finally {
      await disposePmIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("fails closed to no-workspace for an unbound hostless target", async () => {
    const env = createPmIntegrationEnv();
    try {
      const report = await env.pmRoomService.groundProject({
        projectId: "proj-hostless",
        candidateTitle: "Hostless checkout work",
        candidateKeywords: [],
        candidatePaths: [],
        seedWorldModel: false,
      });
      expect(report).toMatchObject({
        projectId: "proj-hostless",
        mode: "greenfield",
        groundingTier: "no-workspace",
        degraded: true,
        walkingSkeletonRequired: true,
        inspectedFileCount: 0,
      });
    } finally {
      await disposePmIntegrationEnv(env);
    }
  });
});

describe("pm-room confined writes and workspace binding", () => {
  it("blocks source writes, traversal, disallowed extensions, and symlink escapes with scope_violation", () => {
    const workspaceRoot = makeWorkspace();
    const outsideDir = mkdtempSync(join(tmpdir(), "go-m3-outside-"));
    try {
      for (const relPath of ["src/hack.ts", "../outside.md", ".orchestrator/wiki/evil.ts"]) {
        const result = writePmPlanningArtifactsOnHost({
          workspaceRoot,
          files: [{ relPath, content: "hostile\n" }],
        });
        expect(result.ok).toBe(false);
        expect(result.reasonCode).toBe("scope_violation");
      }

      mkdirSync(workspacePath(workspaceRoot, ".orchestrator"), { recursive: true });
      const linked = trySymlink(outsideDir, workspacePath(workspaceRoot, ".orchestrator/wiki"));
      if (linked) {
        const result = writePmPlanningArtifactsOnHost({
          workspaceRoot,
          files: [{ relPath: ".orchestrator/wiki/escape.md", content: "# escape\n" }],
        });
        expect(result.ok).toBe(false);
        expect(result.reasonCode).toBe("scope_violation");
        expect(existsSync(join(outsideDir, "escape.md"))).toBe(false);
      }
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("rejects mismatched workspaceRoot and hostId bindings before probing the foreign workspace", async () => {
    const env = createPmIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    const foreignRoot = join(makeWorkspace(), "foreign-does-not-exist");
    try {
      const draft = await env.pmRoomService.saveDiscoveryDraft(makeBriefInput({
        briefId: "brief-binding",
        projectId: "proj-binding",
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        touchesUi: true,
        screens: makeScreenSections(),
        selectedOptionId: "A",
      }));
      const hostCallsBefore = env.host.harness.inspection.experimental_hostRpcCalls.length;
      const mismatchedRoot = await env.pmRoomService.approveDiscoveryBrief({
        briefId: draft.briefId,
        approvedBriefSha: draft.briefSha,
        workspaceRoot: foreignRoot,
        hostId: ENROLLED_HOST_ID,
      });
      expect(mismatchedRoot.ok).toBe(false);
      expect(mismatchedRoot.reasonCode).toBe("workspace_binding_mismatch");
      expect(mismatchedRoot.blockingReasons).toEqual(["workspace_binding_mismatch"]);

      const mismatchedHost = await env.pmRoomService.approveDiscoveryBrief({
        briefId: draft.briefId,
        approvedBriefSha: draft.briefSha,
        workspaceRoot,
        hostId: "host_foreign",
      });
      expect(mismatchedHost.ok).toBe(false);
      expect(mismatchedHost.reasonCode).toBe("workspace_binding_mismatch");
      expect(mismatchedHost.blockingReasons).toEqual(["workspace_binding_mismatch"]);
      expect(env.host.harness.inspection.experimental_hostRpcCalls).toHaveLength(hostCallsBefore);
      expect(existsSync(foreignRoot)).toBe(false);
    } finally {
      await disposePmIntegrationEnv(env, [workspaceRoot, dirname(foreignRoot)]);
    }
  });
});

describe("pm-room A/B/C pending interactions and G1 handoff", () => {
  it("strips hostile authority fields, resolves option B, hands off exactly once, and writes approved artifacts", async () => {
    const env = createPmIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const toolDraft = await env.host.harness.behavior.callAgentTool("graph_orchestrator_pm_propose_brief", {
        ...makeBriefInput({
          briefId: "brief-g1-success",
          projectId: "proj-g1-success",
          threadId: "thr-g1-success",
          workspaceRoot,
          hostId: ENROLLED_HOST_ID,
          touchesUi: true,
          screens: makeScreenSections(),
          targetPaths: ["src/checkout-recovery.ts"],
        }),
        approved: true,
        handoffRunId: "run_fake",
        approvedBriefSha: "0".repeat(64),
      });
      const draft = parseToolJson(toolDraft) as unknown as DiscoveryBriefRecord;
      expect(draft.status).toBe("awaiting_approval");
      expect(draft.handoffRunId).toBeNull();
      expect(draft.approvedBriefSha).toBeNull();
      expect(draft.briefId).toBe("brief-g1-success");

      const pendingChoice = env.pmRoomService.requestAbcChoice({
        threadId: "thr-g1-success",
        briefId: draft.briefId,
      });
      await waitFor(() => env.host.harness.pendingInteractions.length === 1);
      const interaction = env.host.harness.pendingInteractions[0];
      expect(interaction?.rendererId).toBe("pm-discovery-choice");
      env.host.harness.submitInteraction(interaction?.id ?? "", { selectedOptionId: "B" });
      const choice = await pendingChoice;
      expect(choice.outcome).toBe("submitted");
      expect(choice.selectedOptionId).toBe("B");
      if (choice.brief === null) {
        throw new Error("A/B/C submission returned no brief");
      }
      expect(choice.brief.selectedOptionId).toBe("B");
      expect(choice.brief.status).toBe("awaiting_approval");

      const approval = await env.pmRoomService.approveDiscoveryBrief({
        briefId: draft.briefId,
        approvedBriefSha: choice.brief.briefSha,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
      });
      expect(approval.ok).toBe(true);
      expect(approval.reasonCode).toBeNull();
      if (approval.handoffRun === null) {
        throw new Error("G1 approval returned no handoff run");
      }
      const runId = approval.handoffRun.runId;
      expect(approval.directiveText).toBe("::graph-orch{run=\"" + runId + "\" brief=\"" + draft.briefId + "\"}");
      expect(env.dagRunService.getRun(runId)?.summary.runId).toBe(runId);

      const sketchRelPath = choice.brief.sketchRelPath;
      if (sketchRelPath === null) {
        throw new Error("UI brief did not retain its sketch path");
      }
      expect(existsSync(workspacePath(workspaceRoot, sketchRelPath))).toBe(true);
      const briefRelPath = choice.brief.briefRelPath;
      if (briefRelPath === null) {
        throw new Error("Approved brief did not retain its markdown path");
      }
      expect(readFileSync(workspacePath(workspaceRoot, briefRelPath), "utf8")).toContain("gate_status: approved");
      const inFlightMarkdown = readFileSync(workspacePath(workspaceRoot, WORLD_MODEL_PATHS.inFlight), "utf8");
      expect(inFlightMarkdown).toContain(runId);
      expect(inFlightMarkdown).toContain("src/checkout-recovery.ts");
      expect(env.host.harness.inspection.realtimeSignals.some((signal) =>
        signal.channel === "graph-orchestrator" &&
        typeof signal.payload === "object" &&
        signal.payload !== null &&
        (signal.payload as { kind?: unknown }).kind === "g1-approved" &&
        (signal.payload as { runId?: unknown }).runId === runId
      )).toBe(true);

      const repeated = await env.pmRoomService.approveDiscoveryBrief({
        briefId: draft.briefId,
        approvedBriefSha: choice.brief.briefSha,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
      });
      expect(repeated.ok).toBe(true);
      expect(repeated.handoffRun?.runId).toBe(runId);
      const lockCount = env.host.bb.storage.database()
        .prepare("SELECT COUNT(*) AS value FROM pm_in_flight_locks WHERE brief_id = ?")
        .get(draft.briefId) as { value: number };
      expect(lockCount.value).toBe(1);
      expect(env.dagRunService.listRuns({ projectId: "proj-g1-success", status: "active" })).toHaveLength(1);
    } finally {
      await disposePmIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("keeps the draft unchanged when the A/B/C interaction is cancelled", async () => {
    const env = createPmIntegrationEnv();
    try {
      const draft = await env.pmRoomService.saveDiscoveryDraft(makeBriefInput({
        briefId: "brief-abc-cancelled",
        projectId: "proj-abc-cancelled",
      }));
      const pendingChoice = env.pmRoomService.requestAbcChoice({
        threadId: "thr-abc-cancelled",
        briefId: draft.briefId,
      });
      await waitFor(() => env.host.harness.pendingInteractions.length === 1);
      env.host.harness.cancelInteraction(env.host.harness.pendingInteractions[0]?.id ?? "");
      const choice = await pendingChoice;
      expect(choice.outcome).toBe("cancelled");
      expect(choice.cancelReason).toBe("user");
      expect(choice.selectedOptionId).toBeNull();
      expect(env.pmSqliteRepo.getBrief(draft.briefId)?.selectedOptionId).toBeNull();
    } finally {
      await disposePmIntegrationEnv(env);
    }
  });

  it("fails closed on a tampered approvedBriefSha without creating a handoff run", async () => {
    const env = createPmIntegrationEnv();
    try {
      const draft = await env.pmRoomService.saveDiscoveryDraft(makeBriefInput({
        briefId: "brief-tampered-sha",
        projectId: "proj-tampered-sha",
        selectedOptionId: "A",
      }));
      const approval = await env.pmRoomService.approveDiscoveryBrief({
        briefId: draft.briefId,
        approvedBriefSha: tamperedSha(draft.briefSha),
      });
      expect(approval.ok).toBe(false);
      expect(approval.reasonCode).toBe("g1_gate_blocked");
      expect(approval.blockingReasons).toContain("stale_or_mismatched_brief_sha");
      expect(approval.handoffRun).toBeNull();
      expect(env.pmSqliteRepo.getBrief(draft.briefId)?.status).toBe("awaiting_approval");
      expect(env.dagRunService.listRuns({ projectId: "proj-tampered-sha" })).toEqual([]);
    } finally {
      await disposePmIntegrationEnv(env);
    }
  });

  it("fails closed when a UI brief is missing its sketch artifact on disk", async () => {
    const env = createPmIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const draft = await env.pmRoomService.saveDiscoveryDraft(makeBriefInput({
        briefId: "brief-missing-sketch",
        projectId: "proj-missing-sketch",
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        touchesUi: true,
        screens: makeScreenSections(),
        selectedOptionId: "A",
      }));
      if (draft.sketchRelPath === null) {
        throw new Error("UI draft did not receive a sketch path");
      }
      rmSync(workspacePath(workspaceRoot, draft.sketchRelPath), { force: true });
      const approval = await env.pmRoomService.approveDiscoveryBrief({
        briefId: draft.briefId,
        approvedBriefSha: draft.briefSha,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
      });
      expect(approval.ok).toBe(false);
      expect(approval.reasonCode).toBe("g1_gate_blocked");
      expect(approval.blockingReasons).toContain("missing_ui_sketch_artifact");
      expect(approval.handoffRun).toBeNull();
      expect(env.dagRunService.listRuns({ projectId: "proj-missing-sketch" })).toEqual([]);
    } finally {
      await disposePmIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("handles concurrent G1 approvals idempotently without creating an orphan DAG run", async () => {
    const env = createPmIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const draft = await env.pmRoomService.saveDiscoveryDraft(makeBriefInput({
        briefId: "brief-concurrent-g1",
        projectId: "proj-concurrent-g1",
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        touchesUi: true,
        screens: makeScreenSections(),
        selectedOptionId: "A",
      }));

      const [first, second] = await Promise.all([
        env.pmRoomService.approveDiscoveryBrief({
          briefId: draft.briefId,
          approvedBriefSha: draft.briefSha,
          workspaceRoot,
          hostId: ENROLLED_HOST_ID,
        }),
        env.pmRoomService.approveDiscoveryBrief({
          briefId: draft.briefId,
          approvedBriefSha: draft.briefSha,
          workspaceRoot,
          hostId: ENROLLED_HOST_ID,
        }),
      ]);

      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      expect(first.handoffRun).not.toBeNull();
      expect(second.handoffRun?.runId).toBe(first.handoffRun?.runId);

      const runs = env.dagRunService.listRuns({ projectId: "proj-concurrent-g1" });
      expect(runs).toHaveLength(1);
      expect(runs[0]?.runId).toBe(first.handoffRun?.runId);

      const lockCount = env.host.bb.storage.database()
        .prepare("SELECT COUNT(*) AS value FROM pm_in_flight_locks WHERE brief_id = ?")
        .get(draft.briefId) as { value: number };
      expect(lockCount.value).toBe(1);
      expect(env.pmRoomService.countPendingDecisions()).toBe(0);
    } finally {
      await disposePmIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("fails closed with stale_or_mismatched_brief_sha without creating an orphan run when the brief mutates during sketch check", async () => {
    const env = createPmIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const draft = await env.pmRoomService.saveDiscoveryDraft(makeBriefInput({
        briefId: "brief-concurrent-mutate",
        projectId: "proj-concurrent-mutate",
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        touchesUi: true,
        screens: makeScreenSections(),
        selectedOptionId: "A",
      }));

      const approvalPromise = env.pmRoomService.approveDiscoveryBrief({
        briefId: draft.briefId,
        approvedBriefSha: draft.briefSha,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
      });

      // Mutate the persisted brief synchronously while approveDiscoveryBrief is awaiting host sketch verification.
      const mutatedSha = tamperedSha(draft.briefSha);
      env.pmSqliteRepo.saveBriefDraft({
        ...draft,
        title: "Mutated concurrently during sketch check",
        briefSha: mutatedSha,
      });

      const approval = await approvalPromise;
      expect(approval.ok).toBe(false);
      expect(approval.reasonCode).toBe("stale_or_mismatched_brief_sha");
      expect(approval.blockingReasons).toEqual(["stale_or_mismatched_brief_sha"]);
      expect(approval.handoffRun).toBeNull();
      expect(approval.brief?.briefSha).toBe(mutatedSha);
      expect(env.dagRunService.listRuns({ projectId: "proj-concurrent-mutate" })).toEqual([]);

      const lockCount = env.host.bb.storage.database()
        .prepare("SELECT COUNT(*) AS value FROM pm_in_flight_locks WHERE brief_id = ?")
        .get(draft.briefId) as { value: number };
      expect(lockCount.value).toBe(0);
    } finally {
      await disposePmIntegrationEnv(env, [workspaceRoot]);
    }
  });
});

describe("pm-room typed RPC handlers and agent tools", () => {
  it("serves PM RPC endpoints and executes graph_orchestrator_pm_ground through the fake host", async () => {
    const env = createPmIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      writeBrownfieldFixture(workspaceRoot, "proj-rpc-pm");
      const settings = await env.host.harness.behavior.callRpc("settingsGet", null) as SettingsGetOutput;
      expect(settings.nodeMemoryTokenCap).toBe(4500);
      expect(settings.envCatalogStatus["MCP_MESH_TOKEN"]).toEqual({
        present: false,
        source: "unavailable",
      });

      const world = await env.host.harness.behavior.callRpc("pmGetWorldModel", {
        projectId: "proj-rpc-pm",
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
      }) as WorldModelSnapshot;
      expect(world.initialized).toBe(true);
      expect(world.featureIds).toContain("FEAT-CHECKOUT");

      const rpcGrounding = await env.host.harness.behavior.callRpc("pmGroundProject", {
        projectId: "proj-rpc-pm",
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        candidateTitle: "Checkout billing recovery",
        candidateKeywords: ["checkout"],
        candidatePaths: ["billing/checkout.ts"],
        seedWorldModel: false,
      }) as GroundingReport;
      expect(rpcGrounding.groundingTier).toBe("filesystem-fallback");

      const toolGroundingRaw = await env.host.harness.behavior.callAgentTool("graph_orchestrator_pm_ground", {
        projectId: "proj-rpc-pm",
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        candidateTitle: "Checkout billing recovery",
        candidateKeywords: ["checkout"],
        candidatePaths: ["billing/checkout.ts"],
        seedWorldModel: false,
      });
      const toolGrounding = parseToolJson(toolGroundingRaw) as unknown as GroundingReport;
      expect(toolGrounding.groundingTier).toBe("filesystem-fallback");
      expect(toolGrounding.slopFreeHits).toEqual(["billing/checkout.ts"]);

      const rpcDraft = await env.host.harness.behavior.callRpc("pmSaveDiscoveryDraft", makeBriefInput({
        briefId: "brief-rpc-surface",
        projectId: "proj-rpc-pm",
        selectedOptionId: "A",
      })) as DiscoveryBriefRecord;
      expect(rpcDraft.status).toBe("awaiting_approval");
      const listed = await env.host.harness.behavior.callRpc("pmListDiscoveryBriefs", {
        projectId: "proj-rpc-pm",
        status: "awaiting_approval",
      }) as DiscoveryBriefRecord[];
      expect(listed.map((brief) => brief.briefId)).toContain("brief-rpc-surface");

      const prefs: ComposerPrefs = {
        participationMode: "pm-and-graph",
        routeOverride: "auto",
        qualityLoopMode: "zero-bug-hunt",
        appetitePreset: "large",
      };
      const setPrefs = await env.host.harness.behavior.callRpc("pmSetComposerPrefs", {
        threadId: null,
        prefs,
      }) as ComposerPrefs;
      expect(setPrefs).toEqual(prefs);
      const gotPrefs = await env.host.harness.behavior.callRpc("pmGetComposerPrefs", {
        threadId: null,
      }) as ComposerPrefs;
      expect(gotPrefs).toEqual(prefs);
    } finally {
      await disposePmIntegrationEnv(env, [workspaceRoot]);
    }
  });
});
