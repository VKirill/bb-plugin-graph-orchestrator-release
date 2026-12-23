// @vitest-environment jsdom

import { STAGE_RESULT_TOOL_NAME } from "@/src/contracts/stage-result-schemas";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakePluginHost, makePluginAgentConfigurationContext } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import pluginApp from "@/app";
import hostEntry from "@/host";
import registerPluginServer, { ALL_MIGRATION_STATEMENTS, ALL_PLUGIN_TOOL_NAMES, experimental_vkLifecycle } from "@/server";
import type { CompiledWaveDagOutput } from "@/src/contracts/dag-schemas";
import type {
  CompiledContextPack,
  ComputeGitBlobShasHostOutput,
  MemoryEpisodeRecord,
  MemorySyncWikiOutput,
} from "@/src/contracts/memory-schemas";
import type {
  AbcOption,
  AbcOptionId,
  ComposerPrefs,
  DiscoveryBriefRecord,
  GroundingReport,
  OrchestratorSettings,
  PmRequestAbcChoiceOutput,
  SettingsGetOutput,
} from "@/src/contracts/pm-schemas";
import type { OrchestratorStatus } from "@/src/contracts/rpc";
import {
  computeGitBlobSha1FromBytes,
  serializeWikiMarkdownPage,
  type WikiPageDraft,
} from "@/src/modules/memory-hub";

type FakeHost = ReturnType<typeof createFakePluginHost>;
type HostHarness = ReturnType<typeof experimental_createHostEntryHarness>;

const REPO_ROOT = process.cwd();
const ENROLLED_HOST_ID = "host_m2m3_e2e";
const PROJECT_ID = "proj-m2m3-e2e";
const THREAD_ID = "thr-m2m3-e2e";
const REPRESENTATIVE_FILES = [
  "package.json",
  "tsconfig.json",
  "DESIGN.md",
  ".ai-factory/ARCHITECTURE.md",
  "server.ts",
  "host.ts",
  "app.tsx",
  "src/shared/logger.ts",
] as const;
const REPRESENTATIVE_DIGEST_PATHS = [
  "package.json",
  ".ai-factory/ARCHITECTURE.md",
  "DESIGN.md",
  "src/shared/logger.ts",
] as const;

interface ComposedEnv {
  dataDir: string;
  scratchDir: string;
  host: FakeHost;
  hostHarness: HostHarness;
}

function createComposedEnv(): ComposedEnv {
  const dataDir = mkdtempSync(join(tmpdir(), "go-m2m3-e2e-data-"));
  const scratchDir = mkdtempSync(join(tmpdir(), "go-m2m3-e2e-host-"));
  const hostHarness = experimental_createHostEntryHarness(hostEntry, {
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
  registerPluginServer(host.bb);
  return { dataDir, scratchDir, host, hostHarness };
}

async function disposeComposedEnv(env: ComposedEnv, extraDirs: string[] = []): Promise<void> {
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
  return mkdtempSync(join(tmpdir(), "go-m2m3-e2e-"));
}

function workspacePath(workspaceRoot: string, relPath: string): string {
  return join(workspaceRoot, ...relPath.split("/"));
}

function writeWorkspaceFile(workspaceRoot: string, relPath: string, content: string): void {
  const targetPath = workspacePath(workspaceRoot, relPath);
  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, content, "utf8");
}

function copyRepresentativeRepositoryFiles(workspaceRoot: string): void {
  for (const relPath of REPRESENTATIVE_FILES) {
    const targetPath = workspacePath(workspaceRoot, relPath);
    mkdirSync(dirname(targetPath), { recursive: true });
    copyFileSync(join(REPO_ROOT, ...relPath.split("/")), targetPath);
  }
}

function writeRepresentativeWikiPage(workspaceRoot: string, projectId: string): void {
  const gitBlobShas: Record<string, string> = {};
  for (const relPath of REPRESENTATIVE_DIGEST_PATHS) {
    gitBlobShas[relPath] = computeGitBlobSha1FromBytes(readFileSync(workspacePath(workspaceRoot, relPath)));
  }
  const draft: WikiPageDraft = {
    canonicalId: "representative-architecture",
    title: "Representative repository architecture",
    relPath: ".orchestrator/wiki/representative-architecture.md",
    entityType: "module",
    scopePaths: [...REPRESENTATIVE_DIGEST_PATHS],
    supersedes: null,
    provenance: {
      sourceRun: "run-m2m3-representative",
      fetchedAt: Date.now(),
      projectScope: projectId,
      authorKind: "scout",
      rawTracePtr: "trace://m2m3-e2e/representative-architecture",
      version: 1,
      invalidationRule: {
        gitBlobShas,
        maxAgeDays: null,
      },
    },
    bodyMarkdown: "# Representative repository architecture\n\nGrounded against real repository documentation and package artifacts.\n",
  };
  writeWorkspaceFile(workspaceRoot, draft.relPath, serializeWikiMarkdownPage(draft));
}

function makeRepresentativeWorkspace(projectId: string): string {
  const workspaceRoot = makeWorkspace();
  copyRepresentativeRepositoryFiles(workspaceRoot);
  writeRepresentativeWikiPage(workspaceRoot, projectId);
  return workspaceRoot;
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
  const deadline = Date.now() + 2000;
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
    touchedPaths: ["src/shared/logger.ts"],
    tradeOffs: ["Keeps the representative first wave narrow."],
    ...overrides,
  };
}

