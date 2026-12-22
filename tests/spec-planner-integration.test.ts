import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PluginAgentToolContext } from "@get-bb/plugin-sdk";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { m4HostContract } from "@/src/contracts/host";
import { m4RpcContract, specRpcContract } from "@/src/contracts/rpc";
import type {
  AdrRef,
  ChairmanScopeTiers,
  CouncilLayerComponent,
  PlanCriticVerdict,
  SmartDagNodeDraft,
  SpecDocumentRecord,
  SpecForkDagCallInput,
  SpecForkDagOutput,
  SpecGenerateDocCallInput,
  SpecGetRunArtifactsOutput,
  SpecRunCouncilCallInput,
  SpecRunCouncilOutput,
  SpecSubmitCriticCallInput,
  SpecVerifyTddLockCallInput,
  SpecVerifyTddLockOutput,
  StratifiedCouncilConfig,
  TddFailFirstHostInput,
  WriteSpecArtifactsHostInput,
  WriteSpecArtifactsHostOutput,
  TddFailFirstHostOutput,
  ValidationPromise,
} from "@/src/contracts/spec-schemas";
import {
  createCoreBridgeService,
  type CoreBridgeService,
} from "@/src/modules/core-bridge/server";
import {
  createDagRunService,
  createDagSqliteRepo,
  createHostClientRepo,
  type DagRunService,
  type HostClientRepo,
} from "@/src/modules/dag-engine/server";
import {
  canonicalizeWorkspacePaths,
  probeHostEnvironment,
  verifyDiskArtifactReceipt,
} from "@/src/modules/dag-engine/server/host";
import { createMemoryHostHandlers } from "@/src/modules/memory-hub/server/host";
import {
  inspectRepoGroundingOnHost,
  createPmHostHandlers,
} from "@/src/modules/pm-room/server/host";
import {
  computeCanonicalSpecSha256,
  renderSpecMarkdown,
  validateApprovedTddCommand,
} from "@/src/modules/spec-planner";
import {
  SPEC_PLANNER_MIGRATION_STATEMENTS,
  createSpecHostClientRepo,
  createSpecPlannerService,
  createSpecPlannerSqliteRepo,
  createSpecRpcHandlers,
  registerSpecTools,
  type SpecHostCaller,
  type SpecPlannerService,
  type SpecPlannerSqliteRepo,
} from "@/src/modules/spec-planner/server";
import {
  createSpecHostHandlers,
  runTddFailFirstOnHost,
} from "@/src/modules/spec-planner/server/host";

type FakeHost = ReturnType<typeof createFakePluginHost>;
type HostHarness = ReturnType<typeof experimental_createHostEntryHarness>;

const ENROLLED_HOST_ID = "host_spec_integration";
const TEST_NOW_MS = 1770000000000;
const GENERATED_AT_ISO = new Date(TEST_NOW_MS).toISOString();
const SPEC_PROMISE_IDS = [
  "data-schema",
  "api-rpc",
  "behavior-flow",
  "ui-screen",
  "ops-hardening",
];

const memoryHostHandlers = createMemoryHostHandlers();
const pmHostHandlers = createPmHostHandlers();
const specHostHandlers = createSpecHostHandlers();
let malformedSpecWriteOutputForVersion: number | null = null;

function createSpecIntegrationHostWorker() {
  return experimental_defineHostEntry({
    contract: m4HostContract,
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
      async inspectRepoGrounding(input) {
        return inspectRepoGroundingOnHost(input);
      },
      inspectProjectRules: pmHostHandlers.inspectProjectRules,
      writePmPlanningArtifacts: pmHostHandlers.writePmPlanningArtifacts,
      async writeSpecArtifacts(input) {
        const output = await specHostHandlers.writeSpecArtifacts(input);
        if (malformedSpecWriteOutputForVersion === input.version) {
          return {
            ...output,
            baseCommitSha: 101,
          } as unknown as WriteSpecArtifactsHostOutput;
        }
        return output;
      },
      runTddFailFirst: specHostHandlers.runTddFailFirst,
    },
  });
}

interface SpecIntegrationEnv {
  dataDir: string;
  scratchDir: string;
  host: FakeHost;
  hostHarness: HostHarness;
  coreBridgeService: CoreBridgeService;
  dagRunService: DagRunService;
  specSqliteRepo: SpecPlannerSqliteRepo;
  specPlannerService: SpecPlannerService;
}

function createSpecIntegrationEnv(options?: { migrate?: boolean }): SpecIntegrationEnv {
  const dataDir = mkdtempSync(join(tmpdir(), "go-spec-int-data-"));
  const scratchDir = mkdtempSync(join(tmpdir(), "go-spec-int-host-"));
  const hostHarness = experimental_createHostEntryHarness(
    createSpecIntegrationHostWorker(),
    { experimental_paths: { dataDir: scratchDir, tempDir: scratchDir } },
  );
  const forward = hostHarness as unknown as {
    experimental_call: (method: string, input: unknown) => Promise<unknown>;
  };
  const host = createFakePluginHost({
    dataDir,
    pluginId: "graph-orchestrator",
    experimental_callHostRpc: async call => forward.experimental_call(call.method, call.input),
  });
  const spawnedThreads = new Map<string, Record<string, unknown>>();
  let nextThreadIndex = 0;
  const fakeThreadsArea = {
    async spawn(input: {
      projectId: string;
      prompt?: string;
      title?: string;
      pluginMetadata?: Record<string, unknown>;
    }) {
      nextThreadIndex += 1;
      const threadId = "thr-spec-integration-" + String(nextThreadIndex);
      const thread = {
        id: threadId,
        threadId,
        projectId: input.projectId,
        title: input.title ?? null,
        createdAt: Date.now(),
        archivedAt: null,
        deletedAt: null,
        pluginMetadata: input.pluginMetadata ?? {},
      };
      spawnedThreads.set(threadId, thread);
      return thread;
    },
    async get(input: { threadId: string }) {
      const thread = spawnedThreads.get(input.threadId);
      if (thread === undefined) {
        throw new Error("Unknown fake thread: " + input.threadId);
      }
      return thread;
    },
  };
  Object.defineProperty(host.bb, "sdk", {
    configurable: true,
    value: { threads: fakeThreadsArea },
  });

  const coreBridgeService = createCoreBridgeService(host.bb);
  const specSqliteRepo = createSpecPlannerSqliteRepo(host.bb);
  if (options?.migrate !== false) {
    specSqliteRepo.migrate();
  }
  const dagSqliteRepo = createDagSqliteRepo(host.bb);
  const dagHostClientRepo = createHostClientRepo(host.bb);
  const dagRunService = createDagRunService({
    sqliteRepo: dagSqliteRepo,
    hostClientRepo: dagHostClientRepo,
    featureExecutionGate: runId => specSqliteRepo.evaluateFeatureExecutionGate(runId),
  });
  const specHostCaller = createSpecHostClientRepo(host.bb);
  const specPlannerService = createSpecPlannerService({
    sqliteRepo: specSqliteRepo,
    hostCaller: specHostCaller,
    coreBridgeService,
    dagRunService,
    nowFn: () => TEST_NOW_MS,
  });

  host.bb.rpc.register(specRpcContract, createSpecRpcHandlers({
    specPlannerService,
    coreBridgeService,
  }));
  registerSpecTools(host.bb, {
    specPlannerService,
    coreBridgeService,
  });

  return {
    dataDir,
    scratchDir,
    host,
    hostHarness,
    coreBridgeService,
    dagRunService,
    specSqliteRepo,
    specPlannerService,
  };
}

async function disposeSpecIntegrationEnv(env: SpecIntegrationEnv, extraDirs: string[] = []): Promise<void> {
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

function initCleanGitRepo(workspaceRoot: string): void {
  mkdirSync(workspacePath(workspaceRoot, "tests"), { recursive: true });
  writeFileSync(workspacePath(workspaceRoot, "tests/promise-red.mjs"), "process.exit(1);\n");
  writeFileSync(workspacePath(workspaceRoot, "tests/promise-slow-red.mjs"), "setTimeout(() => process.exit(1), 180);\n");
  writeFileSync(workspacePath(workspaceRoot, "tests/promise-green.mjs"), "process.exit(0);\n");
  writeFileSync(workspacePath(workspaceRoot, "tests/regression-ok.mjs"), "process.exit(0);\n");
  writeFileSync(workspacePath(workspaceRoot, "tests/regression-fail.mjs"), "process.exit(1);\n");
  writeFileSync(
    workspacePath(workspaceRoot, "tests/secret-json-red.mjs"),
    "console.log('{\"password\":\"DUMMY_VALUE\",\"apiKey\":\"secret-xyz\"}');\nprocess.exit(1);\n",
  );
  writeFileSync(
    workspacePath(workspaceRoot, "tests/secret-nested-red.mjs"),
    "console.log('{\"nested\":{\"password\":\"DUMMY_NESTED_SECRET\"}}');\nprocess.exit(1);\n",
  );
  writeFileSync(
    workspacePath(workspaceRoot, "tests/import-missing.mjs"),
    "import \"./definitely-missing-module.mjs\";\n",
  );
  writeFileSync(
    workspacePath(workspaceRoot, "tests/dirtying-red.mjs"),
    [
      "import { mkdirSync, writeFileSync } from \"node:fs\";",
      "mkdirSync(\"src\", { recursive: true });",
      "writeFileSync(\"src/tdd-dirty.txt\", \"dirty\");",
      "process.exit(1);",
      "",
    ].join("\n"),
  );
  writeFileSync(
    workspacePath(workspaceRoot, "tests/env-probe.mjs"),
    [
      "const secret = process.env.TEST_SECRET_API_KEY ?? \"\";",
      "console.log(\"child-env-probe=\" + (secret === \"\" ? \"no\" : \"yes\"));",
      "console.log(\"literal-token sk-secret1234567890\");",
      "console.error(\"TEST_SECRET_API_KEY=sk-secret1234567890\");",
      "process.exit(1);",
      "",
    ].join("\n"),
  );
  writeFileSync(
    workspacePath(workspaceRoot, "tests/secret-log-red.mjs"),
    [
      "console.log('log: password=DUMMY');",
      "console.log('{\"nested\":{\"password\":\"DUMMY_NESTED_SECRET\"}}');",
      "console.error('Warning: api_key=DUMMY');",
      "process.exit(1);",
      "",
    ].join("\n"),
  );
  execFileSync("git", ["init", "-q"], { cwd: workspaceRoot });
  execFileSync("git", ["config", "user.email", "spec-tests@example.invalid"], { cwd: workspaceRoot });
  execFileSync("git", ["config", "user.name", "Spec Tests"], { cwd: workspaceRoot });
  execFileSync("git", ["add", "."], { cwd: workspaceRoot });
  execFileSync("git", ["commit", "-q", "-m", "initial test fixture"], { cwd: workspaceRoot });
}

function makeWorkspace(): string {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "go-spec-int-"));
  initCleanGitRepo(workspaceRoot);
  return workspaceRoot;
}

function gitHead(workspaceRoot: string): string {
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: workspaceRoot,
    encoding: "utf8",
  }).trim();
}

function workspacePath(workspaceRoot: string, relPath: string): string {
  return join(workspaceRoot, ...relPath.split("/"));
}

function writeWorkspaceFile(workspaceRoot: string, relPath: string, content: string): void {
  const absolutePath = workspacePath(workspaceRoot, relPath);
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, content);
}

function commitWorkspacePath(workspaceRoot: string, relPath: string, message: string): void {
  execFileSync("git", ["add", "--", relPath], { cwd: workspaceRoot });
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: workspaceRoot });
}

function createRun(env: SpecIntegrationEnv, runId: string, routeKind: "feature" | "fix" | "docs" | "research" = "feature"): void {
  env.dagRunService.createRun({
    runId,
    projectId: "proj-" + runId,
    title: "Spec integration run " + runId,
    routeKind,
    projectMode: "brownfield",
  });
}