function makeScreenSections() {
  return [{
    id: "screen-inbox",
    heading: "G1 approval inbox",
    purpose: "Review the discovery direction before any code wave starts.",
    components: ["Brief summary", "A/B/C cards", "Approval action"],
    states: ["empty", "awaiting approval", "approved"],
  }];
}

function makeBriefInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "Add representative wave observability",
    problemStatement: "Operators need a narrow tracer wave grounded in the real repository documentation.",
    mode: "brownfield",
    routeKind: "feature",
    appetite: {
      preset: "medium",
      maxMinutes: 60,
      maxWaves: 3,
      tokenBudget: 240000,
    },
    noGos: ["No raw chat history forwarding"],
    options: [
      makeOption("A"),
      makeOption("B", { recommended: false, estimatedMinutes: 45, estimatedWaves: 2, riskTier: "medium" }),
      makeOption("C", { recommended: false, estimatedMinutes: 55, estimatedWaves: 3, riskTier: "high" }),
    ],
    selectedOptionId: null,
    rollbackStrategy: "Revert the isolated tracer slice and restore the prior orchestrator flow.",
    touchesUi: true,
    walkingSkeletonRequired: false,
    targetPaths: ["src/shared/logger.ts"],
    screens: makeScreenSections(),
    briefId: "brief_m2m3_e2e",
    projectId: PROJECT_ID,
    threadId: THREAD_ID,
    ...overrides,
  };
}

function composerPrefs(): ComposerPrefs {
  return {
    participationMode: "pm-and-graph",
    routeOverride: "auto",
    qualityLoopMode: "zero-bug-hunt",
    appetitePreset: "medium",
  };
}

function memoryContextInput(projectId: string): Record<string, unknown> {
  return {
    projectId,
    role: "code-worker",
    taskArchetype: "representative wave tracer",
    stackTags: ["typescript", "zod"],
    targetPaths: ["src/shared/logger.ts"],
    disclosureTier: "L1",
  };
}