function makePromise(
  promiseId: string,
  overrides: Partial<ValidationPromise> = {},
): ValidationPromise {
  return {
    promiseId,
    earsOrGwt: "When the slice is complete, the promise check shall prove " + promiseId + ".",
    checkCommand: "node",
    checkArgv: ["tests/promise-red.mjs"],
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

function makeValidationContract(
  overridesByPromise: Partial<Record<string, Partial<ValidationPromise>>> = {},
): ValidationPromise[] {
  return SPEC_PROMISE_IDS.map(promiseId => makePromise(promiseId, overridesByPromise[promiseId] ?? {}));
}

function makeUniformValidationContract(checkArgv: readonly string[]): ValidationPromise[] {
  const overrides = Object.fromEntries(
    SPEC_PROMISE_IDS.map(promiseId => [promiseId, { checkArgv: [...checkArgv] }]),
  ) as Partial<Record<string, Partial<ValidationPromise>>>;
  return makeValidationContract(overrides);
}

function makeSynthesis(overrides: Partial<ChairmanScopeTiers> = {}): ChairmanScopeTiers {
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
    validationContract: makeValidationContract(),
    adrRefs: [makeAdr()],
    ...overrides,
  };
}

function makeCouncilConfig(proposerCount = 5): StratifiedCouncilConfig {
  const providerGroups = ["anthropic", "openai", "google"];
  const proposers: CouncilLayerComponent[] = Array.from({ length: proposerCount }, (_unused, index) => {
    const providerGroup = providerGroups[index % providerGroups.length] as string;
    return {
      role: "proposer",
      model: providerGroup + "-proposer-" + String(index),
      providerGroup,
      temperature: 0.2,
      maxTokens: 4096,
      samples: 1,
    };
  });
  return {
    proposerCount,
    layers: [
      proposers,
      [
        {
          role: "blind_critic",
          model: "google-blind-critic",
          providerGroup: "google",
          temperature: 0,
          maxTokens: 4096,
          samples: 1,
        },
        {
          role: "blind_critic",
          model: "meta-blind-critic",
          providerGroup: "meta",
          temperature: 0,
          maxTokens: 4096,
          samples: 1,
        },
      ],
    ],
    weaverTopK: 5,
    chairmanModel: "claude-chairman",
    anonymizeStage2: true,
  };
}

function councilLabels(count: number): string[] {
  return Array.from({ length: count }, (_unused, index) =>
    "Response " + String.fromCharCode("A".charCodeAt(0) + index));
}

function makeCouncilProposals(count = 5) {
  const providerGroups = ["anthropic", "openai", "google"];
  return Array.from({ length: count }, (_unused, index) => {
    const providerGroup = providerGroups[index % providerGroups.length] as string;
    return {
      modelId: providerGroup + "-proposer-" + String(index),
      providerGroup,
      summary: "Executable implementation proposal " + String(index),
      proposedPromises: [makePromise("data-schema")],
      proposedNoGos: ["Do not broaden scope beyond the approved slice."],
      proposedAdrs: [makeAdr()],
      estimatedLocDelta: 120 + index,
    };
  });
}

function makeVariantCouncilProposals(count = 5) {
  return makeCouncilProposals(count).map((proposal, index) => ({
    ...proposal,
    summary: proposal.summary + " cache-variant",
    proposedPromises: [makePromise("data-schema-cache-variant-" + String(index))],
    estimatedLocDelta: proposal.estimatedLocDelta + 1000,
  }));
}

function makeCouncilInput(
  runId: string,
  overrides: Partial<SpecRunCouncilCallInput> = {},
): SpecRunCouncilCallInput {
  const labels = councilLabels(5);
  return {
    runId,
    gateStage: "G2_spec",
    promptContext: "Design the smallest executable graph-orchestrator slice.",
    config: makeCouncilConfig(5),
    proposals: makeCouncilProposals(5),
    critiques: [
      {
        criticModelId: "google-blind-critic",
        criticProviderGroup: "google",
        ranking: labels,
        rationale: "Prefer narrow executable scope.",
      },
      {
        criticModelId: "meta-blind-critic",
        criticProviderGroup: "meta",
        ranking: [...labels].reverse(),
        rationale: "Prefer operational simplicity.",
      },
    ],
    chairmanSynthesis: makeSynthesis(),
    ...overrides,
  };
}

function makeDocInput(runId: string, workspaceRoot: string): SpecGenerateDocCallInput {
  return {
    runId,
    workspaceRoot,
    hostId: ENROLLED_HOST_ID,
    title: "Spec integration executable slice",
    scopeTier: "S2_V1",
    synthesis: makeSynthesis(),
  };
}

function makeNode(nodeId: string, overrides: Partial<SmartDagNodeDraft> = {}): SmartDagNodeDraft {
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

function makeParentNodes(): SmartDagNodeDraft[] {
  return [
    makeNode("root", {
      tracer: true,
      specPromiseIds: ["data-schema", "api-rpc"],
    }),
    makeNode("middle", {
      dependsOn: ["root"],
      specPromiseIds: ["behavior-flow"],
    }),
    makeNode("leaf", {
      dependsOn: ["middle"],
      specPromiseIds: ["ui-screen"],
    }),
  ];
}

function makeCriticInput(
  runId: string,
  overrides: Partial<SpecSubmitCriticCallInput> = {},
): SpecSubmitCriticCallInput {
  return {
    runId,
    chairmanModel: "claude-chairman",
    chairmanProviderGroup: "anthropic",
    criticModel: "gpt-5",
    criticProviderGroup: "openai",
    synthesis: makeSynthesis(),
    dagNodeIds: ["root", "middle", "leaf", "extra"],
    nodePromiseMap: {
      root: ["data-schema", "api-rpc"],
      middle: ["behavior-flow"],
      leaf: ["ui-screen"],
      extra: ["ops-hardening"],
    },
    estimatedLocDelta: 1000,
    ...overrides,
  };
}

function makeContractChecks(spec: SpecDocumentRecord): Array<{
  promiseId: string;
  label: string;
  argv: string[];
  timeoutMs: number;
}> {
  return spec.validationContract
    .filter(promise => promise.mustFailBeforeWork)
    .map(promise => ({
      promiseId: promise.promiseId,
      label: promise.promiseId,
      argv: [promise.checkCommand, ...promise.checkArgv],
      ...(promise.cwdRelative === undefined ? {} : { cwdRelative: promise.cwdRelative }),
      timeoutMs: 15000,
    }));
}

function makeVerifyTddInput(
  runId: string,
  specId: string,
  workspaceRoot: string,
  overrides: Partial<SpecVerifyTddLockCallInput> = {},
): SpecVerifyTddLockCallInput {
  return {
    runId,
    specId,
    workspaceRoot,
    hostId: ENROLLED_HOST_ID,
    routeKind: "feature",
    dfaPassed: true,
    expectedBaseCommitSha: gitHead(workspaceRoot),
    totalTimeoutMs: 30000,
    regressionChecks: [],
    ...overrides,
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

function successfulControlledSpecWrite(
  input: WriteSpecArtifactsHostInput,
  baseCommitSha = "a".repeat(40),
): WriteSpecArtifactsHostOutput {
  let canonicalWorkspaceRoot = input.workspaceRoot;
  try {
    canonicalWorkspaceRoot = realpathSync.native(input.workspaceRoot);
  } catch {
  }
  const runDirectory = ".orchestrator/specs/" + input.runId;
  return {
    specPath: runDirectory + "/02-spec.md",
    specSha256: createHash("sha256").update(Buffer.from(input.specMarkdown, "utf8")).digest("hex"),
    writtenAdrPaths: input.adrs.map(adr => ".orchestrator/wiki/DECISIONS/" + adr.filename),
    baseCommitSha,
    canonicalWorkspaceRoot,
    ...(input.version === undefined ? {} : { versionedSpecPath: runDirectory + "/v" + String(input.version) + "/02-spec.md" }),
  };
}

function controlledTddReceipt(
  input: TddFailFirstHostInput,
  options: {
    status: "red_confirmed" | "green_violation" | "runner_error";
    baseCommitSha: string;
    promiseExitCode: number;
    summary: string;
    regressionExitCode?: number;
  },
): TddFailFirstHostOutput {
  return {
    status: options.status,
    baseCommitSha: options.baseCommitSha,
    promiseChecks: input.promiseChecks.map(check => ({
      promiseId: check.promiseId ?? "",
      command: check.argv.join(" "),
      argv: [...check.argv],
      launched: true,
      exitCode: options.promiseExitCode,
      timedOut: false,
      durationMs: 1,
      outputSnippet: options.summary,
    })),
    regressionChecks: input.regressionChecks.map(check => ({
      label: check.label,
      command: check.argv.join(" "),
      argv: [...check.argv],
      launched: true,
      exitCode: options.regressionExitCode ?? 0,
      timedOut: false,
      durationMs: 1,
      outputSnippet: "controlled regression output",
    })),
    summary: options.summary,
    baseCommitVerified: true,
    workingTreeClean: true,
    postRunClean: true,
  };
}

function installSimulatedCargoManifestFailure(workspaceRoot: string): {
  binDir: string;
  restore: () => void;
} {
  const binDir = mkdtempSync(join(tmpdir(), "go-spec-cargo-bin-"));
  const scriptLines = [
    "console.error(\"error: failed to parse manifest at: \" + process.cwd() + \"/Cargo.toml\");",
    "process.exit(101);",
    "",
  ];
  if (process.platform === "win32") {
    const primaryPath = join(binDir, "cargo.exe");
    try {
      symlinkSync(process.execPath, primaryPath);
    } catch {
      copyFileSync(process.execPath, primaryPath);
    }
    chmodSync(primaryPath, 0o755);
    writeWorkspaceFile(workspaceRoot, "test", scriptLines.join("\n"));
    commitWorkspacePath(workspaceRoot, "test", "add simulated cargo manifest failure runner");
  } else {
    const primaryPath = join(binDir, "cargo");
    writeFileSync(primaryPath, "#!" + process.execPath + "\n" + scriptLines.join("\n"));
    chmodSync(primaryPath, 0o755);
  }
  const originalPath = process.env.PATH;
  process.env.PATH = binDir + delimiter + (originalPath ?? "");
  return {
    binDir,
    restore: () => {
      if (originalPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = originalPath;
      }
      rmSync(binDir, { recursive: true, force: true });
    },
  };
}

function installSimulatedVitestConfigFailure(workspaceRoot: string): {
  binDir: string;
  restore: () => void;
} {
  const binDir = mkdtempSync(join(tmpdir(), "go-spec-vitest-bin-"));
  const scriptLines = [
    "console.error(\"failed to load config from \" + process.cwd() + \"/vitest.config.mjs\");",
    "console.error(\"Error: synthetic Vitest configuration load failure\");",
    "process.exit(1);",
    "",
  ];
  if (process.platform === "win32") {
    const primaryPath = join(binDir, "vitest.exe");
    try {
      symlinkSync(process.execPath, primaryPath);
    } catch {
      copyFileSync(process.execPath, primaryPath);
    }
    chmodSync(primaryPath, 0o755);
    writeWorkspaceFile(workspaceRoot, "run", scriptLines.join("\n"));
    commitWorkspacePath(workspaceRoot, "run", "add simulated vitest config failure runner");
  } else {
    const primaryPath = join(binDir, "vitest");
    writeFileSync(primaryPath, "#!" + process.execPath + "\n" + scriptLines.join("\n"));
    chmodSync(primaryPath, 0o755);
  }
  const originalPath = process.env.PATH;
  process.env.PATH = binDir + delimiter + (originalPath ?? "");
  return {
    binDir,
    restore: () => {
      if (originalPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = originalPath;
      }
      rmSync(binDir, { recursive: true, force: true });
    },
  };
}

function countTableRows(env: SpecIntegrationEnv, table: "council_sessions" | "council_entries" | "llm_prefix_cache"): number {
  const row = env.host.bb.storage.database()
    .prepare("SELECT COUNT(*) AS count FROM " + table)
    .get() as { count: number };
  return row.count;
}

function insertPagedCouncilAndForkFixtures(env: SpecIntegrationEnv, runId: string): void {
  for (let index = 1; index <= 51; index += 1) {
    env.specSqliteRepo.saveCouncilSessionWithEntries({
      sessionId: "s" + String(index),
      runId,
      gateStage: "G2_spec",
      pipelineConfig: makeCouncilConfig(5),
      chairmanModel: "claude-chairman",
      status: "completed",
      labelMap: {},
      entries: [],
      aggregateRanks: [],
      synthesis: null,
      createdAt: TEST_NOW_MS + index,
      updatedAt: TEST_NOW_MS + index,
    });
    env.specSqliteRepo.insertSpecFork({
      forkId: "fork-" + String(index),
      runId,
      mutationPayload: {
        op: "add",
        nodeId: "paged-node-" + String(index),
        title: "Paged node " + String(index),
        dependsOn: [],
        ownsPaths: ["src/paged-node-" + String(index) + ".ts"],
        reason: "Create deterministic pagination fixture " + String(index),
      },
      resultingContractSha: "f".repeat(63) + index.toString(16).slice(-1),
      diffSummary: {
        sharedNodeIds: [],
        addedNodeIds: ["paged-node-" + String(index)],
        removedNodeIds: [],
        modifiedNodeIds: [],
        reusablePrefixRatio: 0,
      },
      createdAt: TEST_NOW_MS + index,
    });
  }
}

function makeSlowRedValidationContract(): ValidationPromise[] {
  return makeValidationContract({
    "data-schema": { checkArgv: ["tests/promise-slow-red.mjs"] },
    "api-rpc": { checkArgv: ["tests/promise-slow-red.mjs"] },
    "behavior-flow": { checkArgv: ["tests/promise-slow-red.mjs"] },
    "ui-screen": { checkArgv: ["tests/promise-slow-red.mjs"] },
    "ops-hardening": { checkArgv: ["tests/promise-slow-red.mjs"] },
  });
}

async function compileBoundSpecPromiseDag(
  env: SpecIntegrationEnv,
  runId: string,
  workspaceRoot: string,
): Promise<void> {
  const compiled = await env.dagRunService.compileWaveDag({
    runId,
    workspaceRoot,
    hostId: ENROLLED_HOST_ID,
    projectMode: "brownfield",
    specPromises: [...SPEC_PROMISE_IDS],
    nodes: [
      {
        nodeId: "root",
        title: "Data and API tracer",
        dependsOn: [],
        ownsPaths: ["tests/promise-red.mjs"],
        tracer: true,
        specPromiseIds: ["data-schema", "api-rpc"],
      },
      {
        nodeId: "middle",
        title: "Behavior slice",
        dependsOn: ["root"],
        ownsPaths: ["tests/promise-green.mjs"],
        specPromiseIds: ["behavior-flow"],
      },
      {
        nodeId: "leaf",
        title: "UI and operations slice",
        dependsOn: ["middle"],
        ownsPaths: ["tests/regression-ok.mjs"],
        specPromiseIds: ["ui-screen", "ops-hardening"],
      },
    ],
  });
  expect(compiled.ok).toBe(true);
}

async function createApprovedSpecWithDfa(
  env: SpecIntegrationEnv,
  workspaceRoot: string,
  runId: string,
  synthesisOverrides: Partial<ChairmanScopeTiers> = {},
  routeKind: "feature" | "fix" | "docs" | "research" = "feature",
): Promise<SpecDocumentRecord> {
  createRun(env, runId, routeKind);
  const docInput = makeDocInput(runId, workspaceRoot);
  const synthesis = makeSynthesis(synthesisOverrides);
  docInput.synthesis = synthesis;
  const spec = await env.specPlannerService.generateSpecAndAdr(docInput);
  const fork = await env.specPlannerService.forkDagWithSmartOp(makeAddForkInput(runId, {
    compileWave: true,
    workspaceRoot,
    hostId: ENROLLED_HOST_ID,
  }));
  expect(fork.compiled?.ok).toBe(true);
  const verdict = env.specPlannerService.submitPlanCritic(makeCriticInput(runId, {
    specId: spec.specId,
    synthesis,
  }));
  expect(verdict.verdict).toBe("approved");
  return spec;
}

async function callSpecHostDirect(
  env: SpecIntegrationEnv,
  input: {
    workspaceRoot: string;
    promiseChecks: Array<{ promiseId?: string; label: string; argv: string[]; timeoutMs: number }>;
    regressionChecks: Array<{ label: string; argv: string[]; timeoutMs: number }>;
    expectedBaseCommitSha?: string;
    requireCleanGit: boolean;
    totalTimeoutMs: number;
  },
): Promise<TddFailFirstHostOutput> {
  const forward = env.hostHarness as unknown as {
    experimental_call: (method: string, callInput: unknown) => Promise<unknown>;
  };
  return await forward.experimental_call("runTddFailFirst", input) as TddFailFirstHostOutput;
}

async function spawnSpecToolCaller(
  env: SpecIntegrationEnv,
  runId: string,
  role: "code-worker" | "docs-writer" | "critic" = "code-worker",
): Promise<{ threadId: string; projectId: string }> {
  const projectId = "proj-" + runId;
  const outcome = await env.coreBridgeService.spawnRoleThread({
    threadKey: "spec-tool-caller-" + runId + "-" + role,
    role,
    title: "Spec tool caller " + role,
    prompt: "Exercise spec planner tools in tests.",
    projectId,
  });
  return { threadId: outcome.threadId, projectId };
}

async function callAgentToolAsRegisteredRole(
  env: SpecIntegrationEnv,
  toolName: string,
  input: unknown,
  runId: string,
  role: "code-worker" | "docs-writer" | "critic" = "code-worker",
): Promise<unknown> {
  const caller = await spawnSpecToolCaller(env, runId, role);
  return await env.host.harness.behavior.callAgentTool(toolName, input, {
    threadId: caller.threadId,
    projectId: caller.projectId,
  });
}

async function executeToolWithContext(
  env: SpecIntegrationEnv,
  toolName: string,
  input: unknown,
  contextOverrides: Record<string, unknown>,
): Promise<unknown> {
  const registration = env.host.harness.inspection.registrations.agentTools.find(tool => tool.name === toolName);
  if (registration === undefined) {
    throw new Error("Missing fake agent tool registration: " + toolName);
  }
  const parsed = registration.parse(input);
  if (!parsed.ok) {
    throw new Error("Tool input did not parse: " + parsed.error);
  }
  const ctx = {
    threadId: "thr-spec-unregistered",
    projectId: "proj-spec-unregistered",
    signal: new AbortController().signal,
    ...contextOverrides,
  } as unknown as PluginAgentToolContext;
  return await registration.execute(parsed.value, ctx);
}

async function executeToolWithRole(
  env: SpecIntegrationEnv,
  toolName: string,
  input: unknown,
  role: string,
): Promise<unknown> {
  const registration = env.host.harness.inspection.registrations.agentTools.find(tool => tool.name === toolName);
  if (registration === undefined) {
    throw new Error("Missing fake agent tool registration: " + toolName);
  }
  const parsed = registration.parse(input);
  if (!parsed.ok) {
    throw new Error("Tool input did not parse: " + parsed.error);
  }
  const ctx = {
    threadId: "thr-spec-role-test",
    projectId: "proj-spec-role-test",
    signal: new AbortController().signal,
    experimental_vkCaller: { kind: role, role },
  } as unknown as PluginAgentToolContext;
  return await registration.execute(parsed.value, ctx);
}

function makeAddForkInput(runId: string, overrides: Partial<SpecForkDagCallInput> = {}): SpecForkDagCallInput {
  return {
    runId,
    parentNodes: makeParentNodes(),
    mutation: {
      op: "add",
      nodeId: "extra",
      title: "Extra implementation slice",
      dependsOn: ["middle"],
      ownsPaths: ["src/extra.ts"],
      requiredGates: ["Review_gate"],
      specPromiseIds: ["ops-hardening"],
      reason: "Add an independently owned implementation seam.",
    },
    routeKind: "feature",
    ...overrides,
  };
}

function parseToolJson(result: unknown): Record<string, unknown> {
  if (typeof result === "string") {
    return JSON.parse(result) as Record<string, unknown>;
  }
  if (typeof result === "object" && result !== null && "content" in result) {
    const parts = (result as { content: Array<{ type: string; text?: string }> }).content;
    const text = parts.filter(part => part.type === "text").map(part => part.text ?? "").join("");
    return JSON.parse(text) as Record<string, unknown>;
  }
  throw new Error("Unexpected agent tool result shape");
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

describe("spec-planner SQLite migrations and durability", () => {
  it("applies full migration indices 0..47 and preserves council/spec tables across a fake-host reload", async () => {
    const env = createSpecIntegrationEnv({ migrate: false });
    const workspaceRoot = makeWorkspace();
    try {
      expect(SPEC_PLANNER_MIGRATION_STATEMENTS).toHaveLength(7);
      env.specSqliteRepo.migrate();
      const rows = env.host.bb.storage.database()
        .prepare("SELECT id FROM _bb_migrations ORDER BY id ASC")
        .all() as Array<{ id: number }>;
      expect(rows.map(row => row.id)).toEqual(Array.from({ length: 48 }, (_unused, index) => index));
      const tableRows = env.host.bb.storage.database()
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>;
      const tableNames = new Set(tableRows.map(row => row.name));
      for (const tableName of [
        "council_sessions",
        "council_entries",
        "spec_documents",
        "spec_forks",
        "llm_prefix_cache",
      ]) {
        expect(tableNames.has(tableName)).toBe(true);
      }

      createRun(env, "run-spec-durable");
      const council = env.specPlannerService.runProductCouncil(makeCouncilInput("run-spec-durable"));
      expect(council.cacheMisses).toBeGreaterThan(0);
      const spec = await env.specPlannerService.generateSpecAndAdr(
        makeDocInput("run-spec-durable", workspaceRoot),
      );
      const fork = await env.specPlannerService.forkDagWithSmartOp(
        makeAddForkInput("run-spec-durable"),
      );
      expect(fork.fork.mutationOp).toBe("add");

      const reloadedHost = await env.host.harness.lifecycle.reload(() => undefined);
      env.host = reloadedHost;
      const reopenedRepo = createSpecPlannerSqliteRepo(reloadedHost.bb);
      const artifacts = reopenedRepo.getRunSpecArtifacts("run-spec-durable");
      expect(artifacts.sessions).toHaveLength(1);
      expect(artifacts.sessions[0]?.sessionId).toBe(council.sessionId);
      expect(artifacts.sessions[0]?.entryCount).toBe(council.cacheMisses);
      expect(artifacts.latestSpec?.specId).toBe(spec.specId);
      expect(artifacts.forks.map(row => row.forkId)).toEqual([fork.fork.forkId]);
      expect(artifacts.prefixCacheStats.totalEntries).toBe(council.cacheMisses);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });
});

describe("stratified product council service", () => {
  it("does not replay stale prefix-cache payloads and hits only after the changed payload is persisted", async () => {
    const env = createSpecIntegrationEnv();
    try {
      createRun(env, "run-council-cache");
      const input = makeCouncilInput("run-council-cache");
      const first = env.specPlannerService.runProductCouncil(input);
      expect(first.cacheHits).toBe(0);
      expect(first.cacheMisses).toBe(7);
      expect(first.weaverTopLabels).toHaveLength(5);

      const variantProposals = makeVariantCouncilProposals(5);
      const variantInput = {
        ...input,
        proposals: variantProposals,
        chairmanSynthesis: undefined,
      };
      const second = env.specPlannerService.runProductCouncil(variantInput);
      expect(second.cacheHits).toBe(0);
      expect(second.cacheMisses).toBe(7);
      expect(new Set(second.synthesis.validationContract.map(promise => promise.promiseId))).toEqual(
        new Set(variantProposals.map(proposal => proposal.proposedPromises[0]?.promiseId)),
      );

      const secondEntryRows = env.host.bb.storage.database()
        .prepare(
          "SELECT payload_json AS payloadJson FROM council_entries " +
            "WHERE session_id = ? AND role = 'proposer' ORDER BY anon_label",
        )
        .all(second.sessionId) as Array<{ payloadJson: string }>;
      expect(secondEntryRows).toHaveLength(5);
      for (const row of secondEntryRows) {
        const payload = JSON.parse(row.payloadJson) as {
          proposal?: { summary?: unknown; proposedPromises?: Array<{ promiseId?: unknown }> };
        };
        expect(String(payload.proposal?.summary)).toContain("cache-variant");
        expect(String(payload.proposal?.proposedPromises?.[0]?.promiseId)).toContain("data-schema-cache-variant");
      }

      const third = env.specPlannerService.runProductCouncil(variantInput);
      expect(third.cacheMisses).toBe(0);
      expect(third.cacheHits).toBe(7);
      expect(third.synthesis).toEqual(second.synthesis);

      const artifacts = env.specPlannerService.getRunArtifacts("run-council-cache");
      expect(artifacts.sessions).toHaveLength(3);
      expect(artifacts.sessions.map(session => session.cacheHitCount).sort((left, right) => left - right)).toEqual([0, 0, 7]);
      expect(env.host.harness.inspection.realtimeSignals.filter(signal =>
        signal.channel === "graph-orchestrator" &&
        typeof signal.payload === "object" &&
        signal.payload !== null &&
        (signal.payload as { kind?: unknown }).kind === "spec.council.completed"
      )).toHaveLength(3);
    } finally {
      await disposeSpecIntegrationEnv(env);
    }
  });

  it("supports degraded operation with at least five proposals when more proposers were configured", async () => {
    const env = createSpecIntegrationEnv();
    try {
      createRun(env, "run-council-degraded");
      const output = env.specPlannerService.runProductCouncil(makeCouncilInput("run-council-degraded", {
        config: makeCouncilConfig(20),
        proposals: makeCouncilProposals(5),
      }));
      expect(output.cacheMisses).toBe(7);
      expect(output.cacheHits).toBe(0);
      expect(output.weaverTopLabels).toHaveLength(5);
      const artifacts = env.specPlannerService.getRunArtifacts("run-council-degraded");
      expect(artifacts.sessions[0]?.entryCount).toBe(7);
    } finally {
      await disposeSpecIntegrationEnv(env);
    }
  });

  it("fails closed for degraded proposal counts and insufficient provider stratification", async () => {
    const env = createSpecIntegrationEnv();
    try {
      createRun(env, "run-council-invalid");
      expect(() => env.specPlannerService.runProductCouncil(makeCouncilInput("run-council-invalid", {
        proposals: makeCouncilProposals(4),
      }))).toThrow(/proposal count mismatch/);
      expect(() => env.specPlannerService.runProductCouncil(makeCouncilInput("run-council-invalid", {
        proposals: makeCouncilProposals(6),
      }))).toThrow(/proposal count mismatch/);

      const oneFamilyConfig = makeCouncilConfig(5);
      const firstLayer = oneFamilyConfig.layers[0] ?? [];
      for (const component of firstLayer) {
        component.providerGroup = "anthropic";
      }
      expect(() => env.specPlannerService.runProductCouncil(makeCouncilInput("run-council-invalid", {
        config: oneFamilyConfig,
      }))).toThrow(/insufficient_provider_stratification/);
    } finally {
      await disposeSpecIntegrationEnv(env);
    }
  });
});

describe("G2 executable spec and ADR generation", () => {
  it("writes 02-spec.md and ADR markdown through the fake host with the canonical SHA-256 and realtime receipt", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      createRun(env, "run-spec-g2");
      const input = makeDocInput("run-spec-g2", workspaceRoot);
      const record = await env.specPlannerService.generateSpecAndAdr(input);
      const specRelPath = ".orchestrator/specs/run-spec-g2/02-spec.md";
      const adrRelPath = ".orchestrator/wiki/DECISIONS/ADR-001.md";
      expect(record.specMarkdownPath).toBe(specRelPath);
      expect(existsSync(workspacePath(workspaceRoot, specRelPath))).toBe(true);
      expect(existsSync(workspacePath(workspaceRoot, adrRelPath))).toBe(true);

      const expectedMarkdown = renderSpecMarkdown({
        runId: "run-spec-g2",
        title: input.title,
        scopeTier: input.scopeTier,
        synthesis: makeSynthesis(),
        generatedAtIso: GENERATED_AT_ISO,
      });
      expect(readFileSync(workspacePath(workspaceRoot, specRelPath), "utf8")).toBe(expectedMarkdown);
      expect(readFileSync(workspacePath(workspaceRoot, adrRelPath), "utf8")).toContain("# ADR-001:");
      const expectedSha = computeCanonicalSpecSha256({
        specMarkdown: expectedMarkdown,
        validationContract: makeSynthesis().validationContract,
        adrRefs: makeSynthesis().adrRefs,
      });
      expect(record.specSha256).toBe(expectedSha);

      const artifacts = env.specPlannerService.getRunArtifacts("run-spec-g2");
      expect(artifacts.latestSpec?.specId).toBe(record.specId);
      expect(env.host.harness.inspection.realtimeSignals.some(signal =>
        signal.channel === "graph-orchestrator" &&
        typeof signal.payload === "object" &&
        signal.payload !== null &&
        (signal.payload as { kind?: unknown }).kind === "spec.doc.generated" &&
        (signal.payload as { specId?: unknown }).specId === record.specId
      )).toBe(true);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("rejects ADR path traversal and symlink escapes before writing artifacts", async () => {
    const env = createSpecIntegrationEnv();
    const traversalWorkspace = makeWorkspace();
    const symlinkWorkspace = makeWorkspace();
    const outsideDir = mkdtempSync(join(tmpdir(), "go-spec-int-outside-"));
    try {
      createRun(env, "run-spec-traversal");
      const traversalInput = makeDocInput("run-spec-traversal", traversalWorkspace);
      await expect(env.specPlannerService.generateSpecAndAdr({
        ...traversalInput,
        synthesis: makeSynthesis({ adrRefs: [makeAdr("../escape")] }),
      })).rejects.toThrow(/unsafe ADR filename|scope/i);
      expect(existsSync(workspacePath(traversalWorkspace, ".orchestrator/specs/run-spec-traversal/02-spec.md"))).toBe(false);
      expect(existsSync(join(outsideDir, "escape.md"))).toBe(false);

      mkdirSync(workspacePath(symlinkWorkspace, ".orchestrator"), { recursive: true });
      const linked = trySymlink(outsideDir, workspacePath(symlinkWorkspace, ".orchestrator/wiki"));
      if (linked) {
        createRun(env, "run-spec-symlink");
        await expect(env.specPlannerService.generateSpecAndAdr(
          makeDocInput("run-spec-symlink", symlinkWorkspace),
        )).rejects.toThrow(/symlink|scope/i);
        expect(existsSync(join(outsideDir, "ADR-001.md"))).toBe(false);
      }
    } finally {
      await disposeSpecIntegrationEnv(env, [traversalWorkspace, symlinkWorkspace, outsideDir]);
    }
  });

  it("fails closed when G2 scope-ladder validation fails", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      createRun(env, "run-spec-g2-invalid");
      await expect(env.specPlannerService.generateSpecAndAdr({
        ...makeDocInput("run-spec-g2-invalid", workspaceRoot),
        synthesis: makeSynthesis({
          s2V1: {
            promiseIds: SPEC_PROMISE_IDS.slice(1, 4),
            summary: "Invalid non-subset S2 scope.",
            appetiteTurns: 4,
          },
        }),
      })).rejects.toThrow(/scope_ladder_subset_violation/);
      expect(env.specPlannerService.getRunArtifacts("run-spec-g2-invalid").specs).toEqual([]);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });
});

describe("SMART DAG forks and Agentproof DFA", () => {
  it("persists split, merge, select, and add forks with accurate diff summaries and compiles the add fork", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      createRun(env, "run-smart-forks");
      const split = await env.specPlannerService.forkDagWithSmartOp({
        runId: "run-smart-forks",
        parentNodes: makeParentNodes(),
        mutation: {
          op: "split",
          targetNodeId: "middle",
          intoNodes: [
            { nodeId: "middle-a", title: "Middle A", ownsPaths: ["src/middle-a.ts"] },
            { nodeId: "middle-b", title: "Middle B", ownsPaths: ["src/middle-b.ts"] },
          ],
          reason: "Split independent implementation seams.",
        },
        routeKind: "feature",
      });
      expect(split.diffSummary.addedNodeIds).toEqual(["middle-a", "middle-b"]);
      expect(split.diffSummary.removedNodeIds).toEqual(["middle"]);
      expect(split.diffSummary.modifiedNodeIds).toEqual(["leaf"]);
      expect(split.diffSummary.sharedNodeIds).toEqual(["root"]);

      const merge = await env.specPlannerService.forkDagWithSmartOp({
        runId: "run-smart-forks",
        parentNodes: makeParentNodes(),
        mutation: {
          op: "merge",
          sourceNodeIds: ["middle", "leaf"],
          mergedNodeId: "merged",
          mergedTitle: "Merged implementation slice",
          reason: "Merge tightly coupled implementation seams.",
        },
        routeKind: "feature",
      });
      expect(merge.diffSummary.addedNodeIds).toEqual(["merged"]);
      expect(merge.diffSummary.removedNodeIds).toEqual(["middle", "leaf"]);
      expect(merge.diffSummary.sharedNodeIds).toEqual(["root"]);

      const select = await env.specPlannerService.forkDagWithSmartOp({
        runId: "run-smart-forks",
        parentNodes: makeParentNodes(),
        mutation: {
          op: "select",
          keepNodeIds: ["root", "middle"],
          dropNodeIds: ["leaf"],
          reason: "Select the smaller implementation branch.",
        },
        routeKind: "feature",
      });
      expect(select.diffSummary.sharedNodeIds).toEqual(["root", "middle"]);
      expect(select.diffSummary.removedNodeIds).toEqual(["leaf"]);

      const add = await env.specPlannerService.forkDagWithSmartOp(makeAddForkInput("run-smart-forks", {
        compileWave: true,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
      }));
      expect(add.diffSummary.addedNodeIds).toEqual(["extra"]);
      expect(add.diffSummary.sharedNodeIds).toEqual(["root", "middle", "leaf"]);
      expect(add.diffSummary.reusablePrefixRatio).toBe(0.75);
      expect(add.compiled?.ok).toBe(true);

      const artifacts = env.specPlannerService.getRunArtifacts("run-smart-forks");
      expect(artifacts.forks.map(fork => fork.mutationOp)).toEqual(["split", "merge", "select", "add"]);
      expect(artifacts.forks.map(fork => fork.forkedAtSeq)).toEqual([1, 2, 3, 4]);
      expect(env.host.harness.inspection.realtimeSignals.filter(signal =>
        signal.channel === "graph-orchestrator" &&
        typeof signal.payload === "object" &&
        signal.payload !== null &&
        (signal.payload as { kind?: unknown }).kind === "spec.dag.forked"
      )).toHaveLength(4);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it.each(["billing", "auth"] as const)("Agentproof DFA blocks an unguarded high-risk %s node before persistence", async riskTag => {
    const env = createSpecIntegrationEnv();
    try {
      createRun(env, "run-smart-dfa-" + riskTag);
      await expect(env.specPlannerService.forkDagWithSmartOp({
        runId: "run-smart-dfa-" + riskTag,
        parentNodes: makeParentNodes(),
        mutation: {
          op: "add",
          nodeId: riskTag + "-node",
          title: "Unguarded " + riskTag + " change",
          dependsOn: ["root"],
          ownsPaths: ["src/" + riskTag + ".ts"],
          riskTags: [riskTag],
          requiredGates: ["Review_gate"],
          reason: "Attempt an unguarded high-risk mutation.",
        },
        routeKind: "feature",
      })).rejects.toThrow(/unguarded_high_risk_node/);
      expect(env.specPlannerService.getRunArtifacts("run-smart-dfa-" + riskTag).forks).toEqual([]);
    } finally {
      await disposeSpecIntegrationEnv(env);
    }
  });
});

describe("G4 cross-model plan critic", () => {
  it("rejects same-family critics and approves cross-family critics while persisting critic_verdict", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      createRun(env, "run-plan-critic");
      const spec = await env.specPlannerService.generateSpecAndAdr(
        makeDocInput("run-plan-critic", workspaceRoot),
      );

      const sameFamily = env.specPlannerService.submitPlanCritic(makeCriticInput("run-plan-critic", {
        specId: spec.specId,
        criticModel: "claude-critic",
        criticProviderGroup: "anthropic",
      }));
      expect(sameFamily.verdict).toBe("rejected");
      expect(sameFamily.modelFamilyInverted).toBe(false);
      expect(sameFamily.antiBloatFindings.map(finding => finding.code)).toContain("model_family_collision");
      expect(env.specSqliteRepo.getSpecDocument(spec.specId)?.criticVerdict).toBe("rejected");

      const crossFamily = env.specPlannerService.submitPlanCritic(makeCriticInput("run-plan-critic", {
        specId: spec.specId,
      }));
      expect(crossFamily.verdict).toBe("approved");
      expect(crossFamily.modelFamilyInverted).toBe(true);
      expect(crossFamily.blockingReasons).toEqual([]);
      const persisted = env.specSqliteRepo.getSpecDocument(spec.specId);
      expect(persisted?.criticVerdict).toBe("approved");
      expect(persisted?.criticReport?.verdict).toBe("approved");
      expect(env.host.harness.inspection.realtimeSignals.some(signal =>
        signal.channel === "graph-orchestrator" &&
        typeof signal.payload === "object" &&
        signal.payload !== null &&
        (signal.payload as { kind?: unknown }).kind === "spec.critic.submitted" &&
        (signal.payload as { verdict?: unknown }).verdict === "approved"
      )).toBe(true);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("B12 infers model families from model ids and rejects cwdRelative contract tampering", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-b12-critic-contract";
      createRun(env, runId);
      const spec = await env.specPlannerService.generateSpecAndAdr(makeDocInput(runId, workspaceRoot));
      const spoofed = env.specPlannerService.submitPlanCritic(makeCriticInput(runId, {
        specId: spec.specId,
        chairmanModel: "gpt-5",
        chairmanProviderGroup: "openai",
        criticModel: "gpt-5",
        criticProviderGroup: "anthropic",
      }));
      expect(spoofed.verdict).toBe("rejected");
      expect(spoofed.modelFamilyInverted).toBe(false);
      expect(spoofed.antiBloatFindings.map(finding => finding.code)).toContain("model_family_collision");

      const tamperedSynthesis = makeSynthesis({
        validationContract: makeValidationContract({
          "data-schema": { cwdRelative: "tests" },
        }),
      });
      expect(() => env.specPlannerService.submitPlanCritic(makeCriticInput(runId, {
        specId: spec.specId,
        synthesis: tamperedSynthesis,
      }))).toThrow(/critic_contract_mismatch/);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("fails closed when the requested spec belongs to another run", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      createRun(env, "run-owner-a");
      createRun(env, "run-owner-b");
      const spec = await env.specPlannerService.generateSpecAndAdr(
        makeDocInput("run-owner-a", workspaceRoot),
      );
      expect(() => env.specPlannerService.submitPlanCritic(makeCriticInput("run-owner-b", {
        specId: spec.specId,
      }))).toThrow(/belongs to run/);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });
});

describe("host-side TDD fail-first verification", () => {
  async function createApprovedSpec(
    env: SpecIntegrationEnv,
    workspaceRoot: string,
    runId: string,
    synthesisOverrides: Partial<ChairmanScopeTiers> = {},
  ): Promise<SpecDocumentRecord> {
    createRun(env, runId);
    const docInput = makeDocInput(runId, workspaceRoot);
    const synthesis = makeSynthesis(synthesisOverrides);
    docInput.synthesis = synthesis;
    const spec = await env.specPlannerService.generateSpecAndAdr(docInput);
    const fork = await env.specPlannerService.forkDagWithSmartOp(makeAddForkInput(runId, {
      compileWave: true,
      workspaceRoot,
      hostId: ENROLLED_HOST_ID,
    }));
    expect(fork.compiled?.ok).toBe(true);
    const verdict = env.specPlannerService.submitPlanCritic(makeCriticInput(runId, {
      specId: spec.specId,
      synthesis,
    }));
    expect(verdict.verdict).toBe("approved");
    return spec;
  }

  it("uses real Node subprocesses, extracts must-fail promises, proves red_confirmed, and unlocks feature execution", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const spec = await createApprovedSpec(env, workspaceRoot, "run-tdd-red");
      const result = await env.specPlannerService.verifyTddFailFirst({
        runId: "run-tdd-red",
        specId: spec.specId,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        routeKind: "feature",
        dfaPassed: true,
        expectedBaseCommitSha: gitHead(workspaceRoot),
        totalTimeoutMs: 30000,
        regressionChecks: [{
          label: "regression-green",
          argv: ["node", "tests/regression-ok.mjs"],
          timeoutMs: 15000,
        }],
      });
      expect(result.status).toBe("red_confirmed");
      expect(result.receipt.promiseChecks).toHaveLength(SPEC_PROMISE_IDS.length);
      expect(result.receipt.promiseChecks.every(check => check.exitCode === 1)).toBe(true);
      expect(result.receipt.regressionChecks[0]?.exitCode).toBe(0);
      expect(result.canUnlockFeatureExecution).toEqual({ unlocked: true, blockingReasons: [] });
      const persisted = env.specSqliteRepo.getSpecDocument(spec.specId);
      expect(persisted?.tddLockStatus).toBe("red_confirmed");
      expect(persisted?.tddReceipt?.status).toBe("red_confirmed");
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("proves green_violation when a promise check passes on pre-change code", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const spec = await createApprovedSpec(env, workspaceRoot, "run-tdd-green", {
        validationContract: makeValidationContract({
          "data-schema": { checkArgv: ["tests/promise-green.mjs"] },
        }),
      });
      const result = await env.specPlannerService.verifyTddFailFirst({
        runId: "run-tdd-green",
        specId: spec.specId,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        routeKind: "feature",
        dfaPassed: true,
        expectedBaseCommitSha: gitHead(workspaceRoot),
        totalTimeoutMs: 30000,
        regressionChecks: [{
          label: "regression-green",
          argv: ["node", "tests/regression-ok.mjs"],
          timeoutMs: 15000,
        }],
      });
      expect(result.status).toBe("green_violation");
      expect(result.canUnlockFeatureExecution.unlocked).toBe(false);
      expect(result.canUnlockFeatureExecution.blockingReasons).toContain("tdd_green_violation");
      expect(env.specSqliteRepo.getSpecDocument(spec.specId)?.tddLockStatus).toBe("green_violation");
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("maps regression failure to runner_error and keeps execution locked", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const spec = await createApprovedSpec(env, workspaceRoot, "run-tdd-runner-error");
      const result = await env.specPlannerService.verifyTddFailFirst({
        runId: "run-tdd-runner-error",
        specId: spec.specId,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        routeKind: "feature",
        dfaPassed: true,
        expectedBaseCommitSha: gitHead(workspaceRoot),
        totalTimeoutMs: 30000,
        regressionChecks: [{
          label: "regression-red",
          argv: ["node", "tests/regression-fail.mjs"],
          timeoutMs: 15000,
        }],
      });
      expect(result.status).toBe("error");
      expect(result.receipt.status).toBe("runner_error");
      expect(result.receipt.summary).toContain("regression check failure");
      expect(result.canUnlockFeatureExecution.unlocked).toBe(false);
      expect(env.specSqliteRepo.getSpecDocument(spec.specId)?.tddLockStatus).toBe("error");
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });
});

describe("spec-planner RPC and agent tool surfaces", () => {
  it("serves specRpcContract endpoints and both graph_orchestrator_spec_* tools through the fake host", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      expect(Object.keys(m4RpcContract)).toEqual(expect.arrayContaining(Object.keys(specRpcContract)));
      createRun(env, "run-spec-rpc");

      const councilRaw = await callAgentToolAsRegisteredRole(env, "graph_orchestrator_spec_council", {
        operation: "council",
        input: makeCouncilInput("run-spec-rpc"),
      }, "run-spec-rpc");
      const council = parseToolJson(councilRaw) as unknown as SpecRunCouncilOutput;
      expect(council.sessionId).toMatch(/^csess_/);
      expect(council.cacheMisses).toBeGreaterThan(0);

      const docRaw = await callAgentToolAsRegisteredRole(env, "graph_orchestrator_spec_council", {
        operation: "generate_doc",
        input: makeDocInput("run-spec-rpc", workspaceRoot),
      }, "run-spec-rpc");
      const doc = parseToolJson(docRaw) as unknown as SpecDocumentRecord;
      expect(doc.runId).toBe("run-spec-rpc");
      expect(existsSync(workspacePath(workspaceRoot, doc.specMarkdownPath))).toBe(true);

      const forkRaw = await callAgentToolAsRegisteredRole(env, "graph_orchestrator_spec_verify", {
        operation: "fork_dag",
        input: makeAddForkInput("run-spec-rpc", {
          compileWave: true,
          workspaceRoot,
          hostId: ENROLLED_HOST_ID,
        }),
      }, "run-spec-rpc");
      const fork = parseToolJson(forkRaw) as unknown as SpecForkDagOutput;
      expect(fork.dfa.passed).toBe(true);
      expect(fork.fork.mutationOp).toBe("add");
      expect(fork.compiled?.ok).toBe(true);

      const verdictRaw = await callAgentToolAsRegisteredRole(env, "graph_orchestrator_spec_verify", {
        operation: "critic",
        input: makeCriticInput("run-spec-rpc", {
          specId: doc.specId,
        }),
      }, "run-spec-rpc", "critic");
      const verdict = parseToolJson(verdictRaw) as unknown as PlanCriticVerdict;
      expect(verdict.verdict).toBe("approved");

      const tddRaw = await callAgentToolAsRegisteredRole(env, "graph_orchestrator_spec_verify", {
        operation: "tdd_lock",
        input: {
          runId: "run-spec-rpc",
          specId: doc.specId,
          workspaceRoot,
          hostId: ENROLLED_HOST_ID,
          routeKind: "feature",
          dfaPassed: true,
          expectedBaseCommitSha: gitHead(workspaceRoot),
          totalTimeoutMs: 30000,
          regressionChecks: [],
        },
      }, "run-spec-rpc");
      const tdd = parseToolJson(tddRaw) as unknown as SpecVerifyTddLockOutput;
      expect(tdd.status).toBe("red_confirmed");
      expect(tdd.canUnlockFeatureExecution.unlocked).toBe(true);

      const artifactsRaw = await callAgentToolAsRegisteredRole(env, "graph_orchestrator_spec_verify", {
        operation: "get_artifacts",
        input: { runId: "run-spec-rpc" },
      }, "run-spec-rpc");
      const artifacts = parseToolJson(artifactsRaw) as unknown as SpecGetRunArtifactsOutput;
      expect(artifacts.sessions).toHaveLength(1);
      expect(artifacts.latestSpec?.specId).toBe(doc.specId);
      expect(artifacts.latestSpec?.criticVerdict).toBe("approved");
      expect(artifacts.latestSpec?.tddLockStatus).toBe("red_confirmed");
      expect(artifacts.forks).toHaveLength(1);

      const rpcArtifacts = await env.host.harness.behavior.callRpc("specGetRunArtifacts", {
        runId: "run-spec-rpc",
      }) as SpecGetRunArtifactsOutput;
      expect(rpcArtifacts.latestSpec?.specId).toBe(doc.specId);
      expect(rpcArtifacts.prefixCacheStats.totalEntries).toBeGreaterThan(0);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });
});

describe("M4 hardening regressions", () => {
  it("B01 applies the unified critic and writer role policy to every spec tool operation", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const rejectedRunId = "run-b01-critic-denied";
      createRun(env, rejectedRunId);
      const criticDeniedOperations = [
        {
          toolName: "graph_orchestrator_spec_council",
          input: { operation: "council", input: makeCouncilInput(rejectedRunId) },
        },
        {
          toolName: "graph_orchestrator_spec_council",
          input: { operation: "generate_doc", input: makeDocInput(rejectedRunId, workspaceRoot) },
        },
        {
          toolName: "graph_orchestrator_spec_verify",
          input: { operation: "fork_dag", input: makeAddForkInput(rejectedRunId) },
        },
        {
          toolName: "graph_orchestrator_spec_verify",
          input: {
            operation: "tdd_lock",
            input: makeVerifyTddInput(rejectedRunId, "spec-b01-probe", workspaceRoot),
          },
        },
      ];
      for (const operation of criticDeniedOperations) {
        await expect(callAgentToolAsRegisteredRole(
          env,
          operation.toolName,
          operation.input,
          rejectedRunId,
          "critic",
        )).rejects.toThrow(/authorization_denied: role critic is read-only/);
      }

      const allowedRunId = "run-b01-critic-allowed";
      const spec = await createApprovedSpecWithDfa(env, workspaceRoot, allowedRunId);
      const criticInput = makeCriticInput(allowedRunId, { specId: spec.specId });
      const verdictRaw = await callAgentToolAsRegisteredRole(env, "graph_orchestrator_spec_verify", {
        operation: "critic",
        input: criticInput,
      }, allowedRunId, "critic");
      expect((parseToolJson(verdictRaw) as unknown as PlanCriticVerdict).verdict).toBe("approved");

      const artifactsRaw = await callAgentToolAsRegisteredRole(env, "graph_orchestrator_spec_verify", {
        operation: "get_artifacts",
        input: { runId: allowedRunId, limit: 1, offset: 0 },
      }, allowedRunId, "critic");
      const artifacts = parseToolJson(artifactsRaw) as unknown as SpecGetRunArtifactsOutput;
      expect(artifacts.latestSpec?.specId).toBe(spec.specId);
      expect(artifacts.specs).toHaveLength(1);

      await expect(callAgentToolAsRegisteredRole(env, "graph_orchestrator_spec_verify", {
        operation: "critic",
        input: criticInput,
      }, allowedRunId, "code-worker")).rejects.toThrow(/authorization_denied: only critic role/);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("rejects undeclared council proposer and blind-critic models without positional fallback", async () => {
    const env = createSpecIntegrationEnv();
    try {
      createRun(env, "run-council-strict-roster");
      const rogueProposals = makeCouncilProposals(5);
      rogueProposals[0] = {
        ...rogueProposals[0]!,
        modelId: "rogue-proposer",
        providerGroup: "rogue-provider",
      };
      expect(() => env.specPlannerService.runProductCouncil(makeCouncilInput("run-council-strict-roster", {
        proposals: rogueProposals,
      }))).toThrow(/undeclared_proposer_model:rogue-provider\/rogue-proposer/);

      const input = makeCouncilInput("run-council-strict-roster");
      const rogueCritiques = input.critiques.map((critique, index) => index === 0
        ? { ...critique, criticModelId: "rogue-blind-critic", criticProviderGroup: "rogue-provider" }
        : critique);
      expect(() => env.specPlannerService.runProductCouncil({
        ...input,
        critiques: rogueCritiques,
      })).toThrow(/undeclared_critic_model:rogue-provider\/rogue-blind-critic/);
    } finally {
      await disposeSpecIntegrationEnv(env);
    }
  });

  it.each([
    { name: "sh", command: "sh", argv: ["-c", "exit 1"] },
    { name: "curl", command: "curl", argv: ["https://example.invalid"] },
    { name: "node -e", command: process.execPath, argv: ["-e", "process.exit(1)"] },
  ])("rejects unapproved server-side TDD contract command: $name", async ({ command, argv }) => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      createRun(env, "run-tdd-unapproved-server");
      const validationContract = SPEC_PROMISE_IDS.map(promiseId => makePromise(promiseId, {
        checkCommand: command,
        checkArgv: argv,
      }));
      const docInput = makeDocInput("run-tdd-unapproved-server", workspaceRoot);
      docInput.synthesis = makeSynthesis({ validationContract });
      await expect(env.specPlannerService.generateSpecAndAdr(docInput)).rejects.toThrow(
        /G2 spec validation failed:.*invalid_tdd_command/,
      );
      expect(env.specPlannerService.getRunArtifacts("run-tdd-unapproved-server").specs).toEqual([]);
      expect(validateApprovedTddCommand([command, ...argv]).ok).toBe(false);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it.each([
    { name: "nested tsx runner", command: "npx", argv: ["tsx", "-e", "process.exit(1)"] },
    { name: "maven exec escape", command: "mvn", argv: ["exec:java"] },
    { name: "gradle run escape", command: "gradle", argv: ["run"] },
    { name: "exact gradle project-dir escape", command: "gradle", argv: ["test", "-p=project"] },
    { name: "exact npx vitest node-options escape", command: "npx", argv: ["vitest", "--node-options=--version"] },
    { name: "exact npx jest package escape", command: "npx", argv: ["jest", "--package", "fixture"] },
    { name: "exact npm non-test script escape", command: "npm", argv: ["run", "latest"] },
  ])("B02 rejects nested runner and build-tool TDD escape command: $name", async ({ command, argv }) => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-b02-" + command;
      createRun(env, runId);
      const validationContract = SPEC_PROMISE_IDS.map(promiseId => makePromise(promiseId, {
        checkCommand: command,
        checkArgv: argv,
      }));
      expect(validateApprovedTddCommand([command, ...argv]).ok).toBe(false);
      const docInput = makeDocInput(runId, workspaceRoot);
      docInput.synthesis = makeSynthesis({ validationContract });
      const generation = await env.specPlannerService.generateSpecAndAdr(docInput).then(
        spec => ({ ok: true as const, spec }),
        error => ({ ok: false as const, error }),
      );
      if (!generation.ok) {
        expect((generation.error as Error).message).toMatch(/inline_secret_in_validation_contract|invalid_tdd_command/);
        expect(env.specPlannerService.getRunArtifacts(runId).specs).toEqual([]);
      } else {
        await expect(env.specPlannerService.verifyTddFailFirst(
          makeVerifyTddInput(runId, generation.spec.specId, workspaceRoot),
        )).rejects.toThrow(/tdd_contract_mismatch: invalid_tdd_command/);
        expect(env.specSqliteRepo.getSpecDocument(generation.spec.specId)?.tddLockStatus).toBe("pending");
      }
      expect(env.host.harness.inspection.experimental_hostRpcCalls.some(call =>
        call.method === "runTddFailFirst"
      )).toBe(false);
      const directReceipt = await callSpecHostDirect(env, {
        workspaceRoot,
        promiseChecks: [{
          promiseId: "data-schema",
          label: "b02-direct-" + command,
          argv: [command, ...argv],
          timeoutMs: 15000,
        }],
        regressionChecks: [],
        expectedBaseCommitSha: gitHead(workspaceRoot),
        requireCleanGit: true,
        totalTimeoutMs: 10000,
      });
      expect(directReceipt.status).toBe("runner_error");
      expect(directReceipt.promiseChecks[0]).toMatchObject({ launched: false });
      expect(directReceipt.promiseChecks[0]?.outputSnippet).toContain("rejected_unapproved_command");
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("does not launch unapproved sh, curl, or node -e commands on the host", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const cases = [
        { label: "sh-wrapper", argv: ["sh", "-c", "exit 1"] },
        { label: "curl-network", argv: ["curl", "https://example.invalid"] },
        { label: "node-inline", argv: [process.execPath, "-e", "process.exit(1)"] },
      ];
      for (const testCase of cases) {
        const receipt = await callSpecHostDirect(env, {
          workspaceRoot,
          promiseChecks: [{
            promiseId: "data-schema",
            label: testCase.label,
            argv: testCase.argv,
            timeoutMs: 15000,
          }],
          regressionChecks: [],
          expectedBaseCommitSha: gitHead(workspaceRoot),
          requireCleanGit: true,
          totalTimeoutMs: 10000,
        });
        expect(receipt.status).toBe("runner_error");
        expect(receipt.promiseChecks).toHaveLength(1);
        expect(receipt.promiseChecks[0]?.launched).toBe(false);
        expect(receipt.promiseChecks[0]?.outputSnippet).toContain("rejected_unapproved_command");
      }
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("rejects mutating spec tool operations for pm-readonly callers", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      createRun(env, "run-readonly-role");
      await expect(executeToolWithRole(env, "graph_orchestrator_spec_council", {
        operation: "generate_doc",
        input: makeDocInput("run-readonly-role", workspaceRoot),
      }, "pm-readonly")).rejects.toThrow(/authorization_denied/);
      await expect(executeToolWithRole(env, "graph_orchestrator_spec_verify", {
        operation: "fork_dag",
        input: makeAddForkInput("run-readonly-role"),
      }, "pm-readonly")).rejects.toThrow(/authorization_denied/);
      await expect(executeToolWithRole(env, "graph_orchestrator_spec_verify", {
        operation: "tdd_lock",
        input: makeVerifyTddInput("run-readonly-role", "spec-readonly-probe", workspaceRoot),
      }, "pm-readonly")).rejects.toThrow(/authorization_denied/);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("keeps secrets out of the TDD child environment and redacts secrets in output evidence", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    const hadSecret = Object.prototype.hasOwnProperty.call(process.env, "TEST_SECRET_API_KEY");
    const previousSecret = process.env.TEST_SECRET_API_KEY;
    process.env.TEST_SECRET_API_KEY = "sk-secret1234567890";
    try {
      const receipt = await callSpecHostDirect(env, {
        workspaceRoot,
        promiseChecks: [{
          promiseId: "data-schema",
          label: "env-probe",
          argv: [process.execPath, "tests/env-probe.mjs"],
          timeoutMs: 15000,
        }],
        regressionChecks: [],
        expectedBaseCommitSha: gitHead(workspaceRoot),
        requireCleanGit: true,
        totalTimeoutMs: 10000,
      });
      expect(receipt.status).toBe("red_confirmed");
      const outputSnippet = receipt.promiseChecks[0]?.outputSnippet ?? "";
      expect(outputSnippet).toContain("child-env-probe=no");
      expect(outputSnippet).not.toContain("sk-secret1234567890");
      expect(outputSnippet).toContain("[REDACTED]");
    } finally {
      if (hadSecret) {
        process.env.TEST_SECRET_API_KEY = previousSecret;
      } else {
        delete process.env.TEST_SECRET_API_KEY;
      }
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it.each([
    {
      name: "separate sensitive CLI flag",
      argv: ["tests/promise-red.mjs", "--token", "SECRET"],
      secret: "SECRET",
    },
    {
      name: "inline password assignment",
      argv: ["tests/promise-red.mjs", "password=DUMMY"],
      secret: "password=DUMMY",
    },
    {
      name: "OpenAI-shaped token",
      argv: ["tests/promise-red.mjs", "sk-123456789012"],
      secret: "sk-123456789012",
    },
  ])("B03 rejects an inline-secret validation contract before persistence: $name", async ({ argv, secret }) => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-b03-inline-secret-" + String(argv.length) + "-" + String(secret.length);
      createRun(env, runId);
      const docInput = makeDocInput(runId, workspaceRoot);
      docInput.synthesis = makeSynthesis({
        validationContract: makeValidationContract({
          "data-schema": { checkArgv: argv },
        }),
      });
      await expect(env.specPlannerService.generateSpecAndAdr(docInput))
        .rejects.toThrow(/inline_secret_in_validation_contract:data-schema|inline_secret_in_validation_contract: data-schema/);

      const artifacts = env.specPlannerService.getRunArtifacts(runId);
      expect(artifacts.specs).toEqual([]);
      expect(artifacts.latestSpec).toBeNull();
      expect(artifacts.specs.some(spec => JSON.stringify(spec.validationContract).includes(secret))).toBe(false);
      expect(existsSync(workspacePath(workspaceRoot, ".orchestrator/specs/" + runId))).toBe(false);
      const rowCount = env.host.bb.storage.database()
        .prepare("SELECT COUNT(*) AS count FROM spec_documents WHERE run_id = ?")
        .get(runId) as { count: number } | undefined;
      expect(rowCount?.count).toBe(0);
      expect(env.host.harness.inspection.experimental_hostRpcCalls.some(call =>
        call.method === "writeSpecArtifacts"
      )).toBe(false);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("B03 scrubs exact password and api_key log lines in the persisted TDD receipt", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-b03-log-secret-redaction";
      const validationContract = makeValidationContract({
        "data-schema": { checkArgv: ["tests/secret-log-red.mjs"] },
      });
      const spec = await createApprovedSpecWithDfa(env, workspaceRoot, runId, { validationContract });
      const result = await env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput(runId, spec.specId, workspaceRoot),
      );
      expect(result.status).toBe("red_confirmed");
      const persisted = env.specSqliteRepo.getSpecDocument(spec.specId);
      const outputSnippet = persisted?.tddReceipt?.promiseChecks[0]?.outputSnippet ?? "";
      expect(outputSnippet).toContain("log: password=[REDACTED]");
      expect(outputSnippet).toContain("Warning: api_key=[REDACTED]");
      expect(outputSnippet).toContain('{"nested":{"password":"[REDACTED]"}}');
      expect(outputSnippet).not.toContain("password=DUMMY");
      expect(outputSnippet).not.toContain("api_key=DUMMY");
      expect(outputSnippet).not.toContain("DUMMY_NESTED_SECRET");
      const receiptRow = env.host.bb.storage.database()
        .prepare("SELECT tdd_receipt_json AS receiptJson FROM spec_documents WHERE spec_id = ?")
        .get(spec.specId) as { receiptJson: string | null } | undefined;
      expect(receiptRow?.receiptJson).toBeTruthy();
      expect(receiptRow?.receiptJson).toContain("password=[REDACTED]");
      expect(receiptRow?.receiptJson).toContain("api_key=[REDACTED]");
      expect(receiptRow?.receiptJson).not.toContain("password=DUMMY");
      expect(receiptRow?.receiptJson).not.toContain("api_key=DUMMY");
      expect(receiptRow?.receiptJson).not.toContain("DUMMY_NESTED_SECRET");
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("rejects workspaceRoot and hostId values that diverge from the run binding", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    const otherWorkspaceRoot = makeWorkspace();
    try {
      createRun(env, "run-trusted-binding");
      await compileBoundSpecPromiseDag(env, "run-trusted-binding", workspaceRoot);
      await expect(env.specPlannerService.generateSpecAndAdr(
        makeDocInput("run-trusted-binding", otherWorkspaceRoot),
      )).rejects.toThrow(/workspace_binding_mismatch/);
      await expect(env.specPlannerService.generateSpecAndAdr({
        ...makeDocInput("run-trusted-binding", workspaceRoot),
        hostId: "host_unbound",
      })).rejects.toThrow(/host_binding_mismatch/);

      const spec = await env.specPlannerService.generateSpecAndAdr(
        makeDocInput("run-trusted-binding", workspaceRoot),
      );
      await expect(env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput("run-trusted-binding", spec.specId, workspaceRoot, {
          workspaceRoot: otherWorkspaceRoot,
        }),
      )).rejects.toThrow(/workspace_binding_mismatch/);
      await expect(env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput("run-trusted-binding", spec.specId, workspaceRoot, {
          hostId: "host_unbound",
        }),
      )).rejects.toThrow(/host_binding_mismatch/);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot, otherWorkspaceRoot]);
    }
  });

  it("B04 keeps remote Windows paths host-lexical and does not pin local after a transport failure", async () => {
    const env = createSpecIntegrationEnv();
    try {
      const runId = "run-b04-windows-remote-binding";
      createRun(env, runId);
      const writeCalls: Array<{
        input: WriteSpecArtifactsHostInput;
        hostId: string;
      }> = [];
      const controlledHostCaller: SpecHostCaller = {
        async writeSpecArtifacts(input, options) {
          writeCalls.push({ input, hostId: options.hostId });
          if (writeCalls.length === 1) {
            throw new Error("forced_windows_host_transport_error");
          }
          return successfulControlledSpecWrite(input);
        },
        async runTddFailFirst() {
          throw new Error("runTddFailFirst is outside this test scope");
        },
      };
      const controlledService = createSpecPlannerService({
        sqliteRepo: env.specSqliteRepo,
        hostCaller: controlledHostCaller,
        coreBridgeService: env.coreBridgeService,
        dagRunService: env.dagRunService,
        nowFn: () => TEST_NOW_MS,
      });
      const remoteInput = {
        ...makeDocInput(runId, "C:\\repo\\project"),
        hostId: "host_windows_unreachable",
      };
      await expect(controlledService.generateSpecAndAdr(remoteInput))
        .rejects.toThrow(/forced_windows_host_transport_error/);
      expect(writeCalls).toHaveLength(1);
      expect(writeCalls[0]?.input.workspaceRoot).toBe("c:/repo/project");
      expect(writeCalls[0]?.input.workspaceRoot.startsWith(process.cwd())).toBe(false);
      expect(writeCalls[0]?.hostId).toBe("host_windows_unreachable");
      const failedArtifacts = env.specPlannerService.getRunArtifacts(runId);
      expect(failedArtifacts.specs.map(spec => spec.version)).toEqual([1]);
      expect(failedArtifacts.latestSpec?.version).toBe(1);
      if (failedArtifacts.latestSpec === null || failedArtifacts.latestSpec === undefined) {
        throw new Error("transport-failed spec row missing");
      }
      expect(env.specSqliteRepo.getSpecPublicationState(failedArtifacts.latestSpec.specId)).toEqual({
        published: false,
        baselineCommitSha: null,
      });
      const bindingAfterFailure = env.host.bb.storage.database()
        .prepare("SELECT workspace_root AS workspaceRoot, host_id AS hostId FROM dag_runs WHERE run_id = ?")
        .get(runId) as { workspaceRoot: string | null; hostId: string | null };
      expect(bindingAfterFailure).toEqual({ workspaceRoot: null, hostId: null });

      const spec = await controlledService.generateSpecAndAdr({
        ...remoteInput,
        hostId: "host_windows_enrolled",
      });
      expect(spec.version).toBe(2);
      expect(writeCalls).toHaveLength(2);
      expect(writeCalls[1]?.input.workspaceRoot).toBe("c:/repo/project");
      expect(writeCalls[1]?.input.workspaceRoot.startsWith(process.cwd())).toBe(false);
      expect(writeCalls[1]?.hostId).toBe("host_windows_enrolled");
      const bindingAfterRetry = env.host.bb.storage.database()
        .prepare("SELECT workspace_root AS workspaceRoot, host_id AS hostId FROM dag_runs WHERE run_id = ?")
        .get(runId) as { workspaceRoot: string | null; hostId: string | null };
      expect(bindingAfterRetry).toEqual({
        workspaceRoot: "c:/repo/project",
        hostId: "host_windows_enrolled",
      });
      expect(env.specSqliteRepo.getSpecPublicationState(spec.specId)).toEqual({
        published: true,
        baselineCommitSha: "a".repeat(40),
      });
    } finally {
      await disposeSpecIntegrationEnv(env);
    }
  });


  it("B04 accepts slash and backslash spellings of the remote Windows binding in compile and TDD", async () => {
    const env = createSpecIntegrationEnv();
    try {
      const runId = "run-b04-windows-canonical-roundtrip";
      const remoteHostId = "host_windows_canonical";
      const windowsBackslashRoot = "C:\\repo\\project";
      const windowsSlashRoot = "C:/repo/project";
      const normalizedRemoteRoot = "c:/repo/project";
      const baselineCommitSha = "c".repeat(40);
      const tddWorkspaceRoots: string[] = [];
      const controlledHostCaller: SpecHostCaller = {
        async writeSpecArtifacts(input) {
          return {
            ...successfulControlledSpecWrite(input, baselineCommitSha),
            canonicalWorkspaceRoot: windowsBackslashRoot,
          };
        },
        async runTddFailFirst(input) {
          tddWorkspaceRoots.push(input.workspaceRoot);
          return {
            status: "red_confirmed",
            baseCommitSha: baselineCommitSha,
            promiseChecks: input.promiseChecks.map(check => ({
              promiseId: check.promiseId ?? "",
              command: check.argv.join(" "),
              argv: [...check.argv],
              launched: true,
              exitCode: 1,
              timedOut: false,
              durationMs: 1,
              outputSnippet: "controlled failing promise output",
            })),
            regressionChecks: input.regressionChecks.map(check => ({
              label: check.label,
              command: check.argv.join(" "),
              argv: [...check.argv],
              launched: true,
              exitCode: 0,
              timedOut: false,
              durationMs: 1,
              outputSnippet: "controlled passing regression output",
            })),
            summary: "controlled red receipt for the remote Windows binding",
            baseCommitVerified: true,
            workingTreeClean: true,
            postRunClean: true,
          };
        },
      };
      const remoteHostClientRepo: HostClientRepo = {
        async probe() {
          return {
            platform: "win32",
            nodeVersion: process.version,
            dataDirReady: true,
          };
        },
        async canonicalizePaths(hostId, input) {
          expect(hostId).toBe(remoteHostId);
          return {
            canonicalWorkspaceRoot: windowsBackslashRoot,
            caseSensitiveVolume: false,
            entries: input.paths.map(rawPath => {
              const repoRelPosixPath = rawPath.replace(/\\/g, "/");
              return {
                rawPath,
                ok: true,
                repoRelPosixPath,
                collisionKey: repoRelPosixPath.toLowerCase(),
                errorCode: null,
                message: null,
              };
            }),
          };
        },
        async verifyArtifactReceipt() {
          throw new Error("verifyArtifactReceipt is outside this test scope");
        },
      };
      const remoteDagRunService = createDagRunService({
        sqliteRepo: createDagSqliteRepo(env.host.bb),
        hostClientRepo: remoteHostClientRepo,
        featureExecutionGate: gateRunId => env.specSqliteRepo.evaluateFeatureExecutionGate(gateRunId),
      });
      const controlledService = createSpecPlannerService({
        sqliteRepo: env.specSqliteRepo,
        hostCaller: controlledHostCaller,
        coreBridgeService: env.coreBridgeService,
        dagRunService: remoteDagRunService,
        nowFn: () => TEST_NOW_MS,
      });

      createRun(env, runId);
      const spec = await controlledService.generateSpecAndAdr({
        ...makeDocInput(runId, windowsBackslashRoot),
        hostId: remoteHostId,
      });
      expect(env.specSqliteRepo.getSpecPublicationState(spec.specId)).toEqual({
        published: true,
        baselineCommitSha,
      });
      const binding = env.host.bb.storage.database()
        .prepare("SELECT workspace_root AS workspaceRoot, host_id AS hostId FROM dag_runs WHERE run_id = ?")
        .get(runId) as { workspaceRoot: string | null; hostId: string | null };
      expect(binding).toEqual({
        workspaceRoot: normalizedRemoteRoot,
        hostId: remoteHostId,
      });

      for (const workspaceVariant of [windowsSlashRoot, windowsBackslashRoot]) {
        const compiled = await remoteDagRunService.compileWaveDag({
          runId,
          workspaceRoot: workspaceVariant,
          hostId: remoteHostId,
          projectMode: "brownfield",
          nodes: [{
            nodeId: "root",
            title: "Windows remote tracer",
            dependsOn: [],
            ownsPaths: ["tests/promise-red.mjs"],
            tracer: true,
          }],
        });
        expect(compiled.ok).toBe(true);
        expect(compiled.issues.some(issue => issue.code === "workspace_binding_mismatch")).toBe(false);

        const verification = await controlledService.verifyTddFailFirst({
          runId,
          specId: spec.specId,
          workspaceRoot: workspaceVariant,
          hostId: remoteHostId,
          routeKind: "feature",
          dfaPassed: true,
          expectedBaseCommitSha: baselineCommitSha,
          totalTimeoutMs: 30000,
          regressionChecks: [],
        });
        expect(verification.status).toBe("red_confirmed");
      }
      expect(tddWorkspaceRoots).toEqual([normalizedRemoteRoot, normalizedRemoteRoot]);
    } finally {
      await disposeSpecIntegrationEnv(env);
    }
  });

  it("B04 compileWaveDag inherits the bound non-local host when hostId is omitted", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-b04-compile-bound-host";
      createRun(env, runId);
      const first = await env.dagRunService.compileWaveDag({
        runId,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        projectMode: "brownfield",
        nodes: [{
          nodeId: "compile-v1",
          title: "Initial compile slice",
          dependsOn: [],
          ownsPaths: ["tests/promise-red.mjs"],
          tracer: true,
        }],
      });
      expect(first.ok).toBe(true);
      const omittedHostInput = {
        runId,
        workspaceRoot,
        projectMode: "brownfield",
        nodes: [{
          nodeId: "compile-v2",
          title: "Recompiled inherited-host slice",
          dependsOn: [],
          ownsPaths: ["tests/promise-green.mjs"],
          tracer: true,
        }],
      } as unknown as Parameters<DagRunService["compileWaveDag"]>[0];
      const second = await env.dagRunService.compileWaveDag(omittedHostInput);
      expect(second.ok).toBe(true);
      const canonicalizeHostIds = env.host.harness.inspection.experimental_hostRpcCalls
        .filter(call => call.method === "canonicalizePaths")
        .map(call => call.hostId);
      expect(canonicalizeHostIds.slice(-2)).toEqual([ENROLLED_HOST_ID, ENROLLED_HOST_ID]);
      expect(canonicalizeHostIds).not.toContain("local");
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("rejects partial TDD promise checks and command overrides that diverge from the persisted contract", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const spec = await createApprovedSpecWithDfa(env, workspaceRoot, "run-tdd-contract-strict");
      const contractChecks = makeContractChecks(spec);
      expect(contractChecks).toHaveLength(SPEC_PROMISE_IDS.length);
      await expect(env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput("run-tdd-contract-strict", spec.specId, workspaceRoot, {
          promiseChecks: contractChecks.slice(0, 1),
        }),
      )).rejects.toThrow(/missing_tdd_promise_ids/);

      const tamperedChecks = contractChecks.map((check, index) => index === 0
        ? { ...check, argv: ["node", "tests/promise-green.mjs"] }
        : check);
      await expect(env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput("run-tdd-contract-strict", spec.specId, workspaceRoot, {
          promiseChecks: tamperedChecks,
        }),
      )).rejects.toThrow(/tdd_command_contract_mismatch:data-schema/);
      expect(env.specSqliteRepo.getSpecDocument(spec.specId)?.tddLockStatus).toBe("pending");
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("ignores spoofed routeKind, dfaPassed, and criticVerdict fields when evaluating feature unlocks", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      createRun(env, "run-db-source-of-truth");
      const spec = await env.specPlannerService.generateSpecAndAdr(
        makeDocInput("run-db-source-of-truth", workspaceRoot),
      );
      await env.specPlannerService.forkDagWithSmartOp(makeAddForkInput("run-db-source-of-truth", {
        compileWave: true,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
      }));
      const result = await env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput("run-db-source-of-truth", spec.specId, workspaceRoot, {
          routeKind: "fix",
          dfaPassed: true,
        }),
      );
      expect(result.status).toBe("red_confirmed");
      expect(result.canUnlockFeatureExecution.unlocked).toBe(false);
      expect(result.canUnlockFeatureExecution.blockingReasons).toContain("missing_g4_critic");
      expect(result.canUnlockFeatureExecution.blockingReasons).not.toContain("agentproof_dfa_failed");

      const criticSpoofInput = {
        ...makeVerifyTddInput("run-db-source-of-truth", spec.specId, workspaceRoot),
        criticVerdict: "approved",
      } as unknown as SpecVerifyTddLockCallInput;
      await expect(env.specPlannerService.verifyTddFailFirst(criticSpoofInput)).rejects.toThrow();
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("rejects empty DAGs, tampered critic contracts, and unmapped validation promises in G4", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      createRun(env, "run-plan-critic-strict");
      const spec = await env.specPlannerService.generateSpecAndAdr(
        makeDocInput("run-plan-critic-strict", workspaceRoot),
      );
      const emptyDag = env.specPlannerService.submitPlanCritic(makeCriticInput("run-plan-critic-strict", {
        specId: spec.specId,
        dagNodeIds: [],
        nodePromiseMap: {},
      }));
      expect(emptyDag.verdict).toBe("rejected");
      expect(emptyDag.blockingReasons).toContain("empty_dag");

      const tamperedSynthesis = makeSynthesis({
        validationContract: makeValidationContract({
          "data-schema": { checkArgv: ["tests/promise-green.mjs"] },
        }),
      });
      expect(() => env.specPlannerService.submitPlanCritic(makeCriticInput("run-plan-critic-strict", {
        specId: spec.specId,
        synthesis: tamperedSynthesis,
      }))).toThrow(/critic_contract_mismatch/);

      const unmapped = env.specPlannerService.submitPlanCritic(makeCriticInput("run-plan-critic-strict", {
        specId: spec.specId,
        nodePromiseMap: {
          "node-data": ["data-schema"],
          "node-api": ["api-rpc"],
          "node-behavior": ["behavior-flow"],
          "node-ui": ["ui-screen"],
          "node-ops": [],
        },
      }));
      expect(unmapped.verdict).toBe("rejected");
      expect(unmapped.blockingReasons.some(reason => reason.startsWith("unmapped_spec_promises"))).toBe(true);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("uses fresh DB critic state when deciding whether a completed TDD lock can unlock execution", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const synthesis = makeSynthesis({ validationContract: makeSlowRedValidationContract() });
      const spec = await createApprovedSpecWithDfa(env, workspaceRoot, "run-tdd-critic-race", {
        validationContract: makeSlowRedValidationContract(),
      });
      const verificationOutcome = env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput("run-tdd-critic-race", spec.specId, workspaceRoot),
      ).then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error }),
      );
      await new Promise(resolve => setTimeout(resolve, 25));
      const rejected = env.specPlannerService.submitPlanCritic(makeCriticInput("run-tdd-critic-race", {
        specId: spec.specId,
        synthesis,
        criticNotes: [{ code: "spec_goldplating", detail: "Concurrent review rejected the plan." }],
      }));
      expect(rejected.verdict).toBe("rejected");
      const outcome = await verificationOutcome;
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) {
        throw outcome.error;
      }
      expect(outcome.value.status).toBe("red_confirmed");
      expect(outcome.value.canUnlockFeatureExecution.unlocked).toBe(false);
      expect(outcome.value.canUnlockFeatureExecution.blockingReasons).toContain("missing_g4_critic");
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("rejects a stale TDD write when a newer spec version appears concurrently", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      createRun(env, "run-tdd-stale-spec");
      const docInput = makeDocInput("run-tdd-stale-spec", workspaceRoot);
      docInput.synthesis = makeSynthesis({ validationContract: makeSlowRedValidationContract() });
      const firstSpec = await env.specPlannerService.generateSpecAndAdr(docInput);
      const verificationOutcome = env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput("run-tdd-stale-spec", firstSpec.specId, workspaceRoot),
      ).then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error }),
      );
      await new Promise(resolve => setTimeout(resolve, 25));
      const secondSpec = await env.specPlannerService.generateSpecAndAdr(docInput);
      expect(secondSpec.version).toBe(firstSpec.version + 1);
      const outcome = await verificationOutcome;
      expect(outcome.ok).toBe(false);
      if (outcome.ok) {
        throw new Error("stale TDD verification unexpectedly succeeded");
      }
      expect(outcome.error).toBeInstanceOf(Error);
      expect((outcome.error as Error).message).toMatch(/stale_spec_version/);
      expect(env.specSqliteRepo.getSpecDocument(firstSpec.specId)?.tddLockStatus).toBe("pending");
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("keeps execution locked with runner_error for dirty source files, missing git HEAD, or base SHA mismatch", async () => {
    const env = createSpecIntegrationEnv();
    const dirtyWorkspace = makeWorkspace();
    const noGitWorkspace = mkdtempSync(join(tmpdir(), "go-spec-int-nogit-"));
    const mismatchWorkspace = makeWorkspace();
    try {
      writeFileSync(workspacePath(dirtyWorkspace, "tests/promise-red.mjs"), "process.exit(0);\n");
      const dirtyReceipt = await callSpecHostDirect(env, {
        workspaceRoot: dirtyWorkspace,
        promiseChecks: [{
          promiseId: "data-schema",
          label: "data-schema",
          argv: [process.execPath, "tests/promise-red.mjs"],
          timeoutMs: 15000,
        }],
        regressionChecks: [],
        expectedBaseCommitSha: gitHead(dirtyWorkspace),
        requireCleanGit: true,
        totalTimeoutMs: 10000,
      });
      expect(dirtyReceipt.status).toBe("runner_error");
      expect(dirtyReceipt.baseCommitVerified).toBe(true);
      expect(dirtyReceipt.workingTreeClean).toBe(false);
      expect(dirtyReceipt.failureReasons).toContain("working_tree_dirty");
      expect(dirtyReceipt.promiseChecks).toEqual([]);

      mkdirSync(workspacePath(noGitWorkspace, "tests"), { recursive: true });
      writeFileSync(workspacePath(noGitWorkspace, "tests/promise-red.mjs"), "process.exit(1);\n");
      const noGitReceipt = await callSpecHostDirect(env, {
        workspaceRoot: noGitWorkspace,
        promiseChecks: [{
          promiseId: "data-schema",
          label: "data-schema",
          argv: [process.execPath, "tests/promise-red.mjs"],
          timeoutMs: 15000,
        }],
        regressionChecks: [],
        requireCleanGit: true,
        totalTimeoutMs: 10000,
      });
      expect(noGitReceipt.status).toBe("runner_error");
      expect(noGitReceipt.baseCommitSha).toBe("no-git-head");
      expect(noGitReceipt.failureReasons).toContain("missing_git_head");
      expect(noGitReceipt.promiseChecks).toEqual([]);

      const mismatchReceipt = await callSpecHostDirect(env, {
        workspaceRoot: mismatchWorkspace,
        promiseChecks: [{
          promiseId: "data-schema",
          label: "data-schema",
          argv: [process.execPath, "tests/promise-red.mjs"],
          timeoutMs: 15000,
        }],
        regressionChecks: [],
        expectedBaseCommitSha: "0000000000000000000000000000000000000000",
        requireCleanGit: true,
        totalTimeoutMs: 10000,
      });
      expect(mismatchReceipt.status).toBe("runner_error");
      expect(mismatchReceipt.baseCommitVerified).toBe(false);
      expect(mismatchReceipt.failureReasons).toContain("base_commit_mismatch");
      expect(mismatchReceipt.promiseChecks).toEqual([]);
    } finally {
      await disposeSpecIntegrationEnv(env, [dirtyWorkspace, noGitWorkspace, mismatchWorkspace]);
    }
  });

  it("rejects fork parents owned by another run and parent nodes whose SHA was tampered", async () => {
    const env = createSpecIntegrationEnv();
    try {
      createRun(env, "run-fork-parent-a");
      createRun(env, "run-fork-parent-b");
      const parent = await env.specPlannerService.forkDagWithSmartOp(
        makeAddForkInput("run-fork-parent-a"),
      );
      await expect(env.specPlannerService.forkDagWithSmartOp({
        ...makeAddForkInput("run-fork-parent-b"),
        parentForkId: parent.fork.forkId,
        parentNodes: parent.nodes,
      })).rejects.toThrow(/parent_fork_run_mismatch/);

      const tamperedNodes = parent.nodes.map(node => node.nodeId === "leaf"
        ? { ...node, title: "Tampered leaf title" }
        : node);
      await expect(env.specPlannerService.forkDagWithSmartOp({
        ...makeAddForkInput("run-fork-parent-a"),
        parentForkId: parent.fork.forkId,
        parentNodes: tamperedNodes,
      })).rejects.toThrow(/parent_dag_sha_mismatch/);
    } finally {
      await disposeSpecIntegrationEnv(env);
    }
  });

  it("rejects unknown runs before writing files and rejects colliding ADR filenames", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      await expect(env.specPlannerService.generateSpecAndAdr(
        makeDocInput("run-does-not-exist", workspaceRoot),
      )).rejects.toThrow(/run_not_found/);
      expect(existsSync(workspacePath(workspaceRoot, ".orchestrator"))).toBe(false);

      createRun(env, "run-adr-collision");
      const collisionInput = makeDocInput("run-adr-collision", workspaceRoot);
      collisionInput.synthesis = makeSynthesis({
        adrRefs: [
          makeAdr("ADR-001"),
          makeAdr("ADR 001", { title: "Colliding normalized ADR filename" }),
        ],
      });
      await expect(env.specPlannerService.generateSpecAndAdr(collisionInput))
        .rejects.toThrow(/duplicate_adr_filename_collision/);
      expect(existsSync(workspacePath(workspaceRoot, ".orchestrator/specs/run-adr-collision/02-spec.md"))).toBe(false);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });


  it("R01 rejects unregistered or unknown-role stock tool callers, read-only roles, and cross-project callers", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-r01-tool-auth";
      createRun(env, runId);
      const operations = [
        {
          toolName: "graph_orchestrator_spec_council",
          input: { operation: "council", input: makeCouncilInput(runId) },
        },
        {
          toolName: "graph_orchestrator_spec_council",
          input: { operation: "generate_doc", input: makeDocInput(runId, workspaceRoot) },
        },
        {
          toolName: "graph_orchestrator_spec_verify",
          input: { operation: "fork_dag", input: makeAddForkInput(runId) },
        },
        {
          toolName: "graph_orchestrator_spec_verify",
          input: { operation: "critic", input: makeCriticInput(runId) },
        },
        {
          toolName: "graph_orchestrator_spec_verify",
          input: {
            operation: "tdd_lock",
            input: makeVerifyTddInput(runId, "spec-r01-probe", workspaceRoot),
          },
        },
      ];

      for (const operation of operations) {
        await expect(executeToolWithContext(env, operation.toolName, operation.input, {}))
          .rejects.toThrow(/authorization_denied: caller thread lacks an authorized writer role/);
        await expect(executeToolWithContext(env, operation.toolName, operation.input, {
          experimental_vkCaller: { kind: "unknown-role", role: "unknown-role" },
        })).rejects.toThrow(/authorization_denied: caller thread lacks an authorized writer role/);
        await expect(executeToolWithRole(env, operation.toolName, operation.input, "pm-readonly"))
          .rejects.toThrow(/authorization_denied: read-only role cannot invoke mutating spec operation/);
      }

      const caller = await spawnSpecToolCaller(env, runId);
      for (const operation of operations) {
        await expect(executeToolWithContext(env, operation.toolName, operation.input, {
          threadId: caller.threadId,
          projectId: caller.projectId + "-wrong",
        })).rejects.toThrow(/project_scope_mismatch/);
      }

      const councilRaw = await callAgentToolAsRegisteredRole(env, "graph_orchestrator_spec_council", {
        operation: "council",
        input: makeCouncilInput(runId),
      }, runId);
      const council = parseToolJson(councilRaw);
      expect(typeof council["sessionId"]).toBe("string");
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("R02 rejects relative and absolute runner paths on both server validation and host execution", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-r02-command-paths";
      createRun(env, runId);
      const cases = [
        { name: "custom-relative-pytest", command: "custom/pytest", args: ["tests/promise-red.mjs"] },
        { name: "dot-relative-vitest", command: "./vitest", args: ["run"] },
        { name: "absolute-evil-pytest", command: "/tmp/evil/pytest", args: ["tests/promise-red.mjs"] },
      ];

      for (const testCase of cases) {
        const validationContract = SPEC_PROMISE_IDS.map(promiseId => makePromise(promiseId, {
          checkCommand: testCase.command,
          checkArgv: testCase.args,
        }));
        const docInput = makeDocInput(runId, workspaceRoot);
        docInput.synthesis = makeSynthesis({ validationContract });
        await expect(env.specPlannerService.generateSpecAndAdr(docInput)).rejects.toThrow(
          /G2 spec validation failed:.*invalid_tdd_command:data-schema:executable_path_not_allowed/,
        );
        expect(validateApprovedTddCommand([testCase.command, ...testCase.args])).toEqual({
          ok: false,
          reason: "executable_path_not_allowed",
        });

        const receipt = await callSpecHostDirect(env, {
          workspaceRoot,
          promiseChecks: [{
            promiseId: "data-schema",
            label: testCase.name,
            argv: [testCase.command, ...testCase.args],
            timeoutMs: 15000,
          }],
          regressionChecks: [],
          expectedBaseCommitSha: gitHead(workspaceRoot),
          requireCleanGit: true,
          totalTimeoutMs: 10000,
        });
        expect(receipt.status).toBe("runner_error");
        expect(receipt.promiseChecks[0]?.launched).toBe(false);
        expect(receipt.promiseChecks[0]?.runnerFailureReason).toContain("executable_path_not_allowed");
      }
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("R03 scrubs structured JSON secrets before persisting TDD output evidence", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const spec = await createApprovedSpecWithDfa(env, workspaceRoot, "run-r03-json-secret", {
        validationContract: makeValidationContract({
          "data-schema": { checkArgv: ["tests/secret-json-red.mjs"] },
        }),
      });
      const result = await env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput("run-r03-json-secret", spec.specId, workspaceRoot),
      );
      expect(result.status).toBe("red_confirmed");
      const persisted = env.specSqliteRepo.getSpecDocument(spec.specId);
      const outputSnippet = persisted?.tddReceipt?.promiseChecks[0]?.outputSnippet ?? "";
      expect(outputSnippet).not.toContain("DUMMY_VALUE");
      expect(outputSnippet).not.toContain("secret-xyz");
      expect(outputSnippet).toContain("[REDACTED]");
      expect(persisted?.tddReceipt?.promiseChecks[0]?.exitCode).toBe(1);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("R04 and S04 reject recompilation against a different workspace or host and resolve an omitted hostId to the bound host", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    const otherWorkspaceRoot = makeWorkspace();
    try {
      createRun(env, "run-r04-recompile-binding");
      await compileBoundSpecPromiseDag(env, "run-r04-recompile-binding", workspaceRoot);
      const baseCompileInput = {
        runId: "run-r04-recompile-binding",
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        projectMode: "brownfield" as const,
        specPromises: [...SPEC_PROMISE_IDS],
        nodes: [
          {
            nodeId: "root",
            title: "Data and API tracer",
            dependsOn: [],
            ownsPaths: ["tests/promise-red.mjs"],
            tracer: true,
            specPromiseIds: ["data-schema", "api-rpc"],
          },
          {
            nodeId: "middle",
            title: "Behavior slice",
            dependsOn: ["root"],
            ownsPaths: ["tests/promise-green.mjs"],
            specPromiseIds: ["behavior-flow"],
          },
          {
            nodeId: "leaf",
            title: "UI and operations slice",
            dependsOn: ["middle"],
            ownsPaths: ["tests/regression-ok.mjs"],
            specPromiseIds: ["ui-screen", "ops-hardening"],
          },
        ],
      };
      const workspaceMismatch = await env.dagRunService.compileWaveDag({
        ...baseCompileInput,
        workspaceRoot: otherWorkspaceRoot,
      });
      expect(workspaceMismatch.ok).toBe(false);
      expect(workspaceMismatch.issues[0]?.code).toBe("workspace_binding_mismatch");
      const hostMismatch = await env.dagRunService.compileWaveDag({
        ...baseCompileInput,
        hostId: "host_unbound",
      });
      expect(hostMismatch.ok).toBe(false);
      expect(hostMismatch.issues[0]?.code).toBe("host_binding_mismatch");

      createRun(env, "run-s04-omitted-host");
      await compileBoundSpecPromiseDag(env, "run-s04-omitted-host", workspaceRoot);
      const spec = await env.specPlannerService.generateSpecAndAdr({
        ...makeDocInput("run-s04-omitted-host", workspaceRoot),
        hostId: undefined,
      });
      const tdd = await env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput("run-s04-omitted-host", spec.specId, workspaceRoot, {
          hostId: undefined,
        }),
      );
      expect(tdd.status).toBe("red_confirmed");
      const hostCalls = env.host.harness.inspection.experimental_hostRpcCalls;
      expect(hostCalls.some(call =>
        call.method === "writeSpecArtifacts" && call.hostId === ENROLLED_HOST_ID
      )).toBe(true);
      expect(hostCalls.some(call =>
        call.method === "runTddFailFirst" && call.hostId === ENROLLED_HOST_ID
      )).toBe(true);
      expect(hostCalls.some(call =>
        (call.method === "writeSpecArtifacts" || call.method === "runTddFailFirst") && call.hostId === "local"
      )).toBe(false);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot, otherWorkspaceRoot]);
    }
  });

  it("R05 rejects caller cwdRelative overrides and classifies a missing imported test module as runner_error", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const cwdSpec = await createApprovedSpecWithDfa(env, workspaceRoot, "run-r05-cwd-contract", {
        validationContract: makeValidationContract({
          "data-schema": { cwdRelative: "tests" },
        }),
      });
      const cwdChecks = makeContractChecks(cwdSpec).map((check, index) => index === 0
        ? { ...check, cwdRelative: "." }
        : check);
      await expect(env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput("run-r05-cwd-contract", cwdSpec.specId, workspaceRoot, {
          promiseChecks: cwdChecks,
        }),
      )).rejects.toThrow(/cwd_relative_mismatch: data-schema/);

      const missingModuleWorkspace = makeWorkspace();
      try {
        const missingModuleSpec = await createApprovedSpecWithDfa(
          env,
          missingModuleWorkspace,
          "run-r05-missing-module",
          {
            validationContract: makeValidationContract({
              "data-schema": { checkArgv: ["tests/import-missing.mjs"] },
            }),
          },
        );
        const result = await env.specPlannerService.verifyTddFailFirst(
          makeVerifyTddInput("run-r05-missing-module", missingModuleSpec.specId, missingModuleWorkspace),
        );
        expect(result.status).toBe("error");
        expect(result.status).not.toBe("red_confirmed");
        expect(result.receipt.status).toBe("runner_error");
        expect(result.receipt.promiseChecks[0]?.launched).toBe(true);
        expect(result.receipt.promiseChecks[0]?.exitCode).toBe(1);
        expect(result.receipt.promiseChecks[0]?.runnerFailureReason).toBe("module_not_found");
        expect(result.canUnlockFeatureExecution.unlocked).toBe(false);
      } finally {
        rmSync(missingModuleWorkspace, { recursive: true, force: true });
      }
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("B05 classifies a missing node --test target as runner_error and keeps execution locked", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-b05-missing-node-test-target";
      const validationContract = makeValidationContract({
        "data-schema": {
          checkArgv: ["--test", "tests/missing-file-does-not-exist.test.mjs"],
        },
      });
      const spec = await createApprovedSpecWithDfa(env, workspaceRoot, runId, { validationContract });
      const result = await env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput(runId, spec.specId, workspaceRoot),
      );
      expect(result.status).toBe("error");
      expect(result.receipt.status).toBe("runner_error");
      expect(result.receipt.status).not.toBe("red_confirmed");
      expect(result.receipt.promiseChecks[0]).toMatchObject({
        launched: false,
        runnerFailureReason: "test_target_not_found",
      });
      expect(result.canUnlockFeatureExecution.unlocked).toBe(false);
      expect(env.specSqliteRepo.getSpecDocument(spec.specId)?.tddLockStatus).toBe("error");
      const authorization = await env.dagRunService.authorizeNode({ runId, nodeId: "root" });
      expect(authorization).toMatchObject({
        allowed: false,
        reasonCode: "test_target_not_found",
      });
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });


  it("B05 classifies a real Node ERR_INVALID_ARG_VALUE bootstrap failure as runner_error and keeps authorization denied", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-b05-node-invalid-arg-value";
      const validationContract = makeValidationContract({
        "data-schema": {
          checkArgv: ["--test", "--test-shard", "tests/promise-red.mjs"],
        },
      });
      const spec = await createApprovedSpecWithDfa(env, workspaceRoot, runId, { validationContract });
      const result = await env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput(runId, spec.specId, workspaceRoot),
      );

      expect(result.status).toBe("error");
      expect(result.status).not.toBe("red_confirmed");
      expect(result.receipt.status).toBe("runner_error");
      expect(result.receipt.status).not.toBe("red_confirmed");
      const invalidArgCheck = result.receipt.promiseChecks[0];
      expect(invalidArgCheck).toMatchObject({
        launched: true,
        timedOut: false,
        runnerFailureReason: "runner_runtime_error",
      });
      expect(invalidArgCheck?.exitCode).not.toBe(0);
      expect(invalidArgCheck?.outputSnippet).toContain("ERR_INVALID_ARG_VALUE");
      expect(result.canUnlockFeatureExecution.unlocked).toBe(false);
      expect(env.specSqliteRepo.getSpecDocument(spec.specId)?.tddLockStatus).toBe("error");
      const authorization = await env.dagRunService.authorizeNode({ runId, nodeId: "root" });
      expect(authorization.allowed).toBe(false);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("R06 pins the spec generation commit and keeps execution locked when the baseline advances or a check dirties source", async () => {
    const env = createSpecIntegrationEnv();
    const advancedWorkspace = makeWorkspace();
    const dirtyWorkspace = makeWorkspace();
    try {
      const advancedSpec = await createApprovedSpecWithDfa(env, advancedWorkspace, "run-r06-advanced-head");
      const pinnedBase = env.specSqliteRepo.getSpecBaselineCommit(advancedSpec.specId);
      expect(pinnedBase).toMatch(/^[0-9a-f]{40}$/i);
      writeWorkspaceFile(advancedWorkspace, "src/evolution.txt", "advanced head\n");
      commitWorkspacePath(advancedWorkspace, "src/evolution.txt", "advance the repository head");
      expect(gitHead(advancedWorkspace)).not.toBe(pinnedBase);
      const advancedResult = await env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput("run-r06-advanced-head", advancedSpec.specId, advancedWorkspace, {
          expectedBaseCommitSha: undefined,
        }),
      );
      expect(advancedResult.status).toBe("error");
      expect(advancedResult.receipt.status).toBe("runner_error");
      expect(advancedResult.receipt.failureReasons).toContain("base_commit_mismatch");
      expect(advancedResult.receipt.promiseChecks).toEqual([]);
      expect(advancedResult.canUnlockFeatureExecution.unlocked).toBe(false);

      const dirtySpec = await createApprovedSpecWithDfa(env, dirtyWorkspace, "run-r06-postrun-dirty", {
        validationContract: makeValidationContract({
          "data-schema": { checkArgv: ["tests/dirtying-red.mjs"] },
        }),
      });
      const dirtyResult = await env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput("run-r06-postrun-dirty", dirtySpec.specId, dirtyWorkspace),
      );
      expect(dirtyResult.status).toBe("error");
      expect(dirtyResult.receipt.status).toBe("runner_error");
      expect(dirtyResult.receipt.postRunClean).toBe(false);
      expect(dirtyResult.receipt.failureReasons).toContain("post_run_working_tree_dirty");
      expect(dirtyResult.canUnlockFeatureExecution.unlocked).toBe(false);
      expect(env.specSqliteRepo.getSpecDocument(dirtySpec.specId)?.tddLockStatus).toBe("error");
    } finally {
      await disposeSpecIntegrationEnv(env, [advancedWorkspace, dirtyWorkspace]);
    }
  });

  it("B06 blocks unpublished spec evidence in flight and rejects a wrong-base TDD receipt after publication", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-b06-publication-gate";
      createRun(env, runId);
      const writeStarted = createDeferred<undefined>();
      const releaseWrite = createDeferred<undefined>();
      const controlledHostCaller: SpecHostCaller = {
        writeSpecArtifacts(input) {
          writeStarted.resolve(undefined);
          return releaseWrite.promise.then(() => successfulControlledSpecWrite(input, gitHead(workspaceRoot)));
        },
        async runTddFailFirst(input) {
          return controlledTddReceipt(input, {
            status: "red_confirmed",
            baseCommitSha: "b".repeat(40),
            promiseExitCode: 1,
            summary: "controlled red receipt with the wrong base commit",
          });
        },
      };
      const controlledService = createSpecPlannerService({
        sqliteRepo: env.specSqliteRepo,
        hostCaller: controlledHostCaller,
        coreBridgeService: env.coreBridgeService,
        dagRunService: env.dagRunService,
        nowFn: () => TEST_NOW_MS,
      });
      const generation = controlledService.generateSpecAndAdr(makeDocInput(runId, workspaceRoot));
      await writeStarted.promise;
      const unpublishedSpec = env.specSqliteRepo.getLatestSpecDocument(runId);
      expect(unpublishedSpec).not.toBeNull();
      if (unpublishedSpec === null) {
        throw new Error("unpublished spec row missing during in-flight host write");
      }
      expect(env.specSqliteRepo.getSpecPublicationState(unpublishedSpec.specId).published).toBe(false);

      const precompile = await env.dagRunService.compileWaveDag({
        runId,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        projectMode: "brownfield",
        nodes: [{
          nodeId: "root",
          title: "Publication probe root",
          dependsOn: [],
          ownsPaths: ["tests/promise-red.mjs"],
          tracer: true,
        }],
      });
      expect(precompile.ok).toBe(true);
      expect(() => controlledService.submitPlanCritic(makeCriticInput(runId, {
        specId: unpublishedSpec.specId,
        dagNodeIds: ["root"],
        nodePromiseMap: { root: [] },
      }))).toThrow(/spec_publication_incomplete/);
      await expect(controlledService.verifyTddFailFirst(
        makeVerifyTddInput(runId, unpublishedSpec.specId, workspaceRoot),
      )).rejects.toThrow(/spec_publication_incomplete/);
      expect(await env.dagRunService.authorizeNode({ runId, nodeId: "root" })).toMatchObject({
        allowed: false,
        reasonCode: "spec_publication_incomplete",
      });

      releaseWrite.resolve(undefined);
      const spec = await generation;
      expect(spec.specId).toBe(unpublishedSpec.specId);
      expect(env.specSqliteRepo.getSpecPublicationState(spec.specId)).toEqual({
        published: true,
        baselineCommitSha: gitHead(workspaceRoot),
      });
      const fork = await controlledService.forkDagWithSmartOp(makeAddForkInput(runId, {
        compileWave: true,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
      }));
      expect(fork.compiled?.ok).toBe(true);
      expect(controlledService.submitPlanCritic(makeCriticInput(runId, {
        specId: spec.specId,
      })).verdict).toBe("approved");

      const wrongBase = await controlledService.verifyTddFailFirst(
        makeVerifyTddInput(runId, spec.specId, workspaceRoot, {
          expectedBaseCommitSha: undefined,
        }),
      );
      expect(wrongBase.status).toBe("error");
      expect(wrongBase.receipt.baseCommitSha).toBe("b".repeat(40));
      expect(wrongBase.receipt.pinnedBaselineCommitSha).toBe(gitHead(workspaceRoot));
      expect(env.specSqliteRepo.getSpecDocument(spec.specId)?.tddLockStatus).toBe("error");
      expect(await env.dagRunService.authorizeNode({ runId, nodeId: "root" })).toMatchObject({
        allowed: false,
        reasonCode: "tdd_baseline_commit_mismatch",
      });
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });


  it("B06 denies feature TDD and authorization when publication lacks a pinned baseline commit", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-b06-missing-baseline-pin";
      createRun(env, runId);
      let tddHostCalls = 0;
      const controlledHostCaller: SpecHostCaller = {
        async writeSpecArtifacts(input) {
          const { baseCommitSha: _omittedBaseCommitSha, ...withoutBaseline } =
            successfulControlledSpecWrite(input, gitHead(workspaceRoot));
          return withoutBaseline;
        },
        async runTddFailFirst() {
          tddHostCalls += 1;
          throw new Error("runTddFailFirst must not launch without a pinned baseline");
        },
      };
      const controlledService = createSpecPlannerService({
        sqliteRepo: env.specSqliteRepo,
        hostCaller: controlledHostCaller,
        coreBridgeService: env.coreBridgeService,
        dagRunService: env.dagRunService,
        nowFn: () => TEST_NOW_MS,
      });

      const spec = await controlledService.generateSpecAndAdr(makeDocInput(runId, workspaceRoot));
      expect(env.specSqliteRepo.getSpecPublicationState(spec.specId)).toEqual({
        published: true,
        baselineCommitSha: null,
      });
      const fork = await controlledService.forkDagWithSmartOp(makeAddForkInput(runId, {
        compileWave: true,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
      }));
      expect(fork.compiled?.ok).toBe(true);
      expect(controlledService.submitPlanCritic(makeCriticInput(runId, {
        specId: spec.specId,
      })).verdict).toBe("approved");

      await expect(controlledService.verifyTddFailFirst(
        makeVerifyTddInput(runId, spec.specId, workspaceRoot, {
          expectedBaseCommitSha: "f".repeat(40),
        }),
      )).rejects.toThrow(/spec_baseline_commit_missing/);
      expect(tddHostCalls).toBe(0);
      expect(env.specSqliteRepo.getSpecDocument(spec.specId)?.tddLockStatus).toBe("pending");
      expect(await env.dagRunService.authorizeNode({ runId, nodeId: "root" })).toMatchObject({
        allowed: false,
        reasonCode: "spec_baseline_commit_missing",
      });
      const artifacts = controlledService.getRunArtifacts(runId);
      expect(artifacts.gateStatus?.blockingReasons).toContain("spec_baseline_commit_missing");
      expect(artifacts.gateStatus?.executionUnlocked).toBe(false);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("R07 rejects an older concurrent TDD completion and never lets it overwrite a newer green_violation", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-r07-monotonic-attempts";
      createRun(env, runId);
      const spec = await env.specPlannerService.generateSpecAndAdr(makeDocInput(runId, workspaceRoot));
      const baseCommitSha = gitHead(workspaceRoot);
      let nowMs = 100;
      const hostInvocations: Array<{
        promise: Promise<TddFailFirstHostOutput>;
        resolve: (value: TddFailFirstHostOutput) => void;
      }> = [];
      const tddInputs: TddFailFirstHostInput[] = [];
      const controlledHostCaller: SpecHostCaller = {
        async writeSpecArtifacts() {
          throw new Error("writeSpecArtifacts must not be called by the controlled TDD service");
        },
        runTddFailFirst(input) {
          tddInputs.push(input);
          let resolveInvocation: ((value: TddFailFirstHostOutput) => void) | undefined;
          const promise = new Promise<TddFailFirstHostOutput>(resolve => {
            resolveInvocation = resolve;
          });
          hostInvocations.push({
            promise,
            resolve: value => resolveInvocation?.(value),
          });
          return promise;
        },
      };
      const controlledService = createSpecPlannerService({
        sqliteRepo: env.specSqliteRepo,
        hostCaller: controlledHostCaller,
        coreBridgeService: env.coreBridgeService,
        dagRunService: env.dagRunService,
        nowFn: () => nowMs,
      });
      const controlledReceipt = (status: "red_confirmed" | "green_violation", invocationIndex: number): TddFailFirstHostOutput => {
        const hostInput = tddInputs[invocationIndex];
        if (hostInput === undefined) {
          throw new Error("missing controlled host invocation input");
        }
        return controlledTddReceipt(hostInput, {
          status,
          baseCommitSha,
          promiseExitCode: status === "red_confirmed" ? 1 : 0,
          summary: status,
        });
      };
      const waitForInvocations = async (count: number): Promise<void> => {
        for (let attempt = 0; attempt < 50 && hostInvocations.length < count; attempt += 1) {
          await new Promise(resolve => setTimeout(resolve, 0));
        }
        expect(hostInvocations).toHaveLength(count);
      };
      const settle = (promise: Promise<SpecVerifyTddLockOutput>) => promise.then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error }),
      );

      const input = makeVerifyTddInput(runId, spec.specId, workspaceRoot);
      nowMs = 100;
      const olderOutcome = settle(controlledService.verifyTddFailFirst(input));
      await waitForInvocations(1);
      nowMs = 200;
      const newerOutcome = settle(controlledService.verifyTddFailFirst(input));
      await waitForInvocations(2);

      hostInvocations[1]?.resolve(controlledReceipt("green_violation", 1));
      const newer = await newerOutcome;
      expect(newer.ok).toBe(true);
      if (!newer.ok) {
        throw newer.error;
      }
      expect(newer.value.status).toBe("green_violation");

      hostInvocations[0]?.resolve(controlledReceipt("red_confirmed", 0));
      const older = await olderOutcome;
      expect(older.ok).toBe(false);
      if (older.ok) {
        throw new Error("The older TDD attempt unexpectedly overwrote the newer attempt");
      }
      expect((older.error as Error).message).toMatch(/stale_tdd_attempt/);
      const persisted = env.specSqliteRepo.getSpecDocument(spec.specId);
      expect(persisted?.tddLockStatus).toBe("green_violation");
      expect(persisted?.tddReceipt?.status).toBe("green_violation");
      expect(persisted?.tddReceipt?.attemptSeq).toBe(2);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("B07 and Rec 2 revoke red_confirmed, emit realtime events, and report host_transport_error after transport loss", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-b07-transport-revocation";
      const spec = await createApprovedSpecWithDfa(env, workspaceRoot, runId);
      const input = makeVerifyTddInput(runId, spec.specId, workspaceRoot);
      const first = await env.specPlannerService.verifyTddFailFirst(input);
      expect(first.status).toBe("red_confirmed");
      expect(first.canUnlockFeatureExecution).toEqual({ unlocked: true, blockingReasons: [] });

      const controlledHostCaller: SpecHostCaller = {
        async writeSpecArtifacts() {
          throw new Error("writeSpecArtifacts is outside this test scope");
        },
        async runTddFailFirst() {
          throw new Error("forced_tdd_transport_error");
        },
      };
      const controlledService = createSpecPlannerService({
        sqliteRepo: env.specSqliteRepo,
        hostCaller: controlledHostCaller,
        coreBridgeService: env.coreBridgeService,
        dagRunService: env.dagRunService,
        nowFn: () => TEST_NOW_MS + 1000,
      });
      await expect(controlledService.verifyTddFailFirst(input))
        .rejects.toThrow(/forced_tdd_transport_error/);
      const persisted = env.specSqliteRepo.getSpecDocument(spec.specId);
      expect(persisted?.tddLockStatus).toBe("error");
      expect(persisted?.tddReceipt).toMatchObject({
        status: "runner_error",
        attemptSeq: 2,
      });
      expect(persisted?.tddReceipt?.failureReasons).toContain("host_transport_error");
      expect(await env.dagRunService.authorizeNode({ runId, nodeId: "root" })).toMatchObject({
        allowed: false,
        reasonCode: "host_transport_error",
      });

      const tddEvents = env.host.harness.inspection.realtimeSignals
        .filter(signal => signal.channel === "graph-orchestrator")
        .map(signal => signal.payload as {
          kind?: unknown;
          specId?: unknown;
          status?: unknown;
          attemptSeq?: unknown;
        })
        .filter(payload => payload.specId === spec.specId);
      const startedIndex = tddEvents.findIndex(payload =>
        payload.kind === "spec.tdd.started" && payload.status === "pending" && payload.attemptSeq === 2
      );
      const verifiedIndex = tddEvents.findIndex(payload =>
        payload.kind === "spec.tdd.verified" && payload.status === "error" && payload.attemptSeq === 2
      );
      expect(startedIndex).toBeGreaterThanOrEqual(0);
      expect(verifiedIndex).toBeGreaterThanOrEqual(0);
      expect(verifiedIndex).toBeGreaterThan(startedIndex);

      const artifacts = controlledService.getRunArtifacts(runId);
      expect(artifacts.gateStatus?.blockingReasons?.[0]).toBe("host_transport_error");
      expect(artifacts.gateStatus?.blockingReasons).toContain("host_transport_error");
      expect(artifacts.gateStatus?.blockingReasons).not.toContain("tdd_baseline_commit_mismatch");
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("R13 rolls back orphaned v2 rows, leaves v1 untouched on insert failure, and writes versioned spec artifacts", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-r13-spec-rollback";
      createRun(env, runId);
      const v1 = await env.specPlannerService.generateSpecAndAdr(makeDocInput(runId, workspaceRoot));
      const rootSpecPath = workspacePath(workspaceRoot, ".orchestrator/specs/" + runId + "/02-spec.md");
      const v1SpecPath = workspacePath(workspaceRoot, ".orchestrator/specs/" + runId + "/v1/02-spec.md");
      const v2SpecPath = workspacePath(workspaceRoot, ".orchestrator/specs/" + runId + "/v2/02-spec.md");
      expect(existsSync(v1SpecPath)).toBe(true);
      const v1RootMarkdown = readFileSync(rootSpecPath, "utf8");
      const writeCallCount = () => env.host.harness.inspection.experimental_hostRpcCalls
        .filter(call => call.method === "writeSpecArtifacts").length;

      const writesBeforeInsertFailure = writeCallCount();
      const originalInsert = env.specSqliteRepo.insertSpecDocument;
      env.specSqliteRepo.insertSpecDocument = () => {
        throw new Error("forced_insert_spec_document_failure");
      };
      try {
        await expect(env.specPlannerService.generateSpecAndAdr({
          ...makeDocInput(runId, workspaceRoot),
          title: "Version two must not publish",
        })).rejects.toThrow(/forced_insert_spec_document_failure/);
      } finally {
        env.specSqliteRepo.insertSpecDocument = originalInsert;
      }
      expect(writeCallCount()).toBe(writesBeforeInsertFailure);
      expect(readFileSync(rootSpecPath, "utf8")).toBe(v1RootMarkdown);
      expect(existsSync(v2SpecPath)).toBe(false);
      expect(env.specPlannerService.getRunArtifacts(runId).specs.map(spec => spec.version)).toEqual([1]);

      await expect(env.specPlannerService.generateSpecAndAdr({
        ...makeDocInput(runId, workspaceRoot),
        title: "Version two host write fails",
        synthesis: makeSynthesis({ adrRefs: [makeAdr("../escape")] }),
      })).rejects.toThrow(/unsafe ADR filename|scope/i);
      expect(env.specPlannerService.getRunArtifacts(runId).specs.map(spec => spec.version)).toEqual([1]);
      expect(readFileSync(rootSpecPath, "utf8")).toBe(v1RootMarkdown);
      expect(existsSync(v2SpecPath)).toBe(false);

      const v2 = await env.specPlannerService.generateSpecAndAdr({
        ...makeDocInput(runId, workspaceRoot),
        title: "Version two publishes successfully",
      });
      expect(v2.version).toBe(v1.version + 1);
      expect(existsSync(v2SpecPath)).toBe(true);
      expect(readFileSync(rootSpecPath, "utf8")).toBe(readFileSync(v2SpecPath, "utf8"));
      expect(readFileSync(v1SpecPath, "utf8")).toBe(v1RootMarkdown);
      expect(env.specPlannerService.getRunArtifacts(runId).specs.map(spec => spec.version)).toEqual([2, 1]);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("B11 rolls back a partially published v2 bundle when an ADR target write fails", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-b11-adr-write-rollback";
      createRun(env, runId);
      const v1 = await env.specPlannerService.generateSpecAndAdr(makeDocInput(runId, workspaceRoot));
      const rootSpecPath = workspacePath(workspaceRoot, ".orchestrator/specs/" + runId + "/02-spec.md");
      const v1SpecPath = workspacePath(workspaceRoot, ".orchestrator/specs/" + runId + "/v1/02-spec.md");
      const v2SpecPath = workspacePath(workspaceRoot, ".orchestrator/specs/" + runId + "/v2/02-spec.md");
      const v1RootMarkdown = readFileSync(rootSpecPath, "utf8");
      const v1VersionedMarkdown = readFileSync(v1SpecPath, "utf8");
      const tooLongAdrId = "ADR-" + "x".repeat(300);

      await expect(env.specPlannerService.generateSpecAndAdr({
        ...makeDocInput(runId, workspaceRoot),
        title: "Version two ADR write fails",
        synthesis: makeSynthesis({ adrRefs: [makeAdr(tooLongAdrId)] }),
      })).rejects.toThrow();
      expect(readFileSync(rootSpecPath, "utf8")).toBe(v1RootMarkdown);
      expect(readFileSync(v1SpecPath, "utf8")).toBe(v1VersionedMarkdown);
      expect(existsSync(v2SpecPath)).toBe(false);
      expect(env.specPlannerService.getRunArtifacts(runId).specs.map(spec => spec.version)).toEqual([1]);
      expect(env.specPlannerService.getRunArtifacts(runId).latestSpec?.specId).toBe(v1.specId);

      const v2 = await env.specPlannerService.generateSpecAndAdr({
        ...makeDocInput(runId, workspaceRoot),
        title: "Version two retry succeeds",
      });
      expect(v2.version).toBe(2);
      expect(existsSync(v2SpecPath)).toBe(true);
      expect(readFileSync(rootSpecPath, "utf8")).toBe(readFileSync(v2SpecPath, "utf8"));
      expect(readFileSync(v1SpecPath, "utf8")).toBe(v1VersionedMarkdown);
      expect(env.specPlannerService.getRunArtifacts(runId).specs.map(spec => spec.version)).toEqual([2, 1]);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });


  it("B11 retains an unpublished v2 after post-write transport loss and recovers by allocating v3", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-b11-post-write-transport-loss";
      const v1 = await createApprovedSpecWithDfa(env, workspaceRoot, runId);
      const v1Verification = await env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput(runId, v1.specId, workspaceRoot),
      );
      expect(v1Verification.status).toBe("red_confirmed");
      expect(v1Verification.canUnlockFeatureExecution).toEqual({ unlocked: true, blockingReasons: [] });

      const forward = env.hostHarness as unknown as {
        experimental_call: (method: string, callInput: unknown) => Promise<unknown>;
      };
      const controlledHostCaller: SpecHostCaller = {
        async writeSpecArtifacts(input) {
          const output = await forward.experimental_call("writeSpecArtifacts", input) as WriteSpecArtifactsHostOutput;
          if (input.version === 2) {
            throw new Error("forced_post_write_transport_loss");
          }
          return output;
        },
        async runTddFailFirst() {
          throw new Error("runTddFailFirst is outside this test scope");
        },
      };
      const controlledService = createSpecPlannerService({
        sqliteRepo: env.specSqliteRepo,
        hostCaller: controlledHostCaller,
        coreBridgeService: env.coreBridgeService,
        dagRunService: env.dagRunService,
        nowFn: () => TEST_NOW_MS + 1000,
      });

      const rootSpecPath = workspacePath(workspaceRoot, ".orchestrator/specs/" + runId + "/02-spec.md");
      const v1SpecPath = workspacePath(workspaceRoot, ".orchestrator/specs/" + runId + "/v1/02-spec.md");
      const v2SpecPath = workspacePath(workspaceRoot, ".orchestrator/specs/" + runId + "/v2/02-spec.md");
      const v3SpecPath = workspacePath(workspaceRoot, ".orchestrator/specs/" + runId + "/v3/02-spec.md");
      const v1VersionedMarkdown = readFileSync(v1SpecPath, "utf8");

      await expect(controlledService.generateSpecAndAdr({
        ...makeDocInput(runId, workspaceRoot),
        title: "Version two lost after the host write",
      })).rejects.toThrow(/forced_post_write_transport_loss/);
      expect(existsSync(v2SpecPath)).toBe(true);
      const v2VersionedMarkdown = readFileSync(v2SpecPath, "utf8");
      expect(readFileSync(rootSpecPath, "utf8")).toBe(v2VersionedMarkdown);
      expect(readFileSync(v1SpecPath, "utf8")).toBe(v1VersionedMarkdown);

      const afterLossArtifacts = controlledService.getRunArtifacts(runId);
      expect(afterLossArtifacts.specs.map(spec => spec.version)).toEqual([2, 1]);
      const unpublishedV2 = afterLossArtifacts.specs.find(spec => spec.version === 2);
      expect(unpublishedV2).toBeDefined();
      if (unpublishedV2 === undefined) {
        throw new Error("unpublished v2 row missing after transport loss");
      }
      expect(env.specSqliteRepo.getSpecPublicationState(unpublishedV2.specId)).toEqual({
        published: false,
        baselineCommitSha: null,
      });
      expect(env.specSqliteRepo.getSpecPublicationState(v1.specId).published).toBe(true);
      expect(await env.dagRunService.authorizeNode({ runId, nodeId: "root" })).toMatchObject({
        allowed: false,
        reasonCode: "spec_publication_incomplete",
      });
      expect(afterLossArtifacts.gateStatus?.blockingReasons?.[0]).toBe("spec_publication_incomplete");

      const v3 = await controlledService.generateSpecAndAdr({
        ...makeDocInput(runId, workspaceRoot),
        title: "Version three recovers publication",
      });
      expect(v3.version).toBe(3);
      expect(v3.specId).not.toBe(unpublishedV2.specId);
      expect(existsSync(v3SpecPath)).toBe(true);
      expect(readFileSync(rootSpecPath, "utf8")).toBe(readFileSync(v3SpecPath, "utf8"));
      expect(readFileSync(v2SpecPath, "utf8")).toBe(v2VersionedMarkdown);
      expect(readFileSync(v1SpecPath, "utf8")).toBe(v1VersionedMarkdown);
      expect(env.specSqliteRepo.getSpecPublicationState(v3.specId)).toEqual({
        published: true,
        baselineCommitSha: gitHead(workspaceRoot),
      });
      expect(env.specSqliteRepo.getSpecPublicationState(unpublishedV2.specId)).toEqual({
        published: false,
        baselineCommitSha: null,
      });
      expect(controlledService.getRunArtifacts(runId).specs.map(spec => spec.version)).toEqual([3, 2, 1]);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("S01 stores distinct prompt hashes for identical proposer components in different positions", async () => {
    const env = createSpecIntegrationEnv();
    try {
      const runId = "run-s01-duplicate-proposers";
      createRun(env, runId);
      const config = makeCouncilConfig(5);
      const firstLayer = config.layers[0];
      const duplicateComponent = { ...firstLayer[0]! };
      firstLayer[0] = duplicateComponent;
      firstLayer[1] = { ...duplicateComponent };
      const proposals = makeCouncilProposals(5);
      proposals[1] = {
        ...proposals[1]!,
        modelId: duplicateComponent.model,
        providerGroup: duplicateComponent.providerGroup,
      };
      const council = env.specPlannerService.runProductCouncil(makeCouncilInput(runId, {
        config,
        proposals,
      }));
      const rows = env.host.bb.storage.database()
        .prepare(
          "SELECT prompt_hash AS promptHash FROM council_entries " +
            "WHERE session_id = ? AND role = 'proposer' AND model_id = ? ORDER BY anon_label ASC",
        )
        .all(council.sessionId, duplicateComponent.model) as Array<{ promptHash: string }>;
      expect(rows).toHaveLength(2);
      expect(rows[0]?.promptHash).toMatch(/^[0-9a-f]{64}$/i);
      expect(rows[1]?.promptHash).toMatch(/^[0-9a-f]{64}$/i);
      expect(rows[0]?.promptHash).not.toBe(rows[1]?.promptHash);
    } finally {
      await disposeSpecIntegrationEnv(env);
    }
  });

  it("S02 aborts local host TDD execution cleanly when the AbortSignal is already aborted", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const controller = new AbortController();
      controller.abort();
      const receipt = await runTddFailFirstOnHost({
        workspaceRoot,
        promiseChecks: [{
          promiseId: "data-schema",
          label: "data-schema",
          argv: [process.execPath, "tests/promise-red.mjs"],
          timeoutMs: 15000,
        }],
        regressionChecks: [],
        expectedBaseCommitSha: gitHead(workspaceRoot),
        requireCleanGit: true,
        totalTimeoutMs: 10000,
      }, { signal: controller.signal });
      expect(receipt.status).toBe("runner_error");
      expect(receipt.promiseChecks[0]?.launched).toBe(false);
      expect(receipt.promiseChecks[0]?.timedOut).toBe(true);
      expect(receipt.promiseChecks[0]?.outputSnippet).toBe("tdd_total_timeout_exceeded");
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("S05 paginates spec and fork artifact lists with limit and offset while keeping latestSpec authoritative", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-s05-artifact-pagination";
      createRun(env, runId);
      for (const sessionMarker of ["one", "two", "three"]) {
        env.specPlannerService.runProductCouncil(makeCouncilInput(runId, {
          promptContext: "Paginated council evidence " + sessionMarker,
        }));
      }
      for (const versionTitle of ["one", "two", "three"]) {
        await env.specPlannerService.generateSpecAndAdr({
          ...makeDocInput(runId, workspaceRoot),
          title: "Paginated spec " + versionTitle,
        });
      }
      for (let index = 0; index < 3; index += 1) {
        await env.specPlannerService.forkDagWithSmartOp(makeAddForkInput(runId));
      }

      const unpaginated = env.specPlannerService.getRunArtifacts(runId);
      expect(unpaginated.sessions).toHaveLength(3);
      const page = env.specPlannerService.getRunArtifacts(runId, { limit: 2, offset: 1 });
      expect(page.sessions.map(session => session.sessionId))
        .toEqual(unpaginated.sessions.slice(1, 3).map(session => session.sessionId));
      expect(page.specs.map(spec => spec.version)).toEqual([2, 1]);
      expect(page.forks.map(fork => fork.forkedAtSeq)).toEqual([2, 3]);
      expect(page.latestSpec?.version).toBe(3);
      expect(page.latestSpec).toEqual(unpaginated.latestSpec);
      expect(page.gateStatus).toEqual(unpaginated.gateStatus);
      const tail = env.specPlannerService.getRunArtifacts(runId, { offset: 2 });
      expect(tail.sessions.map(session => session.sessionId))
        .toEqual(unpaginated.sessions.slice(2).map(session => session.sessionId));
      expect(tail.specs.map(spec => spec.version)).toEqual([1]);
      expect(tail.forks.map(fork => fork.forkedAtSeq)).toEqual([3]);
      expect(tail.latestSpec).toEqual(unpaginated.latestSpec);
      expect(tail.gateStatus).toEqual(unpaginated.gateStatus);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("serializes concurrent spec generation without corrupting per-run versions", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      createRun(env, "run-spec-concurrent");
      const input = makeDocInput("run-spec-concurrent", workspaceRoot);
      const [first, second] = await Promise.all([
        env.specPlannerService.generateSpecAndAdr(input),
        env.specPlannerService.generateSpecAndAdr(input),
      ]);
      expect(first.specId).not.toBe(second.specId);
      expect([first.version, second.version].sort((left, right) => left - right)).toEqual([1, 2]);
      const artifacts = env.specPlannerService.getRunArtifacts("run-spec-concurrent");
      expect(artifacts.specs.map(spec => spec.version).sort((left, right) => left - right)).toEqual([1, 2]);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });
});