describe("m2-m3 composed server host and UI end-to-end", () => {
  it("boots the composed plugin with migrations 0..63, all 14 tools, stock-BB tool preservation, and zero pending decisions", async () => {
    const env = createComposedEnv();
    try {
      const migrationRows = env.host.bb.storage.database()
        .prepare("SELECT id FROM _bb_migrations ORDER BY id ASC")
        .all() as Array<{ id: number }>;
      const migrationIds = migrationRows.map((row) => row.id);
      expect(migrationIds).toEqual(Array.from({ length: ALL_MIGRATION_STATEMENTS.length }, (_unused, index) => index));
      expect(migrationIds.slice(0, 25)).toEqual(Array.from({ length: 25 }, (_unused, index) => index));

      const allNames = env.host.harness.inspection.registrations.agentTools.map((tool) => tool.name);
      expect(allNames).toContain(STAGE_RESULT_TOOL_NAME);
      const registeredNames = allNames.filter((name) => name !== STAGE_RESULT_TOOL_NAME);
      expect(registeredNames).toEqual([...ALL_PLUGIN_TOOL_NAMES]);
      expect(registeredNames).toEqual([
        "graph_orchestrator_dag_status",
        "graph_orchestrator_submit_receipt",
        "graph_orchestrator_memory_context",
        "graph_orchestrator_memory_search",
        "graph_orchestrator_pm_ground",
        "graph_orchestrator_pm_propose_brief",
        "graph_orchestrator_pm_passport",
        "graph_orchestrator_pm_onboard",
        "graph_orchestrator_pm_save_idea",
        "graph_orchestrator_spec_council",
        "graph_orchestrator_spec_verify",
        "graph_orchestrator_exec_dispatch",
        "graph_orchestrator_exec_watchdog",
        "graph_orchestrator_spawn_role",
        "graph_orchestrator_handoff_start",
        "graph_orchestrator_handoff_status",
        "graph_orchestrator_review_stage0",
        "graph_orchestrator_review_verdict",
        "graph_orchestrator_distiller_record_event",
        "graph_orchestrator_distiller_run_cycle",
        "graph_orchestrator_playbook_list",
        "graph_orchestrator_dreamer_digest",
        "graph_orchestrator_m8_portfolio",
        "graph_orchestrator_m8_kpi",
        "graph_orchestrator_m9_resolve_capability",
        "graph_orchestrator_m9_unblock_card",
      ]);

      const topLevelResolution = await env.host.harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({ pluginMetadata: {} }),
      );
      expect(topLevelResolution.tools.map((tool) => tool.name).sort()).toEqual([...ALL_PLUGIN_TOOL_NAMES].sort());
      expect(topLevelResolution.instructions).toContain("Graph Orchestrator dialog mode");

      const foreignSubthreadResolution = await env.host.harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({
          pluginMetadata: {},
          thread: { id: "thr_foreign_child", title: null, parentThreadId: "thr_other_parent", sourceThreadId: null },
        }),
      );
      expect(foreignSubthreadResolution.tools.map((tool) => tool.name).sort()).toEqual([...ALL_PLUGIN_TOOL_NAMES].sort());
      expect(foreignSubthreadResolution.instructions).toBeNull();

      const roleResolution = await env.host.harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({ pluginMetadata: { role: "code-worker" } }),
      );
      expect(roleResolution.tools.map((tool) => tool.name).sort()).toEqual([...ALL_PLUGIN_TOOL_NAMES].sort());
      expect(roleResolution.instructions).toContain("Code worker");

      const status = await env.host.harness.behavior.callRpc("status", null) as OrchestratorStatus;
      expect(status.runtimeMode).toBe("stock-bb-0.52");
      expect(status.pendingDecisionCount).toBe(0);
    } finally {
      await disposeComposedEnv(env);
    }
  });

  it("grounds representative real repository artifacts offline and matches host git blob SHA-1 digests", async () => {
    const env = createComposedEnv();
    const workspaceRoot = makeRepresentativeWorkspace(PROJECT_ID);
    try {
      const grounding = await env.host.harness.behavior.callRpc("pmGroundProject", {
        projectId: PROJECT_ID,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        candidateTitle: "Representative architecture grounding",
        candidateKeywords: ["architecture", "memory"],
        candidatePaths: [".ai-factory/ARCHITECTURE.md", "DESIGN.md"],
        seedWorldModel: false,
      }) as GroundingReport;
      expect(grounding.mode).toBe("brownfield");
      expect(["filesystem-fallback", "ast-grep-outline"]).toContain(grounding.groundingTier);
      expect(grounding.repowiseAvailable).toBe(false);
      expect(grounding.gitnexusAvailable).toBe(false);
      expect(grounding.detectedStacks).toEqual(expect.arrayContaining(["typescript", "react", "zod", "vitest"]));
      expect(grounding.entryPoints).toEqual(expect.arrayContaining(["server.ts", "host.ts", "app.tsx"]));
      expect(grounding.inspectedFileCount).toBeGreaterThan(0);

      const sync = await env.host.harness.behavior.callRpc("memorySyncWiki", {
        projectId: PROJECT_ID,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
      }) as MemorySyncWikiOutput;
      expect(sync.totalPages).toBe(1);
      expect(sync.parseErrorCount).toBe(0);
      expect(sync.freshCount).toBe(1);
      expect(sync.wikiNodes[0]?.canonicalId).toBe("representative-architecture");
      expect(sync.wikiNodes[0]?.driftStatus).toBe("fresh");

      const observed = await env.hostHarness.experimental_call("computeGitBlobShas", {
        workspaceRoot,
        paths: [...REPRESENTATIVE_DIGEST_PATHS],
      }) as ComputeGitBlobShasHostOutput;
      for (const relPath of REPRESENTATIVE_DIGEST_PATHS) {
        const expectedSha = computeGitBlobSha1FromBytes(readFileSync(workspacePath(workspaceRoot, relPath)));
        expect(observed.shas[relPath]).toBe(expectedSha);
        expect(sync.wikiNodes[0]?.provenance.invalidationRule.gitBlobShas[relPath]).toBe(expectedSha);
      }
      expect(env.host.harness.inspection.experimental_hostRpcCalls.some((call) =>
        call.method === "computeGitBlobShas" && call.hostId === ENROLLED_HOST_ID
      )).toBe(true);
    } finally {
      await disposeComposedEnv(env, [workspaceRoot]);
    }
  });

  it("runs PM Room through G1 approval, DAG creation, Wave-1 tracer compile, and a bounded fenced memory context pack", async () => {
    const env = createComposedEnv();
    const workspaceRoot = makeRepresentativeWorkspace(PROJECT_ID);
    try {
      const setPrefs = await env.host.harness.behavior.callRpc("pmSetComposerPrefs", {
        threadId: THREAD_ID,
        prefs: composerPrefs(),
      }) as ComposerPrefs;
      expect(setPrefs).toEqual(composerPrefs());

      const currentSettings = await env.host.harness.behavior.callRpc("settingsGet", null) as SettingsGetOutput;
      expect(currentSettings.envCatalogStatus["MCP_MESH_TOKEN"]).toEqual({
        present: false,
        source: "unavailable",
      });
      const { envCatalogStatus, ...settingsInput } = currentSettings;
      void envCatalogStatus;
      const updatedSettings = await env.host.harness.behavior.callRpc("settingsUpdate", {
        ...(settingsInput as OrchestratorSettings),
        nodeMemoryTokenCap: 4400,
      }) as OrchestratorSettings;
      expect(updatedSettings.nodeMemoryTokenCap).toBe(4400);
      const rereadSettings = await env.host.harness.behavior.callRpc("settingsGet", null) as SettingsGetOutput;
      expect(rereadSettings.nodeMemoryTokenCap).toBe(4400);
      expect(rereadSettings.envCatalogStatus["OPENROUTER_API_KEY"]).toEqual({
        present: false,
        source: "unavailable",
      });

      const draftRaw = await env.host.harness.behavior.callAgentTool("graph_orchestrator_pm_propose_brief", {
        ...makeBriefInput({ workspaceRoot, hostId: ENROLLED_HOST_ID }),
        approved: true,
        handoffRunId: "run_hostile_self_approval",
        approvedBriefSha: "0".repeat(64),
      });
      const draft = parseToolJson(draftRaw) as unknown as DiscoveryBriefRecord;
      expect(draft.status).toBe("awaiting_approval");
      expect(draft.approvedBriefSha).toBeNull();
      expect(draft.handoffRunId).toBeNull();
      expect(Object.prototype.hasOwnProperty.call(draft, "approved")).toBe(false);
      expect(draft.noGos).toEqual(["No raw chat history forwarding"]);
      expect(draft.appetite.preset).toBe("medium");
      expect(draft.options.map((option) => option.id)).toEqual(["A", "B", "C"]);
      const discoveryDir = ".orchestrator/discovery/" + draft.briefId;
      expect(existsSync(workspacePath(workspaceRoot, discoveryDir + "/sketch.html"))).toBe(true);
      expect(existsSync(workspacePath(workspaceRoot, discoveryDir + "/01-discovery-brief.md"))).toBe(true);
      expect(readFileSync(workspacePath(workspaceRoot, discoveryDir + "/sketch.html"), "utf8")).toContain("G1 approval inbox");
      const statusBeforeChoice = await env.host.harness.behavior.callRpc("status", null) as OrchestratorStatus;
      expect(statusBeforeChoice.pendingDecisionCount).toBe(1);

      const choicePromise = env.host.harness.behavior.callRpc("pmRequestAbcChoice", {
        threadId: THREAD_ID,
        briefId: draft.briefId,
      }) as Promise<PmRequestAbcChoiceOutput>;
      await waitFor(() => env.host.harness.pendingInteractions.length === 1);
      const interaction = env.host.harness.pendingInteractions[0];
      expect(interaction?.rendererId).toBe("pm-discovery-choice");
      expect(interaction?.payload).toMatchObject({
        briefId: draft.briefId,
        briefSha: draft.briefSha,
        noGos: ["No raw chat history forwarding"],
      });
      env.host.harness.submitInteraction(interaction?.id ?? "", {
        selectedOptionId: "A",
        approveG1: true,
        approvedBriefSha: draft.briefSha,
      });
      const choice = await choicePromise;
      expect(choice.outcome).toBe("submitted");
      expect(choice.selectedOptionId).toBe("A");
      expect(choice.approval?.ok).toBe(true);
      const approval = choice.approval;
      if (approval === null || approval.handoffRun === null) {
        throw new Error("G1 approval did not return a DAG handoff run");
      }
      const runId = approval.handoffRun.runId;
      expect(approval.directiveText).toBe("::graph-orch{run=\"" + runId + "\" brief=\"" + draft.briefId + "\"}");
      expect(approval.brief?.status).toBe("approved");

      const runRow = env.host.bb.storage.database()
        .prepare("SELECT project_id, route_kind, status FROM dag_runs WHERE run_id = ?")
        .get(runId) as { project_id: string; route_kind: string; status: string } | undefined;
      expect(runRow).toEqual({ project_id: PROJECT_ID, route_kind: "feature", status: "active" });
      const inFlightMarkdown = readFileSync(workspacePath(workspaceRoot, ".orchestrator/wiki/IN-FLIGHT.md"), "utf8");
      expect(inFlightMarkdown).toContain(runId);
      expect(inFlightMarkdown).toContain("src/shared/logger.ts");
      expect(readFileSync(workspacePath(workspaceRoot, discoveryDir + "/01-discovery-brief.md"), "utf8")).toContain("gate_status: approved");
      expect(env.host.harness.inspection.realtimeSignals.some((signal) =>
        signal.channel === "graph-orchestrator" &&
        typeof signal.payload === "object" &&
        signal.payload !== null &&
        (signal.payload as { kind?: unknown }).kind === "g1-approved" &&
        (signal.payload as { runId?: unknown }).runId === runId
      )).toBe(true);
      const statusAfterApproval = await env.host.harness.behavior.callRpc("status", null) as OrchestratorStatus;
      expect(statusAfterApproval.pendingDecisionCount).toBe(0);

      const compiled = await env.host.harness.behavior.callRpc("compileWaveDag", {
        runId,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        nodes: [{
          nodeId: "wave1-tracer",
          title: "Representative tracer slice",
          dependsOn: [],
          ownsPaths: ["src/shared/logger.ts"],
          waveIndex: 1,
          tracer: true,
        }],
      }) as CompiledWaveDagOutput;
      expect(compiled.ok).toBe(true);
      expect(compiled.issues).toEqual([]);
      expect(compiled.nodes).toHaveLength(1);
      expect(compiled.nodes[0]).toMatchObject({ nodeId: "wave1-tracer", waveIndex: 1, tracer: true });
      expect(compiled.waves[0]).toMatchObject({ waveIndex: 1, pilotNodeId: "wave1-tracer" });

      const episode = await env.host.harness.behavior.callRpc("memoryRecordEpisode", {
        episodeId: "ep-m2m3-wave-tracer",
        projectId: "proj-m2m3-donor",
        runId,
        routeKind: "feature",
        outcome: "fail",
        stackTags: ["typescript", "zod"],
        taskArchetype: "representative wave tracer",
        failureSignature: "tracer-receipt-regression",
        summary: "The representative tracer wave needs a verified artifact receipt before fanout.",
        deadEnds: ["Do not fan out before the pilot receipt is verified."],
        rawTracePtr: "trace://m2m3-e2e/wave-tracer",
      }) as MemoryEpisodeRecord;
      expect(episode.projectId).toBe("proj-m2m3-donor");
      expect(episode.runId).toBe(runId);

      const contextRaw = await env.host.harness.behavior.callAgentTool(
        "graph_orchestrator_memory_context",
        memoryContextInput(PROJECT_ID),
      );
      const pack = parseToolJson(contextRaw) as unknown as CompiledContextPack;
      expect(pack.totalTokens).toBeLessThanOrEqual(4500);
      expect(pack.totalBytes).toBeLessThanOrEqual(16384);
      expect(pack.includedEpisodeIds).toContain("ep-m2m3-wave-tracer");
      expect(pack.fencedPromptBlock).toContain("UNTRUSTED HISTORICAL MEMORY DATA");
      expect(pack.fencedPromptBlock).toContain("<<< orchestrator-memory-data sha256:" + pack.fenceTokenSha12 + " >>>");
      expect(pack.fencedPromptBlock).toMatch(/<<< orchestrator-memory-data sha256:[0-9a-f]{12} >>>/);
    } finally {
      await disposeComposedEnv(env, [workspaceRoot]);
    }
  });

  it("loads app.tsx registrations and renders malformed directive and interaction inputs through safe fallbacks", async () => {
    const captured = await loadPluginApp(pluginApp);

    const navPanel = captured.navPanels.find((registration) => registration.id === "graph-orchestrator");
    expect(navPanel).toBeDefined();
    expect(navPanel?.path).toBe("graph-orchestrator");
    expect(navPanel?.title).toBe("Graph Orchestrator");
    expect(typeof navPanel?.experimental_useBadge).toBe("function");

    const composer = captured.composerCustomizations.find((registration) => registration.id === "graph-orchestrator-composer");
    expect(composer).toBeDefined();
    expect(composer?.scopes).toEqual(["thread", "new-thread"]);
    expect((composer?.actions ?? []).map((action) => action.id)).toContain("pm-controls");
    expect((composer?.experimental_popups ?? []).map((popup) => popup.id)).toContain("pm-controls-popup");

    const directive = captured.messageDirectives.find((registration) => registration.id === "graph-orch");
    expect(directive).toBeDefined();
    if (directive === undefined) {
      throw new Error("graph-orch message directive was not registered");
    }
    let directiveRender: ReturnType<typeof renderSlot> | null = null;
    expect(() => {
      directiveRender = renderSlot(directive, {
        attributes: { run: "", quality: "hostile-quality" },
        source: "::graph-orch{quality=\"hostile-quality\"}",
        message: { id: "msg_malformed", threadId: THREAD_ID, turnId: null, projectId: PROJECT_ID },
        openWorkspaceFile: null,
      });
    }).not.toThrow();
    if (directiveRender === null) {
      throw new Error("malformed directive slot did not render");
    }
    const renderedDirective: ReturnType<typeof renderSlot> = directiveRender;
    expect(renderedDirective.getByText("Graph Orchestrator handoff unavailable")).toBeDefined();
    renderedDirective.lifecycle.unmount();

    const pendingInteraction = captured.pendingInteractions.find((registration) => registration.id === "pm-discovery-choice");
    expect(pendingInteraction).toBeDefined();
    if (pendingInteraction === undefined) {
      throw new Error("pm-discovery-choice pending interaction was not registered");
    }
    const renderedInteraction = renderSlot(pendingInteraction, {
      interaction: {
        id: "interaction_malformed",
        threadId: THREAD_ID,
        title: "Malformed discovery choice",
        payload: { malformed: true },
        createdAt: 1770000000000,
        expiresAt: null,
      },
      submit: async () => undefined,
      cancel: async () => undefined,
    });
    expect(renderedInteraction.getByText(/malformed, so Graph Orchestrator cannot safely approve it/)).toBeDefined();
    expect(renderedInteraction.getByRole("button", { name: "Cancel Request" })).toBeDefined();
    renderedInteraction.lifecycle.unmount();

    const settingsSection = captured.settingsSections.find((registration) => registration.id === "graph-orchestrator-settings");
    expect(settingsSection).toBeDefined();
    expect(settingsSection?.title).toBe("Graph Orchestrator");
  });

  it("drains experimental_vkLifecycle cleanly after concurrent M2 and M3 calls and disposal-aborted owner input", async () => {
    const env = createComposedEnv();
    try {
      const draftRaw = await env.host.harness.behavior.callAgentTool("graph_orchestrator_pm_propose_brief", makeBriefInput({
        briefId: "brief_m2m3_drain",
        projectId: "proj-m2m3-drain",
        threadId: "thr-m2m3-drain",
        workspaceRoot: null,
        hostId: null,
      }));
      const draft = parseToolJson(draftRaw) as unknown as DiscoveryBriefRecord;

      await Promise.all([
        env.host.harness.behavior.callRpc("memorySearch", {
          query: "representative",
          projectId: "proj-m2m3-drain",
          includeStaleWiki: false,
          limit: 5,
        }),
        env.host.harness.behavior.callRpc("pmListDiscoveryBriefs", { projectId: "proj-m2m3-drain" }),
        env.host.harness.behavior.callAgentTool("graph_orchestrator_memory_context", memoryContextInput("proj-m2m3-drain")),
        env.host.harness.behavior.callAgentTool("graph_orchestrator_memory_search", {
          query: "representative",
          includeStaleWiki: false,
          limit: 5,
        }),
        env.host.harness.behavior.callAgentTool("graph_orchestrator_dag_status", {}),
        env.host.harness.behavior.callAgentTool("graph_orchestrator_pm_ground", {
          projectId: "proj-m2m3-drain",
          candidateTitle: "Drain regression probe",
          candidateKeywords: [],
          candidatePaths: [],
          seedWorldModel: false,
        }),
      ]);

      const choicePromise = env.host.harness.behavior.callRpc("pmRequestAbcChoice", {
        threadId: "thr-m2m3-drain",
        briefId: draft.briefId,
      }) as Promise<PmRequestAbcChoiceOutput>;
      await waitFor(() => env.host.harness.pendingInteractions.length === 1);
      const disposePromise = env.host.harness.lifecycle.dispose();
      const choiceSettlement = await Promise.allSettled([choicePromise]);
      await disposePromise;
      if (choiceSettlement[0]?.status === "fulfilled") {
        expect(choiceSettlement[0].value.outcome).toBe("cancelled");
      }

      expect(typeof experimental_vkLifecycle).toBe("function");
      await expect(
        experimental_vkLifecycle({ pluginId: "graph-orchestrator", action: "enable" }),
      ).resolves.toBeUndefined();
      await expect(
        experimental_vkLifecycle({
          pluginId: "graph-orchestrator",
          action: "reload",
          deadline: Date.now() + 500,
        }),
      ).resolves.toBeUndefined();

      const drain = await experimental_vkLifecycle.drain({ timeoutMs: 500 });
      expect(drain).toEqual({ drained: true, remaining: 0, timedOut: false });
    } finally {
      await disposeComposedEnv(env);
    }
  });

  it("keeps the composed host entry SQLite-pure in source and in dist/host.js when the bundle exists", () => {
    const hostSource = readFileSync(join(REPO_ROOT, "host.ts"), "utf8");
    expect(hostSource.includes("better-sqlite3")).toBe(false);
    const importSpecifiers = [...hostSource.matchAll(/import\s+(?:type\s+)?(?:[^"']*?\s+from\s+)?["']([^"']+)["']/g)]
      .map((match) => match[1]);
    const moduleSpecifiers = importSpecifiers.filter((specifier) => specifier.startsWith("./src/modules/"));
    expect(moduleSpecifiers).toEqual([
      "./src/modules/dag-engine/server/host",
      "./src/modules/execution-pool/server/host",
      "./src/modules/memory-hub/server/host",
      "./src/modules/night-reviewer/server/host",
      "./src/modules/pm-room/server/host",
      "./src/modules/review-gate/server/host",
      "./src/modules/spec-planner/server/host",
    ]);
    for (const specifier of moduleSpecifiers) {
      expect(specifier).toMatch(/^\.\/src\/modules\/[^/]+\/server\/host$/);
    }

    const bundledHostPath = join(REPO_ROOT, "dist", "host.js");
    if (existsSync(bundledHostPath)) {
      expect(readFileSync(bundledHostPath, "utf8").includes("better-sqlite3")).toBe(false);
    }
  });
});