describe("Round-5 exact blocker reproductions", () => {
  it("B11 retains an unpublished v2 after malformed post-write output, denies stale v1, and retries as v3", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-b11-postwrite-rollback";
      const v1 = await createApprovedSpecWithDfa(env, workspaceRoot, runId);
      const red = await env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput(runId, v1.specId, workspaceRoot),
      );
      expect(red.status).toBe("red_confirmed");
      expect(red.canUnlockFeatureExecution).toEqual({ unlocked: true, blockingReasons: [] });

      malformedSpecWriteOutputForVersion = 2;
      await expect(env.specPlannerService.generateSpecAndAdr({
        ...makeDocInput(runId, workspaceRoot),
        title: "Post-write malformed v2",
      })).rejects.toThrow(/Invalid input|validation/i);
      malformedSpecWriteOutputForVersion = null;

      const v2 = env.specSqliteRepo.getLatestSpecDocument(runId);
      expect(v2?.version).toBe(2);
      expect(v2?.specId).not.toBe(v1.specId);
      if (v2 === null) {
        throw new Error("malformed post-write generation did not retain its v2 row");
      }
      expect(env.specSqliteRepo.getSpecPublicationState(v2.specId)).toEqual({
        published: false,
        baselineCommitSha: null,
      });
      expect(existsSync(workspacePath(workspaceRoot, ".orchestrator/specs/" + runId + "/v2/02-spec.md"))).toBe(true);
      expect(existsSync(workspacePath(workspaceRoot, ".orchestrator/specs/" + runId + "/02-spec.md"))).toBe(true);
      expect(await env.dagRunService.authorizeNode({ runId, nodeId: "root" })).toMatchObject({
        allowed: false,
        reasonCode: "spec_publication_incomplete",
      });

      const v3 = await env.specPlannerService.generateSpecAndAdr({
        ...makeDocInput(runId, workspaceRoot),
        title: "Recovered post-write v3",
      });
      expect(v3.version).toBe(3);
      expect(env.specSqliteRepo.getSpecPublicationState(v3.specId).published).toBe(true);
      expect(env.specSqliteRepo.getLatestSpecDocument(runId)?.specId).toBe(v3.specId);
    } finally {
      malformedSpecWriteOutputForVersion = null;
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("B05 classifies a real simulated Cargo manifest parse failure as runner_error, never red_confirmed", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    let simulatedCargo: ReturnType<typeof installSimulatedCargoManifestFailure> | null = null;
    try {
      simulatedCargo = installSimulatedCargoManifestFailure(workspaceRoot);
      const runId = "run-b05-cargo-runner-false-red";
      const validationContract = makeValidationContract({
        "data-schema": {
          checkCommand: "cargo",
          checkArgv: ["test"],
        },
      });
      const spec = await createApprovedSpecWithDfa(env, workspaceRoot, runId, { validationContract });
      const result = await env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput(runId, spec.specId, workspaceRoot),
      );
      expect(result.status).toBe("error");
      expect(result.receipt.status).toBe("runner_error");
      expect(result.receipt.status).not.toBe("red_confirmed");
      const cargoCheck = result.receipt.promiseChecks.find(check => check.promiseId === "data-schema");
      expect(cargoCheck).toMatchObject({
        exitCode: 101,
        launched: true,
        timedOut: false,
        runnerFailureReason: "runner_configuration_error",
      });
      expect(cargoCheck?.outputSnippet).toContain("error: failed to parse manifest");
      expect(cargoCheck?.outputSnippet).not.toContain("test result:");
      expect(result.receipt.failureReasons).toContain("runner_configuration_error");
      expect(env.specSqliteRepo.getSpecDocument(spec.specId)?.tddLockStatus).toBe("error");
      expect(await env.dagRunService.authorizeNode({ runId, nodeId: "root" })).toMatchObject({
        allowed: false,
      });
    } finally {
      simulatedCargo?.restore();
      await disposeSpecIntegrationEnv(env, [
        workspaceRoot,
        ...(simulatedCargo === null ? [] : [simulatedCargo.binDir]),
      ]);
    }
  });

  it("B06 recomputes spoofed red receipts, rejects empty and all-passing evidence, and rejects a tampered SQLite row", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-b06-unverified-receipt";
      const spec = await createApprovedSpecWithDfa(env, workspaceRoot, runId);
      const input = makeVerifyTddInput(runId, spec.specId, workspaceRoot);
      const legitimateRed = await env.specPlannerService.verifyTddFailFirst(input);
      expect(legitimateRed.status).toBe("red_confirmed");

      let controlledReceiptMode: "empty" | "all-passing" = "empty";
      const controlledHostCaller: SpecHostCaller = {
        async writeSpecArtifacts() {
          throw new Error("writeSpecArtifacts is outside this test scope");
        },
        async runTddFailFirst(hostInput) {
          if (controlledReceiptMode === "empty") {
            return {
              status: "red_confirmed",
              baseCommitSha: gitHead(workspaceRoot),
              promiseChecks: [],
              regressionChecks: [],
              summary: "controlled red receipt with no evidence",
              baseCommitVerified: true,
              workingTreeClean: true,
              postRunClean: true,
            };
          }
          return controlledTddReceipt(hostInput, {
            status: "red_confirmed",
            baseCommitSha: gitHead(workspaceRoot),
            promiseExitCode: 0,
            summary: "controlled spoofed red receipt",
          });
        },
      };
      const controlledService = createSpecPlannerService({
        sqliteRepo: env.specSqliteRepo,
        hostCaller: controlledHostCaller,
        coreBridgeService: env.coreBridgeService,
        dagRunService: env.dagRunService,
        nowFn: () => TEST_NOW_MS + 1000,
      });

      controlledReceiptMode = "empty";
      const emptyEvidence = await controlledService.verifyTddFailFirst(input);
      expect(emptyEvidence.status).toBe("error");
      expect(emptyEvidence.receipt.status).toBe("runner_error");
      expect(emptyEvidence.receipt.status).not.toBe("red_confirmed");
      expect(emptyEvidence.receipt.failureReasons).toContain("tdd_receipt_evidence_invalid");
      expect(env.specSqliteRepo.getSpecDocument(spec.specId)?.tddLockStatus).toBe("error");
      expect(await env.dagRunService.authorizeNode({ runId, nodeId: "root" })).toMatchObject({
        allowed: false,
      });

      controlledReceiptMode = "all-passing";
      const allPassing = await controlledService.verifyTddFailFirst(input);
      expect(allPassing.status).toBe("green_violation");
      expect(allPassing.receipt.status).toBe("green_violation");
      expect(allPassing.receipt.status).not.toBe("red_confirmed");
      expect(env.specSqliteRepo.getSpecDocument(spec.specId)?.tddLockStatus).toBe("green_violation");
      expect(await env.dagRunService.authorizeNode({ runId, nodeId: "root" })).toMatchObject({
        allowed: false,
        reasonCode: "tdd_green_violation",
      });

      const tamperedReceipt: TddFailFirstHostOutput = {
        ...allPassing.receipt,
        status: "red_confirmed",
        promiseChecks: [],
        failureReasons: undefined,
      };
      env.host.bb.storage.database()
        .prepare("UPDATE spec_documents SET tdd_lock_status = ?, tdd_receipt_json = ? WHERE spec_id = ?")
        .run("red_confirmed", JSON.stringify(tamperedReceipt), spec.specId);
      const tamperedGate = env.specSqliteRepo.evaluateFeatureExecutionGate(runId);
      expect(tamperedGate.allowed).toBe(false);
      expect(tamperedGate.blockingReasons).toContain("tdd_receipt_evidence_invalid");
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("B03 rejects council and spec-generation inline secrets before any persistence", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const councilRunId = "run-b03-council-secret";
      createRun(env, councilRunId);
      const secretProposals = makeCouncilProposals(5);
      const firstProposal = secretProposals[0];
      if (firstProposal === undefined) {
        throw new Error("council proposal fixture missing");
      }
      secretProposals[0] = {
        ...firstProposal,
        summary: firstProposal.summary + " --token DUMMY",
      };
      expect(() => env.specPlannerService.runProductCouncil(makeCouncilInput(councilRunId, {
        proposals: secretProposals,
      }))).toThrow(/council_inline_secret_forbidden/);
      expect(JSON.stringify(env.specPlannerService.getRunArtifacts(councilRunId))).not.toContain("DUMMY");

      for (const [index, secretFlag] of ["--api_key DUMMY", "--access-token DUMMY", "--auth-token DUMMY"].entries()) {
        const runId = "run-b03-generation-secret-" + String(index);
        createRun(env, runId);
        const secretSynthesis = makeSynthesis({
          noGos: ["Do not use deployment credentials inline: " + secretFlag],
        });
        await expect(env.specPlannerService.generateSpecAndAdr({
          ...makeDocInput(runId, workspaceRoot),
          title: "Secret-bearing spec " + String(index),
          synthesis: secretSynthesis,
        })).rejects.toThrow(/inline_secret/);
        expect(JSON.stringify(env.specPlannerService.getRunArtifacts(runId))).not.toContain("DUMMY");
      }

      expect(countTableRows(env, "council_sessions")).toBe(0);
      expect(countTableRows(env, "council_entries")).toBe(0);
      expect(countTableRows(env, "llm_prefix_cache")).toBe(0);
      expect(env.host.harness.inspection.experimental_hostRpcCalls
        .filter(call => call.method === "writeSpecArtifacts")).toHaveLength(0);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("B02 rejects node src/app.js --test as an application script, never as ordered Node test mode", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      writeWorkspaceFile(workspaceRoot, "src/app.js", "process.exit(1);\n");
      commitWorkspacePath(workspaceRoot, "src/app.js", "add an existing application entrypoint");
      const maliciousArgv = ["node", "src/app.js", "--test"];
      expect(validateApprovedTddCommand(maliciousArgv)).toEqual({
        ok: false,
        reason: "node_requires_workspace_confined_test_script",
      });

      const generationRunId = "run-b02-node-order-generation";
      createRun(env, generationRunId);
      const maliciousContract = makeValidationContract({
        "data-schema": {
          checkCommand: "node",
          checkArgv: ["src/app.js", "--test"],
        },
      });
      let generationError: unknown = null;
      try {
        await env.specPlannerService.generateSpecAndAdr({
          ...makeDocInput(generationRunId, workspaceRoot),
          synthesis: makeSynthesis({ validationContract: maliciousContract }),
        });
      } catch (error) {
        generationError = error;
      }

      const verifyRunId = "run-b02-node-order-verify";
      createRun(env, verifyRunId);
      const inserted = env.specSqliteRepo.insertSpecDocument({
        runId: verifyRunId,
        specSha256: "d".repeat(64),
        scopeTier: "S2_V1",
        specMarkdownPath: ".orchestrator/specs/" + verifyRunId + "/02-spec.md",
        validationContract: maliciousContract,
        adrIds: [],
        published: false,
      });
      env.specSqliteRepo.markSpecPublished(inserted.specId, verifyRunId, gitHead(workspaceRoot));
      const hostCallsBefore = env.host.harness.inspection.experimental_hostRpcCalls
        .filter(call => call.method === "runTddFailFirst").length;
      await expect(env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput(verifyRunId, inserted.specId, workspaceRoot),
      )).rejects.toThrow(/invalid_tdd_command:data-schema:node_requires_workspace_confined_test_script/);
      const hostCallsAfter = env.host.harness.inspection.experimental_hostRpcCalls
        .filter(call => call.method === "runTddFailFirst").length;
      expect(hostCallsAfter).toBe(hostCallsBefore);
      expect(generationError).toBeInstanceOf(Error);
      expect((generationError as Error).message)
        .toMatch(/invalid_tdd_command|node_requires_workspace_confined_test_script/);
      expect(env.specSqliteRepo.getLatestSpecDocument(generationRunId)).toBeNull();
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("B04 accepts Windows drive-letter and slash variants after both services restart with empty in-memory maps", async () => {
    const env = createSpecIntegrationEnv();
    try {
      const runId = "run-b04-windows-restart";
      const remoteHostId = "win-remote-restart";
      const windowsBackslashRoot = "C:\\repo\\project";
      const windowsSlashRoot = "C:/repo/project";
      const windowsLowerSlashRoot = "c:/repo/project";
      const baselineCommitSha = "c".repeat(40);
      let controlledTddCalls = 0;
      const controlledHostCaller: SpecHostCaller = {
        async writeSpecArtifacts(input) {
          return {
            ...successfulControlledSpecWrite(input, baselineCommitSha),
            canonicalWorkspaceRoot: windowsBackslashRoot,
          };
        },
        async runTddFailFirst(input) {
          controlledTddCalls += 1;
          return controlledTddReceipt(input, {
            status: "red_confirmed",
            baseCommitSha: baselineCommitSha,
            promiseExitCode: 1,
            summary: "controlled failing promise output",
          });
        },
      };
      const remoteHostClientRepo: HostClientRepo = {
        async probe() {
          return {
            platform: "win32",
            nodeVersion: process.version,
            dataDirReady: true,
          };
        },
        async canonicalizePaths(hostId, input) {
          expect(hostId).toBe(remoteHostId);
          return {
            canonicalWorkspaceRoot: windowsBackslashRoot,
            caseSensitiveVolume: false,
            entries: input.paths.map(rawPath => {
              const repoRelPosixPath = rawPath.replace(/\\/g, "/");
              return {
                rawPath,
                ok: true,
                repoRelPosixPath,
                collisionKey: repoRelPosixPath.toLowerCase(),
                errorCode: null,
                message: null,
              };
            }),
          };
        },
        async verifyArtifactReceipt() {
          throw new Error("verifyArtifactReceipt is outside this test scope");
        },
      };
      const firstDagRunService = createDagRunService({
        sqliteRepo: createDagSqliteRepo(env.host.bb),
        hostClientRepo: remoteHostClientRepo,
        featureExecutionGate: gateRunId => env.specSqliteRepo.evaluateFeatureExecutionGate(gateRunId),
      });
      const firstSpecService = createSpecPlannerService({
        sqliteRepo: env.specSqliteRepo,
        hostCaller: controlledHostCaller,
        coreBridgeService: env.coreBridgeService,
        dagRunService: firstDagRunService,
        nowFn: () => TEST_NOW_MS,
      });
      firstDagRunService.createRun({
        runId,
        projectId: "proj-" + runId,
        title: "Remote Windows restart binding",
        routeKind: "feature",
        projectMode: "brownfield",
      });
      const spec = await firstSpecService.generateSpecAndAdr({
        ...makeDocInput(runId, windowsBackslashRoot),
        hostId: remoteHostId,
      });
      expect(env.specSqliteRepo.getSpecPublicationState(spec.specId)).toEqual({
        published: true,
        baselineCommitSha,
      });

      const restartedDagRunService = createDagRunService({
        sqliteRepo: createDagSqliteRepo(env.host.bb),
        hostClientRepo: remoteHostClientRepo,
        featureExecutionGate: gateRunId => env.specSqliteRepo.evaluateFeatureExecutionGate(gateRunId),
      });
      const restartedSpecService = createSpecPlannerService({
        sqliteRepo: env.specSqliteRepo,
        hostCaller: controlledHostCaller,
        coreBridgeService: env.coreBridgeService,
        dagRunService: restartedDagRunService,
        nowFn: () => TEST_NOW_MS + 1000,
      });

      for (const workspaceVariant of [windowsSlashRoot, windowsBackslashRoot, windowsLowerSlashRoot]) {
        const compiled = await restartedDagRunService.compileWaveDag({
          runId,
          workspaceRoot: workspaceVariant,
          hostId: remoteHostId,
          projectMode: "brownfield",
          nodes: [{
            nodeId: "root",
            title: "Restart binding root",
            dependsOn: [],
            ownsPaths: ["src/app.ts"],
            tracer: true,
            specPromiseIds: ["data-schema"],
          }],
        });
        expect(compiled).toMatchObject({ ok: true, issues: [] });
        const verified = await restartedSpecService.verifyTddFailFirst({
          runId,
          specId: spec.specId,
          workspaceRoot: workspaceVariant,
          hostId: remoteHostId,
          routeKind: "feature",
          dfaPassed: true,
          expectedBaseCommitSha: baselineCommitSha,
          totalTimeoutMs: 30000,
          regressionChecks: [],
        });
        expect(verified.status).toBe("red_confirmed");
      }
      expect(controlledTddCalls).toBe(3);
    } finally {
      await disposeSpecIntegrationEnv(env);
    }
  });

  it("B06 rejects malformed non-hex baseline commit observations on publication and TDD receipts", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const publicationRunId = "run-b06-invalid-baseline-publication";
      createRun(env, publicationRunId);
      await env.dagRunService.compileWaveDag({
        runId: publicationRunId,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
        projectMode: "brownfield",
        nodes: [{
          nodeId: "root",
          title: "Invalid baseline publication root",
          dependsOn: [],
          ownsPaths: ["tests/promise-red.mjs"],
          tracer: true,
        }],
      });
      const invalidBaselineWriteCaller: SpecHostCaller = {
        async writeSpecArtifacts(input) {
          return successfulControlledSpecWrite(input, "not-a-commit");
        },
        async runTddFailFirst() {
          throw new Error("runTddFailFirst is outside this test scope");
        },
      };
      const invalidBaselineWriteService = createSpecPlannerService({
        sqliteRepo: env.specSqliteRepo,
        hostCaller: invalidBaselineWriteCaller,
        coreBridgeService: env.coreBridgeService,
        dagRunService: env.dagRunService,
        nowFn: () => TEST_NOW_MS,
      });
      await expect(invalidBaselineWriteService.generateSpecAndAdr(
        makeDocInput(publicationRunId, workspaceRoot),
      )).rejects.toThrow(/invalid_baseline_commit_sha/);
      const unpublished = env.specSqliteRepo.getLatestSpecDocument(publicationRunId);
      expect(unpublished).not.toBeNull();
      if (unpublished !== null) {
        expect(env.specSqliteRepo.getSpecPublicationState(unpublished.specId).published).toBe(false);
      }
      expect(await env.dagRunService.authorizeNode({ runId: publicationRunId, nodeId: "root" }))
        .toMatchObject({ allowed: false });

      const tddRunId = "run-b06-invalid-baseline-tdd";
      const spec = await createApprovedSpecWithDfa(env, workspaceRoot, tddRunId);
      let tddCalls = 0;
      const invalidTddReceiptCaller: SpecHostCaller = {
        async writeSpecArtifacts() {
          throw new Error("writeSpecArtifacts is outside this test scope");
        },
        async runTddFailFirst(input) {
          tddCalls += 1;
          return {
            ...controlledTddReceipt(input, {
              status: "red_confirmed",
              baseCommitSha: gitHead(workspaceRoot),
              promiseExitCode: 1,
              summary: "controlled receipt with malformed baseline",
            }),
            baseCommitSha: "not-a-commit",
          } as TddFailFirstHostOutput;
        },
      };
      const invalidTddService = createSpecPlannerService({
        sqliteRepo: env.specSqliteRepo,
        hostCaller: invalidTddReceiptCaller,
        coreBridgeService: env.coreBridgeService,
        dagRunService: env.dagRunService,
        nowFn: () => TEST_NOW_MS + 1000,
      });
      await expect(invalidTddService.verifyTddFailFirst(
        makeVerifyTddInput(tddRunId, spec.specId, workspaceRoot),
      )).rejects.toThrow(/40- or 64-character hex git commit SHA|invalid_format/);
      expect(tddCalls).toBe(1);
      expect(env.specSqliteRepo.getSpecDocument(spec.specId)?.tddLockStatus).toBe("pending");
      expect(await env.dagRunService.authorizeNode({ runId: tddRunId, nodeId: "root" }))
        .toMatchObject({ allowed: false });
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("B06 guards unpublished publication and stale versions before compilation or host execution", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-b06-publication-version-guards";
      const v1 = await createApprovedSpecWithDfa(env, workspaceRoot, runId);
      const red = await env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput(runId, v1.specId, workspaceRoot),
      );
      expect(red.status).toBe("red_confirmed");

      const controlledHostCaller: SpecHostCaller = {
        async writeSpecArtifacts(input) {
          const output = successfulControlledSpecWrite(input, gitHead(workspaceRoot));
          if (input.version === 2) {
            throw new Error("forced_postwrite_publication_loss");
          }
          return output;
        },
        async runTddFailFirst(input) {
          return controlledTddReceipt(input, {
            status: "red_confirmed",
            baseCommitSha: gitHead(workspaceRoot),
            promiseExitCode: 1,
            summary: "guarded controlled red receipt",
          });
        },
      };
      let compileWaveCalls = 0;
      const countingDagRunService: DagRunService = {
        ...env.dagRunService,
        compileWaveDag: async (input, opts) => {
          compileWaveCalls += 1;
          return await env.dagRunService.compileWaveDag(input, opts);
        },
      };
      const controlledService = createSpecPlannerService({
        sqliteRepo: env.specSqliteRepo,
        hostCaller: controlledHostCaller,
        coreBridgeService: env.coreBridgeService,
        dagRunService: countingDagRunService,
        nowFn: () => TEST_NOW_MS + 1000,
      });
      await expect(controlledService.generateSpecAndAdr({
        ...makeDocInput(runId, workspaceRoot),
        title: "Unpublished guard v2",
      })).rejects.toThrow(/forced_postwrite_publication_loss/);
      const v2 = env.specSqliteRepo.getLatestSpecDocument(runId);
      expect(v2?.version).toBe(2);
      if (v2 === null) {
        throw new Error("unpublished v2 row missing");
      }
      expect(env.specSqliteRepo.getSpecPublicationState(v2.specId).published).toBe(false);

      const compileCallsBeforeFork = compileWaveCalls;
      await expect(controlledService.forkDagWithSmartOp(makeAddForkInput(runId, {
        compileWave: true,
        workspaceRoot,
        hostId: ENROLLED_HOST_ID,
      }))).rejects.toThrow(/spec_publication_incomplete/);
      expect(compileWaveCalls).toBe(compileCallsBeforeFork);

      env.specSqliteRepo.markSpecPublished(v2.specId, runId, gitHead(workspaceRoot));
      expect(env.specSqliteRepo.getSpecPublicationState(v2.specId).published).toBe(true);
      let controlledTddCalls = 0;
      const originalControlledRunTdd = controlledHostCaller.runTddFailFirst;
      controlledHostCaller.runTddFailFirst = async input => {
        controlledTddCalls += 1;
        return await originalControlledRunTdd(input, { hostId: ENROLLED_HOST_ID });
      };
      await expect(controlledService.verifyTddFailFirst(
        makeVerifyTddInput(runId, v1.specId, workspaceRoot),
      )).rejects.toThrow(/stale_spec_version/);
      expect(controlledTddCalls).toBe(0);
      expect(env.specSqliteRepo.getSpecDocument(v1.specId)?.tddLockStatus).toBe("red_confirmed");
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("REC1 exposes s51 and fork 51 outside page one through latest summaries, totals, and page two", async () => {
    const env = createSpecIntegrationEnv();
    try {
      const runId = "run-rec1-stale-ui-history";
      createRun(env, runId);
      insertPagedCouncilAndForkFixtures(env, runId);

      const pageOne = env.specPlannerService.getRunArtifacts(runId, { limit: 50, offset: 0 });
      expect(pageOne.sessions).toHaveLength(50);
      expect(pageOne.sessions.map(session => session.sessionId)).not.toContain("s51");
      expect(pageOne.latestCouncilSessions?.map(session => session.sessionId)).toContain("s51");
      expect(pageOne.latestFork?.forkedAtSeq).toBe(51);
      expect(pageOne.latestFork?.forkId).toBe("fork-51");
      expect(pageOne.totals).toEqual({
        sessions: 51,
        specs: 0,
        forks: 51,
      });

      const pageTwo = env.specPlannerService.getRunArtifacts(runId, { limit: 50, offset: 50 });
      expect(pageTwo.sessions.map(session => session.sessionId)).toEqual(["s51"]);
      expect(pageTwo.forks.map(fork => fork.forkedAtSeq)).toEqual([51]);
      expect(pageTwo.forks.map(fork => fork.forkId)).toEqual(["fork-51"]);
      expect(pageTwo.latestCouncilSessions?.map(session => session.sessionId)).toContain("s51");
      expect(pageTwo.latestFork?.forkedAtSeq).toBe(51);
      expect(pageTwo.totals).toEqual({
        sessions: 51,
        specs: 0,
        forks: 51,
      });
    } finally {
      await disposeSpecIntegrationEnv(env);
    }
  });
});

describe("Round-8 exact blocker reproductions", () => {
  it("R8-01 classifies message-less Error and TypeError subprocesses as runner errors", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const scenarios = [
        {
          name: "error",
          file: "tests/messageless-error.mjs",
          source: "throw new Error();\n",
        },
        {
          name: "type-error",
          file: "tests/messageless-typeerror.mjs",
          source: "throw new TypeError();\n",
        },
      ] as const;
      for (const scenario of scenarios) {
        writeWorkspaceFile(workspaceRoot, scenario.file, scenario.source);
        commitWorkspacePath(workspaceRoot, scenario.file, "add message-less " + scenario.name + " fixture");
      }

      for (const scenario of scenarios) {
        const runId = "run-r8-01-messageless-" + scenario.name;
        const spec = await createApprovedSpecWithDfa(env, workspaceRoot, runId, {
          validationContract: makeUniformValidationContract([scenario.file]),
        });
        const result = await env.specPlannerService.verifyTddFailFirst(
          makeVerifyTddInput(runId, spec.specId, workspaceRoot),
        );
        expect(result.status).toBe("error");
        expect(result.status).not.toBe("red_confirmed");
        expect(result.receipt.status).toBe("runner_error");
        expect(result.receipt.status).not.toBe("red_confirmed");
        expect(result.receipt.promiseChecks).toHaveLength(SPEC_PROMISE_IDS.length);
        for (const check of result.receipt.promiseChecks) {
          expect(check).toMatchObject({
            launched: true,
            exitCode: 1,
            runnerFailureReason: "runner_runtime_error",
          });
        }
        expect(result.receipt.failureReasons ?? []).toContain("runner_runtime_error");
        expect(await env.dagRunService.authorizeNode({ runId, nodeId: "root" })).toMatchObject({
          allowed: false,
          reasonCode: "runner_runtime_error",
        });
      }
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("R8-02a and R8-02b reject persisted argv stripping and missing attempt regression metadata", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-r8-02-persisted-evidence-tampering";
      const spec = await createApprovedSpecWithDfa(env, workspaceRoot, runId);
      const regressionCheck = {
        label: "regression-green",
        argv: ["node", "tests/regression-ok.mjs"],
        timeoutMs: 15000,
      };
      const result = await env.specPlannerService.verifyTddFailFirst(makeVerifyTddInput(
        runId,
        spec.specId,
        workspaceRoot,
        { regressionChecks: [regressionCheck] },
      ));
      expect(result.status).toBe("red_confirmed");
      expect(result.receipt.attemptSeq).toBe(1);
      expect(await env.dagRunService.authorizeNode({ runId, nodeId: "root" })).toMatchObject({
        allowed: true,
      });

      const database = env.host.bb.storage.database();
      const resetRootNode = (): void => {
        database.prepare("UPDATE dag_nodes SET status = 'prepared' WHERE run_id = ? AND node_id = ?")
          .run(runId, "root");
      };
      const persistReceipt = (receipt: TddFailFirstHostOutput): void => {
        const updated = database.prepare(
          "UPDATE spec_documents SET tdd_receipt_json = ? WHERE spec_id = ?",
        ).run(JSON.stringify(receipt), spec.specId);
        expect(updated.changes).toBe(1);
      };
      const expectEvidenceInvalidDenial = async (): Promise<void> => {
        expect(await env.dagRunService.authorizeNode({ runId, nodeId: "root" })).toMatchObject({
          allowed: false,
          reasonCode: "tdd_receipt_evidence_invalid",
        });
      };

      resetRootNode();
      const promiseArgvStrippedReceipt: TddFailFirstHostOutput = {
        ...result.receipt,
        promiseChecks: result.receipt.promiseChecks.map(check => {
          const copy = { ...check };
          delete copy.argv;
          return copy;
        }),
      };
      persistReceipt(promiseArgvStrippedReceipt);
      await expectEvidenceInvalidDenial();

      const regressionArgvStrippedReceipt: TddFailFirstHostOutput = {
        ...result.receipt,
        regressionChecks: result.receipt.regressionChecks.map(check => {
          const copy = { ...check };
          delete copy.argv;
          return copy;
        }),
      };
      persistReceipt(regressionArgvStrippedReceipt);
      await expectEvidenceInvalidDenial();

      persistReceipt(result.receipt);
      resetRootNode();
      expect(await env.dagRunService.authorizeNode({ runId, nodeId: "root" })).toMatchObject({
        allowed: true,
      });

      resetRootNode();
      const attemptPromptHash = "tdd-attempt:" + spec.specId;
      const attemptRow = database.prepare(
        "SELECT response_json AS responseJson FROM llm_prefix_cache WHERE prompt_hash = ? AND model_id = '__tdd_attempt__'",
      ).get(attemptPromptHash) as { responseJson: string } | undefined;
      if (attemptRow === undefined) {
        throw new Error("registered TDD attempt metadata missing");
      }
      const attemptPayload = JSON.parse(attemptRow.responseJson) as Record<string, unknown>;
      expect(attemptPayload).toHaveProperty("expectedRegressionChecks");
      delete attemptPayload["expectedRegressionChecks"];
      const metadataUpdate = database.prepare(
        "UPDATE llm_prefix_cache SET response_json = ? WHERE prompt_hash = ? AND model_id = '__tdd_attempt__'",
      ).run(JSON.stringify(attemptPayload), attemptPromptHash);
      expect(metadataUpdate.changes).toBe(1);
      await expectEvidenceInvalidDenial();
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("R8-02c rejects a restored red receipt from a stale TDD attempt", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-r8-02-stale-attempt-restored-receipt";
      const spec = await createApprovedSpecWithDfa(env, workspaceRoot, runId);
      let hostInvocationCount = 0;
      const controlledHostCaller: SpecHostCaller = {
        async writeSpecArtifacts() {
          throw new Error("writeSpecArtifacts is outside this controlled stale-attempt test");
        },
        async runTddFailFirst(input) {
          hostInvocationCount += 1;
          const firstAttempt = hostInvocationCount === 1;
          return controlledTddReceipt(input, {
            status: firstAttempt ? "red_confirmed" : "green_violation",
            baseCommitSha: gitHead(workspaceRoot),
            promiseExitCode: firstAttempt ? 1 : 0,
            summary: firstAttempt ? "controlled first red attempt" : "controlled second green attempt",
          });
        },
      };
      const controlledService = createSpecPlannerService({
        sqliteRepo: env.specSqliteRepo,
        hostCaller: controlledHostCaller,
        coreBridgeService: env.coreBridgeService,
        dagRunService: env.dagRunService,
        nowFn: () => TEST_NOW_MS,
      });
      const input = makeVerifyTddInput(runId, spec.specId, workspaceRoot);

      const firstAttempt = await controlledService.verifyTddFailFirst(input);
      expect(firstAttempt.status).toBe("red_confirmed");
      expect(firstAttempt.receipt.attemptSeq).toBe(1);
      const secondAttempt = await controlledService.verifyTddFailFirst(input);
      expect(secondAttempt.status).toBe("green_violation");
      expect(secondAttempt.receipt.attemptSeq).toBe(2);
      expect(env.specSqliteRepo.getSpecDocument(spec.specId)?.tddLockStatus).toBe("green_violation");

      const restored = env.host.bb.storage.database()
        .prepare("UPDATE spec_documents SET tdd_lock_status = ?, tdd_receipt_json = ? WHERE spec_id = ?")
        .run("red_confirmed", JSON.stringify(firstAttempt.receipt), spec.specId);
      expect(restored.changes).toBe(1);
      expect(await env.dagRunService.authorizeNode({ runId, nodeId: "root" })).toMatchObject({
        allowed: false,
        reasonCode: "stale_tdd_attempt",
      });
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("R8-03 rejects session/token secrets before persistence or attempt registration and scrubs rejected argv", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const councilRunId = "run-r8-03-council-session-secret";
      createRun(env, councilRunId);
      expect(() => env.specPlannerService.runProductCouncil(makeCouncilInput(councilRunId, {
        promptContext: "Operator context must never include --session-id DUMMY.",
      }))).toThrow(/council_inline_secret_forbidden/);
      expect(countTableRows(env, "council_sessions")).toBe(0);
      expect(countTableRows(env, "council_entries")).toBe(0);
      expect(countTableRows(env, "llm_prefix_cache")).toBe(0);

      const sessionIdEqualsArgv = ["node", "tests/promise-red.mjs", "--session_id=DUMMY"];
      expect(validateApprovedTddCommand(sessionIdEqualsArgv)).toEqual({
        ok: false,
        reason: "inline_secret_in_command",
      });
      const generationRunId = "run-r8-03-generation-session-secret";
      createRun(env, generationRunId);
      const maliciousContract = makeValidationContract({
        "data-schema": { checkArgv: ["tests/promise-red.mjs", "--session_id=DUMMY"] },
      });
      const hostWritesBefore = env.host.harness.inspection.experimental_hostRpcCalls
        .filter(call => call.method === "writeSpecArtifacts").length;
      await expect(env.specPlannerService.generateSpecAndAdr({
        ...makeDocInput(generationRunId, workspaceRoot),
        synthesis: makeSynthesis({ validationContract: maliciousContract }),
      })).rejects.toThrow(/inline_secret_in_validation_contract|inline_secret_in_g2_input/);
      expect(env.specSqliteRepo.getLatestSpecDocument(generationRunId)).toBeNull();
      expect(env.host.harness.inspection.experimental_hostRpcCalls
        .filter(call => call.method === "writeSpecArtifacts")).toHaveLength(hostWritesBefore);

      const verifyRunId = "run-r8-03-regression-label-secret";
      const spec = await createApprovedSpecWithDfa(env, workspaceRoot, verifyRunId);
      const database = env.host.bb.storage.database();
      const countTddAttemptRows = (): number => {
        const row = database.prepare(
          "SELECT COUNT(*) AS count FROM llm_prefix_cache WHERE model_id = '__tdd_attempt__'",
        ).get() as { count: number };
        return row.count;
      };
      expect(countTddAttemptRows()).toBe(0);
      expect(env.host.harness.inspection.experimental_hostRpcCalls
        .filter(call => call.method === "runTddFailFirst")).toHaveLength(0);
      await expect(env.specPlannerService.verifyTddFailFirst(makeVerifyTddInput(
        verifyRunId,
        spec.specId,
        workspaceRoot,
        {
          regressionChecks: [{
            label: "token=DUMMY",
            argv: ["node", "tests/regression-ok.mjs"],
            timeoutMs: 15000,
          }],
        },
      ))).rejects.toThrow(/tdd_inline_secret_forbidden/);
      expect(countTddAttemptRows()).toBe(0);
      expect(env.host.harness.inspection.experimental_hostRpcCalls
        .filter(call => call.method === "runTddFailFirst")).toHaveLength(0);

      for (const flag of ["--token", "--session-id"] as const) {
        const direct = await callSpecHostDirect(env, {
          workspaceRoot,
          promiseChecks: [{
            promiseId: "data-schema",
            label: "rejected-secret-" + flag,
            argv: ["node", "tests/promise-red.mjs", flag, "DUMMY"],
            timeoutMs: 5000,
          }],
          regressionChecks: [],
          expectedBaseCommitSha: gitHead(workspaceRoot),
          requireCleanGit: true,
          totalTimeoutMs: 10000,
        });
        expect(direct.status).toBe("runner_error");
        expect(direct.promiseChecks[0]).toMatchObject({
          launched: false,
          argv: ["node", "tests/promise-red.mjs", flag, "[REDACTED]"],
          runnerFailureReason: "unapproved_command: inline_secret_in_command",
        });
        expect(direct.promiseChecks[0]?.argv?.join(" ") ?? "").not.toContain("DUMMY");
      }
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("R8-04 rejects uppercase Node test reporter names at G2, verification, and host launch", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const forms = [
        {
          name: "uppercase-inline",
          checkArgv: ["--test", "--test-reporter=TAP", "tests/promise-red.mjs"],
        },
        {
          name: "capitalized-separate",
          checkArgv: ["--test", "--test-reporter", "Tap", "tests/promise-red.mjs"],
        },
      ] as const;

      for (const form of forms) {
        const hostArgv = ["node", ...form.checkArgv];
        expect(validateApprovedTddCommand(hostArgv)).toEqual({
          ok: false,
          reason: "node_test_reporter_not_allowed",
        });
        const maliciousContract = makeValidationContract({
          "data-schema": { checkArgv: [...form.checkArgv] },
        });

        const generationRunId = "run-r8-04-generation-" + form.name;
        createRun(env, generationRunId);
        const hostWritesBefore = env.host.harness.inspection.experimental_hostRpcCalls
          .filter(call => call.method === "writeSpecArtifacts").length;
        await expect(env.specPlannerService.generateSpecAndAdr({
          ...makeDocInput(generationRunId, workspaceRoot),
          synthesis: makeSynthesis({ validationContract: maliciousContract }),
        })).rejects.toThrow(/invalid_tdd_command:data-schema:node_test_reporter_not_allowed/);
        expect(env.specSqliteRepo.getLatestSpecDocument(generationRunId)).toBeNull();
        expect(env.host.harness.inspection.experimental_hostRpcCalls
          .filter(call => call.method === "writeSpecArtifacts")).toHaveLength(hostWritesBefore);

        const verifyRunId = "run-r8-04-verify-" + form.name;
        createRun(env, verifyRunId);
        const inserted = env.specSqliteRepo.insertSpecDocument({
          runId: verifyRunId,
          specSha256: (form.name === "uppercase-inline" ? "a" : "b").repeat(64),
          scopeTier: "S2_V1",
          specMarkdownPath: ".orchestrator/specs/" + verifyRunId + "/02-spec.md",
          validationContract: maliciousContract,
          adrIds: [],
          published: false,
        });
        env.specSqliteRepo.markSpecPublished(inserted.specId, verifyRunId, gitHead(workspaceRoot));
        const hostTddCallsBefore = env.host.harness.inspection.experimental_hostRpcCalls
          .filter(call => call.method === "runTddFailFirst").length;
        await expect(env.specPlannerService.verifyTddFailFirst(
          makeVerifyTddInput(verifyRunId, inserted.specId, workspaceRoot),
        )).rejects.toThrow(/invalid_tdd_command:data-schema:node_test_reporter_not_allowed/);
        expect(env.host.harness.inspection.experimental_hostRpcCalls
          .filter(call => call.method === "runTddFailFirst")).toHaveLength(hostTddCallsBefore);

        const direct = await callSpecHostDirect(env, {
          workspaceRoot,
          promiseChecks: [{
            promiseId: "data-schema",
            label: "reporter-case-" + form.name,
            argv: hostArgv,
            timeoutMs: 5000,
          }],
          regressionChecks: [],
          expectedBaseCommitSha: gitHead(workspaceRoot),
          requireCleanGit: true,
          totalTimeoutMs: 10000,
        });
        expect(direct.status).toBe("runner_error");
        expect(direct.status).not.toBe("red_confirmed");
        expect(direct.promiseChecks[0]).toMatchObject({
          launched: false,
          runnerFailureReason: "unapproved_command: node_test_reporter_not_allowed",
        });
      }
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("R8-05 forces the host clean-git requirement even when verification input disables it", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-r8-05-dirty-workspace-clean-git-forced";
      writeWorkspaceFile(
        workspaceRoot,
        "tests/dirty-probe-red.mjs",
        [
          "import { mkdirSync, writeFileSync } from \"node:fs\";",
          "mkdirSync(\".orchestrator\", { recursive: true });",
          "writeFileSync(\".orchestrator/r8-05-launched\", \"launched\");",
          "process.exit(1);",
          "",
        ].join("\n"),
      );
      commitWorkspacePath(workspaceRoot, "tests/dirty-probe-red.mjs", "add dirty-workspace launch probe");
      const spec = await createApprovedSpecWithDfa(env, workspaceRoot, runId, {
        validationContract: makeUniformValidationContract(["tests/dirty-probe-red.mjs"]),
      });
      writeWorkspaceFile(workspaceRoot, "tests/promise-red.mjs", "process.exit(1);\n// dirty tracked source\n");

      const result = await env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput(runId, spec.specId, workspaceRoot, { requireCleanGit: false }),
      );
      expect(result.status).toBe("error");
      expect(result.receipt.status).toBe("runner_error");
      expect(result.receipt.promiseChecks).toEqual([]);
      expect(result.receipt.regressionChecks).toEqual([]);
      const launchedCount = [
        ...result.receipt.promiseChecks,
        ...result.receipt.regressionChecks,
      ].filter(check => check.launched).length;
      expect(launchedCount).toBe(0);
      expect(existsSync(workspacePath(workspaceRoot, ".orchestrator/r8-05-launched"))).toBe(false);
      expect(result.receipt.workingTreeClean).toBe(false);
      expect(result.receipt.failureReasons ?? []).toContain("working_tree_dirty");

      const tddHostCalls = env.host.harness.inspection.experimental_hostRpcCalls
        .filter(call => call.method === "runTddFailFirst");
      const lastTddHostCall = tddHostCalls[tddHostCalls.length - 1];
      if (lastTddHostCall === undefined) {
        throw new Error("verifyTddFailFirst did not reach the host");
      }
      expect((lastTddHostCall.input as TddFailFirstHostInput).requireCleanGit).toBe(true);
      expect(await env.dagRunService.authorizeNode({ runId, nodeId: "root" })).toMatchObject({
        allowed: false,
      });
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("R8-06 preserves a benign Basic setup test-name pattern and authorizes exact red evidence", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      writeWorkspaceFile(
        workspaceRoot,
        "tests/tap-basic-setup.test.mjs",
        [
          "import assert from \"node:assert/strict\";",
          "import test from \"node:test\";",
          "",
          "test(\"Basic setup rejects the missing implementation\", () => {",
          "  assert.equal(1, 2);",
          "});",
          "",
          "test(\"Advanced behavior is outside the fail-first slice\", () => {",
          "  assert.equal(1, 1);",
          "});",
          "",
        ].join("\n"),
      );
      commitWorkspacePath(workspaceRoot, "tests/tap-basic-setup.test.mjs", "add Basic setup node test fixture");
      const basicSetupArgv = [
        "node",
        "--test",
        "--test-name-pattern=Basic setup",
        "tests/tap-basic-setup.test.mjs",
      ];
      const runId = "run-r8-06-basic-setup-pattern";
      const spec = await createApprovedSpecWithDfa(env, workspaceRoot, runId, {
        validationContract: makeValidationContract({
          "data-schema": { checkArgv: basicSetupArgv.slice(1) },
        }),
      });

      const result = await env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput(runId, spec.specId, workspaceRoot),
      );
      expect(result.status).toBe("red_confirmed");
      expect(result.receipt.status).toBe("red_confirmed");
      const basicSetupCheck = result.receipt.promiseChecks.find(check => check.promiseId === "data-schema");
      expect(basicSetupCheck?.argv).toEqual(basicSetupArgv);
      expect(basicSetupCheck?.command).toContain("--test-name-pattern=Basic setup");
      expect(basicSetupCheck?.command).not.toContain("Basic [REDACTED]");
      expect(basicSetupCheck?.argv?.join(" ") ?? "").not.toContain("Basic [REDACTED]");
      expect(basicSetupCheck?.exitCode).toBe(1);
      expect(basicSetupCheck?.runnerFailureReason).toBeUndefined();
      expect(await env.dagRunService.authorizeNode({ runId, nodeId: "root" })).toMatchObject({
        allowed: true,
        reasonCode: "allowed",
      });
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });
});

describe("Round-7 exact blocker reproductions", () => {
  it("B01 verifies persisted per-attempt regression evidence and rejects dropped or duplicated checks", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-r7-b01-regression-evidence";
      const spec = await createApprovedSpecWithDfa(env, workspaceRoot, runId);
      const regressionCheck = {
        label: "regression-green",
        argv: ["node", "tests/regression-ok.mjs"],
        timeoutMs: 15000,
      };
      const result = await env.specPlannerService.verifyTddFailFirst(makeVerifyTddInput(
        runId,
        spec.specId,
        workspaceRoot,
        { regressionChecks: [regressionCheck] },
      ));
      expect(result.status).toBe("red_confirmed");
      expect(result.receipt.regressionChecks).toHaveLength(1);
      expect(await env.dagRunService.authorizeNode({ runId, nodeId: "root" })).toMatchObject({
        allowed: true,
      });

      const database = env.host.bb.storage.database();
      database.prepare("UPDATE dag_nodes SET status = 'prepared' WHERE run_id = ? AND node_id = ?")
        .run(runId, "root");
      const updateReceipt = database.prepare(
        "UPDATE spec_documents SET tdd_receipt_json = ? WHERE spec_id = ?",
      );
      const droppedReceipt: TddFailFirstHostOutput = {
        ...result.receipt,
        regressionChecks: [],
      };
      expect(updateReceipt.run(JSON.stringify(droppedReceipt), spec.specId).changes).toBe(1);
      expect(await env.dagRunService.authorizeNode({ runId, nodeId: "root" })).toMatchObject({
        allowed: false,
        reasonCode: "tdd_receipt_evidence_invalid",
      });

      const regressionEvidence = result.receipt.regressionChecks[0];
      if (regressionEvidence === undefined) {
        throw new Error("legitimate regression evidence missing from receipt fixture");
      }
      const duplicatedReceipt: TddFailFirstHostOutput = {
        ...result.receipt,
        regressionChecks: [regressionEvidence, regressionEvidence],
      };
      expect(updateReceipt.run(JSON.stringify(duplicatedReceipt), spec.specId).changes).toBe(1);
      expect(await env.dagRunService.authorizeNode({ runId, nodeId: "root" })).toMatchObject({
        allowed: false,
        reasonCode: "tdd_receipt_evidence_invalid",
      });
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("B01 preserves exact argv boundaries so a spaced argument is not equivalent to split arguments", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      writeWorkspaceFile(workspaceRoot, "tests/a b.mjs", "process.exit(1);\n");
      commitWorkspacePath(workspaceRoot, "tests/a b.mjs", "add spaced-path red fixture");
      const runId = "run-r7-b01-argv-boundary";
      const spec = await createApprovedSpecWithDfa(env, workspaceRoot, runId, {
        validationContract: makeValidationContract({
          "data-schema": { checkArgv: ["tests/a b.mjs"] },
        }),
      });
      const result = await env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput(runId, spec.specId, workspaceRoot),
      );
      expect(result.status).toBe("red_confirmed");
      const spacedEvidence = result.receipt.promiseChecks.find(check => check.promiseId === "data-schema");
      expect(spacedEvidence?.argv).toEqual(["node", "tests/a b.mjs"]);
      expect(spacedEvidence?.command).toBe("node tests/a b.mjs");
      expect(await env.dagRunService.authorizeNode({ runId, nodeId: "root" })).toMatchObject({
        allowed: true,
      });
      env.host.bb.storage.database()
        .prepare("UPDATE dag_nodes SET status = 'prepared' WHERE run_id = ? AND node_id = ?")
        .run(runId, "root");

      const splitArgvReceipt: TddFailFirstHostOutput = {
        ...result.receipt,
        promiseChecks: result.receipt.promiseChecks.map(check => check.promiseId === "data-schema"
          ? { ...check, argv: ["node", "tests/a", "b.mjs"] }
          : check),
      };
      const updated = env.host.bb.storage.database()
        .prepare("UPDATE spec_documents SET tdd_receipt_json = ? WHERE spec_id = ?")
        .run(JSON.stringify(splitArgvReceipt), spec.specId);
      expect(updated.changes).toBe(1);
      expect(await env.dagRunService.authorizeNode({ runId, nodeId: "root" })).toMatchObject({
        allowed: false,
        reasonCode: "tdd_receipt_evidence_invalid",
      });
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("B02 classifies a bare bootstrap Error as runner_error and ERR_TEST_FAILURE assertion output as red", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      writeWorkspaceFile(
        workspaceRoot,
        "tests/bootstrap-bare-error.mjs",
        "throw new Error(\"bootstrap boom\");\n",
      );
      commitWorkspacePath(workspaceRoot, "tests/bootstrap-bare-error.mjs", "add bare bootstrap error fixture");
      writeWorkspaceFile(
        workspaceRoot,
        "tests/assertion-failure.test.mjs",
        [
          "import assert from \"node:assert\";",
          "import { describe, it } from \"node:test\";",
          "describe(\"round-seven assertion\", () => {",
          "  it(\"fails visibly\", () => {",
          "    assert.strictEqual(1, 2);",
          "  });",
          "});",
          "",
        ].join("\n"),
      );
      commitWorkspacePath(workspaceRoot, "tests/assertion-failure.test.mjs", "add node test assertion fixture");

      const assertionProbe = spawnSync(process.execPath, [
        "--test",
        "--test-reporter=tap",
        "tests/assertion-failure.test.mjs",
      ], {
        cwd: workspaceRoot,
        encoding: "utf8",
      });
      expect(assertionProbe.status).toBe(1);
      const assertionProbeOutput = assertionProbe.stdout + assertionProbe.stderr;
      expect(assertionProbeOutput).toContain("ERR_ASSERTION");
      expect(assertionProbeOutput).toContain("ERR_TEST_FAILURE");

      const bootstrapRunId = "run-r7-b02-bootstrap-error";
      const bootstrapSpec = await createApprovedSpecWithDfa(env, workspaceRoot, bootstrapRunId, {
        validationContract: makeValidationContract({
          "data-schema": { checkArgv: ["tests/bootstrap-bare-error.mjs"] },
        }),
      });
      const bootstrapResult = await env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput(bootstrapRunId, bootstrapSpec.specId, workspaceRoot),
      );
      expect(bootstrapResult.status).toBe("error");
      expect(bootstrapResult.status).not.toBe("red_confirmed");
      expect(bootstrapResult.receipt.status).toBe("runner_error");
      expect(bootstrapResult.receipt.status).not.toBe("red_confirmed");
      const bootstrapCheck = bootstrapResult.receipt.promiseChecks.find(check => check.promiseId === "data-schema");
      expect(bootstrapCheck?.runnerFailureReason).toBe("runner_runtime_error");
      expect(bootstrapCheck?.outputSnippet).toContain("Error: bootstrap boom");
      expect(await env.dagRunService.authorizeNode({ runId: bootstrapRunId, nodeId: "root" })).toMatchObject({
        allowed: false,
        reasonCode: "runner_runtime_error",
      });

      const assertionRunId = "run-r7-b02-node-test-failure";
      const assertionSpec = await createApprovedSpecWithDfa(env, workspaceRoot, assertionRunId, {
        validationContract: makeValidationContract({
          "data-schema": {
            checkArgv: ["--test", "--test-reporter=tap", "tests/assertion-failure.test.mjs"],
          },
        }),
      });
      const assertionResult = await env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput(assertionRunId, assertionSpec.specId, workspaceRoot),
      );
      expect(assertionResult.status).toBe("red_confirmed");
      expect(assertionResult.receipt.status).toBe("red_confirmed");
      const assertionCheck = assertionResult.receipt.promiseChecks.find(check => check.promiseId === "data-schema");
      expect(assertionCheck?.runnerFailureReason).toBeUndefined();
      expect(assertionCheck?.runnerFailureReason).not.toBe("runner_runtime_error");
      expect(assertionCheck?.exitCode).toBe(1);
      expect(assertionCheck?.outputSnippet).toContain("ERR_ASSERTION");
      expect(await env.dagRunService.authorizeNode({ runId: assertionRunId, nodeId: "root" })).toMatchObject({
        allowed: true,
      });
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("B03 and B05 reject structured key and URL query secrets before persistence but allow Basic setup", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const secretPayloads = [
        "{\"jwt\":\"DUMMY\"}",
        "{\"db_password\":\"DUMMY\"}",
        "{\"x-api-key\":\"DUMMY\"}",
        "{\"session_id\":\"DUMMY\"}",
        "https://example.invalid/path?token=DUMMY",
      ] as const;
      const specCount = (): number => {
        const row = env.host.bb.storage.database()
          .prepare("SELECT COUNT(*) AS count FROM spec_documents")
          .get() as { count: number };
        return row.count;
      };
      const hostWriteCount = (): number => env.host.harness.inspection.experimental_hostRpcCalls
        .filter(call => call.method === "writeSpecArtifacts").length;

      for (const [index, payload] of secretPayloads.entries()) {
        const councilRunId = "run-r7-b03-council-" + String(index);
        createRun(env, councilRunId);
        const proposals = makeCouncilProposals(5);
        const firstProposal = proposals[0];
        if (firstProposal === undefined) {
          throw new Error("council proposal fixture is empty");
        }
        proposals[0] = {
          ...firstProposal,
          summary: firstProposal.summary + " evidence " + payload,
        };
        expect(() => env.specPlannerService.runProductCouncil(makeCouncilInput(councilRunId, {
          proposals,
        }))).toThrow(/council_inline_secret_forbidden/);

        const specRunId = "run-r7-b03-spec-" + String(index);
        createRun(env, specRunId);
        const synthesis = makeSynthesis();
        synthesis.s3FullDod.summary += " receipt payload " + payload;
        await expect(env.specPlannerService.generateSpecAndAdr({
          ...makeDocInput(specRunId, workspaceRoot),
          title: "Round seven secret rejection " + String(index),
          synthesis,
        })).rejects.toThrow(/inline_secret/);

        expect(countTableRows(env, "council_sessions")).toBe(0);
        expect(countTableRows(env, "council_entries")).toBe(0);
        expect(countTableRows(env, "llm_prefix_cache")).toBe(0);
        expect(specCount()).toBe(0);
        expect(hostWriteCount()).toBe(0);
      }

      const councilRunId = "run-r7-b05-basic-council";
      createRun(env, councilRunId);
      const basicProposals = makeCouncilProposals(5);
      const firstBasicProposal = basicProposals[0];
      if (firstBasicProposal === undefined) {
        throw new Error("basic council proposal fixture is empty");
      }
      basicProposals[0] = {
        ...firstBasicProposal,
        summary: "Basic setup",
      };
      const council = env.specPlannerService.runProductCouncil(makeCouncilInput(councilRunId, {
        proposals: basicProposals,
      }));
      expect(council.sessionId).not.toBe("");
      expect(countTableRows(env, "council_sessions")).toBe(1);
      expect(countTableRows(env, "council_entries")).toBeGreaterThan(0);

      const specRunId = "run-r7-b05-basic-spec";
      createRun(env, specRunId);
      const spec = await env.specPlannerService.generateSpecAndAdr({
        ...makeDocInput(specRunId, workspaceRoot),
        title: "Basic setup",
      });
      expect(spec.runId).toBe(specRunId);
      expect(specCount()).toBe(1);
      expect(hostWriteCount()).toBe(1);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("B04 rejects custom Node test reporters at G2, verification, and host launch while allowing tap", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      writeWorkspaceFile(
        workspaceRoot,
        "tests/reporter-allowed.test.mjs",
        [
          "import assert from \"node:assert\";",
          "import { test } from \"node:test\";",
          "test(\"tap reporter remains test evidence\", () => {",
          "  assert.strictEqual(1, 2);",
          "});",
          "",
        ].join("\n"),
      );
      commitWorkspacePath(workspaceRoot, "tests/reporter-allowed.test.mjs", "add reporter validation fixture");

      const reporterForms = [
        {
          name: "absolute-inline",
          checkArgv: ["--test", "--test-reporter=/tmp/evil.mjs", "tests/promise-red.mjs"],
        },
        {
          name: "relative-separate",
          checkArgv: ["--test", "--test-reporter", "./custom.mjs", "tests/promise-red.mjs"],
        },
      ] as const;

      for (const form of reporterForms) {
        const maliciousArgv = ["node", ...form.checkArgv];
        expect(validateApprovedTddCommand(maliciousArgv)).toEqual({
          ok: false,
          reason: "node_test_reporter_not_allowed",
        });

        const maliciousContract = makeValidationContract({
          "data-schema": { checkArgv: [...form.checkArgv] },
        });
        const generationRunId = "run-r7-b04-generation-" + form.name;
        createRun(env, generationRunId);
        const hostWritesBefore = env.host.harness.inspection.experimental_hostRpcCalls
          .filter(call => call.method === "writeSpecArtifacts").length;
        await expect(env.specPlannerService.generateSpecAndAdr({
          ...makeDocInput(generationRunId, workspaceRoot),
          synthesis: makeSynthesis({ validationContract: maliciousContract }),
        })).rejects.toThrow(/invalid_tdd_command:data-schema:node_test_reporter_not_allowed/);
        expect(env.specSqliteRepo.getLatestSpecDocument(generationRunId)).toBeNull();
        const hostWritesAfter = env.host.harness.inspection.experimental_hostRpcCalls
          .filter(call => call.method === "writeSpecArtifacts").length;
        expect(hostWritesAfter).toBe(hostWritesBefore);

        const verifyRunId = "run-r7-b04-verify-" + form.name;
        createRun(env, verifyRunId);
        const inserted = env.specSqliteRepo.insertSpecDocument({
          runId: verifyRunId,
          specSha256: (form.name === "absolute-inline" ? "a" : "b").repeat(64),
          scopeTier: "S2_V1",
          specMarkdownPath: ".orchestrator/specs/" + verifyRunId + "/02-spec.md",
          validationContract: maliciousContract,
          adrIds: [],
          published: false,
        });
        env.specSqliteRepo.markSpecPublished(inserted.specId, verifyRunId, gitHead(workspaceRoot));
        const hostTddCallsBefore = env.host.harness.inspection.experimental_hostRpcCalls
          .filter(call => call.method === "runTddFailFirst").length;
        await expect(env.specPlannerService.verifyTddFailFirst(
          makeVerifyTddInput(verifyRunId, inserted.specId, workspaceRoot),
        )).rejects.toThrow(/invalid_tdd_command:data-schema:node_test_reporter_not_allowed/);
        const hostTddCallsAfter = env.host.harness.inspection.experimental_hostRpcCalls
          .filter(call => call.method === "runTddFailFirst").length;
        expect(hostTddCallsAfter).toBe(hostTddCallsBefore);

        const direct = await callSpecHostDirect(env, {
          workspaceRoot,
          promiseChecks: [{
            promiseId: "data-schema",
            label: "data-schema",
            argv: maliciousArgv,
            timeoutMs: 5000,
          }],
          regressionChecks: [],
          expectedBaseCommitSha: gitHead(workspaceRoot),
          requireCleanGit: true,
          totalTimeoutMs: 10000,
        });
        expect(direct.status).toBe("runner_error");
        expect(direct.status).not.toBe("red_confirmed");
        expect(direct.promiseChecks[0]).toMatchObject({
          launched: false,
          runnerFailureReason: "unapproved_command: node_test_reporter_not_allowed",
        });
      }

      const tapArgv = ["node", "--test", "--test-reporter=tap", "tests/reporter-allowed.test.mjs"];
      expect(validateApprovedTddCommand(tapArgv)).toEqual({ ok: true, executable: "node" });
      const validContract = makeValidationContract({
        "data-schema": { checkArgv: ["--test", "--test-reporter=tap", "tests/reporter-allowed.test.mjs"] },
      });
      const validRunId = "run-r7-b04-tap-allowed";
      createRun(env, validRunId);
      const validSpec = await env.specPlannerService.generateSpecAndAdr({
        ...makeDocInput(validRunId, workspaceRoot),
        synthesis: makeSynthesis({ validationContract: validContract }),
      });
      expect(validSpec.runId).toBe(validRunId);

      const directTap = await callSpecHostDirect(env, {
        workspaceRoot,
        promiseChecks: [{
          promiseId: "data-schema",
          label: "data-schema",
          argv: tapArgv,
          timeoutMs: 10000,
        }],
        regressionChecks: [],
        expectedBaseCommitSha: gitHead(workspaceRoot),
        requireCleanGit: true,
        totalTimeoutMs: 15000,
      });
      expect(directTap.status).toBe("red_confirmed");
      expect(directTap.promiseChecks[0]).toMatchObject({
        launched: true,
        exitCode: 1,
      });
      expect(directTap.promiseChecks[0]?.runnerFailureReason).toBeUndefined();
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("B07 verifies a non-feature red lock through the public service when no baseline pin exists", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-r7-b07-fix-unpinned";
      const spec = await createApprovedSpecWithDfa(env, workspaceRoot, runId, {}, "fix");
      const baselinePromptHash = "spec-baseline:" + spec.specId;
      const updated = env.host.bb.storage.database()
        .prepare("UPDATE llm_prefix_cache SET response_json = ? WHERE prompt_hash = ? AND model_id = '__spec_baseline__'")
        .run(
          JSON.stringify({
            published: true,
            baselineCommitSha: null,
          }),
          baselinePromptHash,
        );
      expect(updated.changes).toBe(1);
      expect(env.specSqliteRepo.getSpecPublicationState(spec.specId)).toEqual({
        published: true,
        baselineCommitSha: null,
      });

      const result = await env.specPlannerService.verifyTddFailFirst(
        makeVerifyTddInput(runId, spec.specId, workspaceRoot, { routeKind: "fix" }),
      );
      expect(result.status).toBe("red_confirmed");
      expect(result.status).not.toBe("spec_baseline_commit_missing");
      expect(result.receipt.status).toBe("red_confirmed");
      expect(result.receipt.pinnedBaselineCommitSha).toBeUndefined();

      const artifacts = env.specPlannerService.getRunArtifacts(runId);
      expect(artifacts.latestSpec?.specId).toBe(spec.specId);
      expect(artifacts.latestSpec?.tddLockStatus).toBe("red_confirmed");
      expect(artifacts.gateStatus?.tddRedConfirmed).toBe(true);
      expect(artifacts.gateStatus?.blockingReasons ?? []).not.toContain("spec_baseline_commit_missing");
      expect(artifacts.gateStatus?.blockingReasons ?? []).not.toContain("tdd_receipt_evidence_invalid");
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("B08 loads an unpaginated artifact batch larger than SQLite's classic variable budget", async () => {
    const env = createSpecIntegrationEnv();
    try {
      const runId = "run-r7-b08-large-artifact-batch";
      createRun(env, runId);
      const database = env.host.bb.storage.database();
      const pipelineConfigJson = JSON.stringify(makeCouncilConfig(5));
      const insertSession = database.prepare(
        "INSERT INTO council_sessions (session_id, run_id, gate_stage, pipeline_config_json, chairman_model, " +
          "status, label_map_json, aggregate_ranks_json, synthesis_json, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      const insertBatch = database.transaction((count: number): void => {
        for (let index = 1; index <= count; index += 1) {
          insertSession.run(
            "r7-s" + String(index),
            runId,
            "G2_spec",
            pipelineConfigJson,
            "claude-chairman",
            "completed",
            "{}",
            "[]",
            null,
            TEST_NOW_MS + index,
            TEST_NOW_MS + index,
          );
        }
      });
      insertBatch(1001);

      const artifacts = env.specPlannerService.getRunArtifacts(runId);
      expect(artifacts.sessions).toHaveLength(1001);
      expect(artifacts.totals?.sessions).toBe(1001);
      expect(artifacts.latestCouncilSessions).toHaveLength(1);
      expect(artifacts.latestCouncilSessions?.[0]?.sessionId).toBe("r7-s1001");
      expect(artifacts.sessions[0]?.entryCount).toBe(0);
      expect(artifacts.sessions[1000]?.sessionId).toBe("r7-s1001");
    } finally {
      await disposeSpecIntegrationEnv(env);
    }
  });
});

describe("Round-6 exact blocker reproductions", () => {
  it("R6-01 rejects controlled red receipts with a wrong promise command or injected extra evidence", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      for (const mode of ["wrong-command", "extra-promise"] as const) {
        const runId = "run-r6-01-" + mode;
        const spec = await createApprovedSpecWithDfa(env, workspaceRoot, runId);
        const controlledHostCaller: SpecHostCaller = {
          async writeSpecArtifacts() {
            throw new Error("writeSpecArtifacts is outside this controlled TDD test");
          },
          async runTddFailFirst(input) {
            const receipt = controlledTddReceipt(input, {
              status: "red_confirmed",
              baseCommitSha: gitHead(workspaceRoot),
              promiseExitCode: 1,
              summary: "controlled failing promise output",
            });
            const firstCheck = receipt.promiseChecks[0];
            if (firstCheck === undefined) {
              throw new Error("controlled receipt fixture did not contain promise evidence");
            }
            if (mode === "wrong-command") {
              receipt.promiseChecks = receipt.promiseChecks.map((check, index) => index === 0
                ? { ...check, command: "node tests/other.js", argv: ["node", "tests/other.js"] }
                : check);
            } else {
              receipt.promiseChecks = [
                ...receipt.promiseChecks,
                {
                  ...firstCheck,
                  promiseId: "injected-extra-promise",
                  command: "node tests/other.js",
                  argv: ["node", "tests/other.js"],
                },
              ];
            }
            return receipt;
          },
        };
        const controlledService = createSpecPlannerService({
          sqliteRepo: env.specSqliteRepo,
          hostCaller: controlledHostCaller,
          coreBridgeService: env.coreBridgeService,
          dagRunService: env.dagRunService,
          nowFn: () => TEST_NOW_MS,
        });

        const result = await controlledService.verifyTddFailFirst(
          makeVerifyTddInput(runId, spec.specId, workspaceRoot),
        );
        expect(result.status).toBe("error");
        expect(result.status).not.toBe("red_confirmed");
        expect(result.receipt.status).toBe("runner_error");
        expect(result.receipt.failureReasons).toContain("tdd_receipt_evidence_invalid");
        expect(env.specSqliteRepo.getSpecDocument(spec.specId)?.tddLockStatus).toBe("error");
        const authorization = await env.dagRunService.authorizeNode({ runId, nodeId: "root" });
        expect(authorization).toMatchObject({
          allowed: false,
          reasonCode: "tdd_receipt_evidence_invalid",
        });
      }
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("R6-02 classifies Node bootstrap, syntax, and Vitest config failures as runner errors", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    let simulatedVitest: ReturnType<typeof installSimulatedVitestConfigFailure> | null = null;
    try {
      writeWorkspaceFile(
        workspaceRoot,
        "tests/bootstrap-typeerror.mjs",
        [
          "const missingValue = undefined;",
          "missingValue.property;",
          "",
        ].join("\n"),
      );
      commitWorkspacePath(workspaceRoot, "tests/bootstrap-typeerror.mjs", "add bootstrap type-error fixture");
      writeWorkspaceFile(
        workspaceRoot,
        "tests/syntax-error.test.mjs",
        [
          "import { test } from 'node:test';",
          "test('broken syntax fixture', () => {",
          "  const broken = ;",
          "});",
          "",
        ].join("\n"),
      );
      commitWorkspacePath(workspaceRoot, "tests/syntax-error.test.mjs", "add syntax-error test fixture");

      const verifyScenario = async (
        runId: string,
        validationContract: ValidationPromise[],
        expectedReason: string,
        outputPatterns: readonly RegExp[],
      ): Promise<void> => {
        const spec = await createApprovedSpecWithDfa(env, workspaceRoot, runId, { validationContract });
        const result = await env.specPlannerService.verifyTddFailFirst(
          makeVerifyTddInput(runId, spec.specId, workspaceRoot),
        );
        expect(result.status).toBe("error");
        expect(result.status).not.toBe("red_confirmed");
        expect(result.receipt.status).toBe("runner_error");
        expect(result.receipt.status).not.toBe("red_confirmed");
        const firstCheck = result.receipt.promiseChecks[0];
        expect(firstCheck?.runnerFailureReason).toBe(expectedReason);
        expect(result.receipt.failureReasons ?? []).toContain(expectedReason);
        for (const pattern of outputPatterns) {
          expect(firstCheck?.outputSnippet ?? "").toMatch(pattern);
        }
        expect(env.specSqliteRepo.getSpecDocument(spec.specId)?.tddLockStatus).toBe("error");
        const authorization = await env.dagRunService.authorizeNode({ runId, nodeId: "root" });
        expect(authorization).toMatchObject({
          allowed: false,
          reasonCode: expectedReason,
        });
      };

      await verifyScenario(
        "run-r6-02-bootstrap-typeerror",
        makeValidationContract({
          "data-schema": { checkArgv: ["tests/bootstrap-typeerror.mjs"] },
        }),
        "runner_runtime_error",
        [/TypeError: Cannot read properties of undefined/],
      );
      await verifyScenario(
        "run-r6-02-node-test-syntax",
        makeValidationContract({
          "data-schema": { checkArgv: ["--test", "--test-reporter", "tap", "tests/syntax-error.test.mjs"] },
        }),
        "syntax_error",
        [/SyntaxError:/, /\bnot ok\b/],
      );

      simulatedVitest = installSimulatedVitestConfigFailure(workspaceRoot);
      await verifyScenario(
        "run-r6-02-vitest-config",
        makeValidationContract({
          "data-schema": { checkCommand: "vitest", checkArgv: ["run"] },
        }),
        "runner_configuration_error",
        [/failed to load config/i],
      );
    } finally {
      simulatedVitest?.restore();
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("R6-03 treats corrupted or missing publication rows as unpublished and keeps authorization denied", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      for (const mode of ["string-false", "missing-row"] as const) {
        const runId = "run-r6-03-" + mode;
        const spec = await createApprovedSpecWithDfa(env, workspaceRoot, runId);
        const baselinePromptHash = "spec-baseline:" + spec.specId;
        if (mode === "string-false") {
          const updated = env.host.bb.storage.database()
            .prepare("UPDATE llm_prefix_cache SET response_json = ? WHERE prompt_hash = ? AND model_id = '__spec_baseline__'")
            .run(
              JSON.stringify({
                published: "false",
                baselineCommitSha: gitHead(workspaceRoot),
              }),
              baselinePromptHash,
            );
          expect(updated.changes).toBe(1);
        } else {
          const deleted = env.host.bb.storage.database()
            .prepare("DELETE FROM llm_prefix_cache WHERE prompt_hash = ? AND model_id = '__spec_baseline__'")
            .run(baselinePromptHash);
          expect(deleted.changes).toBe(1);
        }

        expect(env.specSqliteRepo.getSpecPublicationState(spec.specId)).toEqual({
          published: false,
          baselineCommitSha: null,
        });
        const authorization = await env.dagRunService.authorizeNode({ runId, nodeId: "root" });
        expect(authorization).toMatchObject({
          allowed: false,
          reasonCode: "spec_publication_incomplete",
        });
      }
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("R6-04 rejects council proposal and config secrets before writing any council or cache rows", async () => {
    const env = createSpecIntegrationEnv();
    try {
      const proposalRunId = "run-r6-04-proposal-secret";
      createRun(env, proposalRunId);
      const proposalsWithSecret = makeCouncilProposals(5);
      const firstProposal = proposalsWithSecret[0];
      if (firstProposal === undefined) {
        throw new Error("council proposal fixture is empty");
      }
      proposalsWithSecret[0] = {
        ...firstProposal,
        summary: firstProposal.summary + " inline payload {\"password\":\"DUMMY\"}",
      };
      expect(() => env.specPlannerService.runProductCouncil(makeCouncilInput(proposalRunId, {
        proposals: proposalsWithSecret,
      }))).toThrow(/council_inline_secret_forbidden/);

      const configRunId = "run-r6-04-config-secret";
      createRun(env, configRunId);
      const configWithSecret = makeCouncilConfig(5);
      configWithSecret.chairmanModel = "claude-chairman password=DUMMY";
      expect(() => env.specPlannerService.runProductCouncil(makeCouncilInput(configRunId, {
        config: configWithSecret,
      }))).toThrow(/council_inline_secret_forbidden/);

      expect(countTableRows(env, "council_sessions")).toBe(0);
      expect(countTableRows(env, "council_entries")).toBe(0);
      expect(countTableRows(env, "llm_prefix_cache")).toBe(0);
    } finally {
      await disposeSpecIntegrationEnv(env);
    }
  });

  it("R6-05 rejects a secret-bearing spec title at G2 before any row or artifact write", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const runId = "run-r6-05-title-secret";
      createRun(env, runId);
      const hostWritesBefore = env.host.harness.inspection.experimental_hostRpcCalls
        .filter(call => call.method === "writeSpecArtifacts").length;
      await expect(env.specPlannerService.generateSpecAndAdr({
        ...makeDocInput(runId, workspaceRoot),
        title: "password=DUMMY",
      })).rejects.toThrow(/inline_secret_in_g2_input:title/);

      expect(env.specSqliteRepo.getLatestSpecDocument(runId)).toBeNull();
      expect(existsSync(workspacePath(workspaceRoot, ".orchestrator/specs/" + runId + "/02-spec.md"))).toBe(false);
      expect(existsSync(workspacePath(workspaceRoot, ".orchestrator/specs/" + runId + "/v1/02-spec.md"))).toBe(false);
      const hostWritesAfter = env.host.harness.inspection.experimental_hostRpcCalls
        .filter(call => call.method === "writeSpecArtifacts").length;
      expect(hostWritesAfter).toBe(hostWritesBefore);
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("R6-06 rejects Node env-file flags at generation, verification, and direct host execution", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      const forms = [
        {
          name: "equals",
          checkArgv: ["--env-file=.env", "--test", "tests/promise-red.mjs"],
        },
        {
          name: "separate-value",
          checkArgv: ["--env-file-if-exists", ".env", "--test", "tests/promise-red.mjs"],
        },
      ] as const;

      for (const form of forms) {
        const maliciousContract = makeValidationContract({
          "data-schema": { checkArgv: [...form.checkArgv] },
        });
        expect(validateApprovedTddCommand(["node", ...form.checkArgv])).toEqual({
          ok: false,
          reason: "node_inline_or_code_loading_flag_forbidden",
        });

        const generationRunId = "run-r6-06-generation-" + form.name;
        createRun(env, generationRunId);
        const hostWritesBefore = env.host.harness.inspection.experimental_hostRpcCalls
          .filter(call => call.method === "writeSpecArtifacts").length;
        await expect(env.specPlannerService.generateSpecAndAdr({
          ...makeDocInput(generationRunId, workspaceRoot),
          synthesis: makeSynthesis({ validationContract: maliciousContract }),
        })).rejects.toThrow(/invalid_tdd_command:data-schema:node_inline_or_code_loading_flag_forbidden/);
        expect(env.specSqliteRepo.getLatestSpecDocument(generationRunId)).toBeNull();
        const hostWritesAfterGeneration = env.host.harness.inspection.experimental_hostRpcCalls
          .filter(call => call.method === "writeSpecArtifacts").length;
        expect(hostWritesAfterGeneration).toBe(hostWritesBefore);

        const verifyRunId = "run-r6-06-verify-" + form.name;
        createRun(env, verifyRunId);
        const inserted = env.specSqliteRepo.insertSpecDocument({
          runId: verifyRunId,
          specSha256: (form.name === "equals" ? "e" : "f").repeat(64),
          scopeTier: "S2_V1",
          specMarkdownPath: ".orchestrator/specs/" + verifyRunId + "/02-spec.md",
          validationContract: maliciousContract,
          adrIds: [],
          published: false,
        });
        env.specSqliteRepo.markSpecPublished(inserted.specId, verifyRunId, gitHead(workspaceRoot));
        const hostTddCallsBefore = env.host.harness.inspection.experimental_hostRpcCalls
          .filter(call => call.method === "runTddFailFirst").length;
        await expect(env.specPlannerService.verifyTddFailFirst(
          makeVerifyTddInput(verifyRunId, inserted.specId, workspaceRoot),
        )).rejects.toThrow(/invalid_tdd_command:data-schema:node_inline_or_code_loading_flag_forbidden/);
        const hostTddCallsAfter = env.host.harness.inspection.experimental_hostRpcCalls
          .filter(call => call.method === "runTddFailFirst").length;
        expect(hostTddCallsAfter).toBe(hostTddCallsBefore);

        const direct = await callSpecHostDirect(env, {
          workspaceRoot,
          promiseChecks: [{
            promiseId: "data-schema",
            label: "data-schema",
            argv: ["node", ...form.checkArgv],
            timeoutMs: 5000,
          }],
          regressionChecks: [],
          expectedBaseCommitSha: gitHead(workspaceRoot),
          requireCleanGit: true,
          totalTimeoutMs: 10000,
        });
        expect(direct.status).toBe("runner_error");
        expect(direct.status).not.toBe("red_confirmed");
        expect(direct.promiseChecks[0]).toMatchObject({
          launched: false,
          runnerFailureReason: "unapproved_command: node_inline_or_code_loading_flag_forbidden",
        });
        expect(direct.promiseChecks[0]?.outputSnippet ?? "").toContain("node_inline_or_code_loading_flag_forbidden");
      }
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });

  it("R6-09 keeps non-feature gateStatus tddRedConfirmed true with pinned or absent baseline metadata", async () => {
    const env = createSpecIntegrationEnv();
    const workspaceRoot = makeWorkspace();
    try {
      for (const pinned of [true, false] as const) {
        const runId = "run-r6-09-fix-" + (pinned ? "pinned" : "unpinned");
        const spec = await createApprovedSpecWithDfa(env, workspaceRoot, runId, {}, "fix");
        const baselinePromptHash = "spec-baseline:" + spec.specId;
        if (!pinned) {
          const updated = env.host.bb.storage.database()
            .prepare("UPDATE llm_prefix_cache SET response_json = ? WHERE prompt_hash = ? AND model_id = '__spec_baseline__'")
            .run(
              JSON.stringify({
                published: true,
                baselineCommitSha: null,
              }),
              baselinePromptHash,
            );
          expect(updated.changes).toBe(1);
        }
        const publication = env.specSqliteRepo.getSpecPublicationState(spec.specId);
        expect(publication.published).toBe(true);
        if (pinned) {
          expect(publication.baselineCommitSha).toBe(gitHead(workspaceRoot));
        } else {
          expect(publication.baselineCommitSha).toBeNull();
        }

        const verification = await env.specPlannerService.verifyTddFailFirst(
          makeVerifyTddInput(runId, spec.specId, workspaceRoot, { routeKind: "fix" }),
        );
        expect(verification.status).toBe("red_confirmed");
        expect(verification.receipt.attemptSeq).toBe(1);
        expect(verification.receipt.promiseChecks.every(check => Array.isArray(check.argv))).toBe(true);
        expect(env.specSqliteRepo.getSpecDocument(spec.specId)?.tddLockStatus).toBe("red_confirmed");

        const artifacts = env.specPlannerService.getRunArtifacts(runId, { limit: 50, offset: 0 });
        expect(artifacts.latestSpec?.specId).toBe(spec.specId);
        expect(artifacts.gateStatus?.tddRedConfirmed).toBe(true);
        expect(artifacts.gateStatus?.blockingReasons ?? []).not.toContain("tdd_receipt_evidence_invalid");
        expect(artifacts.gateStatus?.blockingReasons ?? []).not.toContain("tdd_baseline_commit_mismatch");
      }
    } finally {
      await disposeSpecIntegrationEnv(env, [workspaceRoot]);
    }
  });
});
