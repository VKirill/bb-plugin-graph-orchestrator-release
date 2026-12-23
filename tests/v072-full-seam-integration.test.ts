import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checksOf } from "@/tests/fixtures/project-checks";
import registerPluginServer, { ALL_PLUGIN_TOOL_NAMES } from "@/server";
import { switchedOffRule } from "@/src/modules/pm-room";

describe("v0.7.2 full seam integration (Stage-0, cold-start AI-PM prompt, taste/playbook/gene injection)", () => {
  it("gives fresh threads full v0.7 AI-PM instructions, honors restart metadata composerPrefs, injects playbook/taste/genes, and runs fix handoff through wired Stage-0", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "go-v072-seams-"));
    let configureCallback: ((ctx: unknown) => unknown) | null = null;
    const eventHandlers = new Map<string, (payload: unknown) => Promise<void> | void>();
    const spawnedPrompts: { title: string; prompt: string }[] = [];
    let spawnCounter = 0;

    const host = createFakePluginHost({ pluginId: "graph-orchestrator", dataDir });
    const patchedBb = {
      ...host.bb,
      events: {
        on(event: string, handler: (payload: unknown) => Promise<void> | void) {
          eventHandlers.set(event, handler);
        },
      },
      agents: {
        ...host.bb.agents,
        configure(fn: (ctx: unknown) => unknown) {
          configureCallback = fn;
        },
      },
      hosts: {
        ...host.bb.hosts,
        experimental_client: () => ({
          call: async (method: string, input: unknown) => {
            if (method === "locateSections") return { sections: (input as { folders: string[] }).folders.map((folder) => ({ folder, top: null })) };
            if (method === "inspectRunSource") {
              return {
                kind: "not-a-repository", repoRoot: null, branch: null, headCommit: null,
                changedFiles: [], changedFileCount: 0, unfinishedOperation: null,
              };
            }
            if (method === "runZeroLeakWorker") {
              const workerInput = input as { argv: string[]; secretScanMode?: string };
              const cmd = workerInput.argv.join(" ");
              if (workerInput.secretScanMode !== undefined) {
                return {
                  launched: true,
                  exitCode: 0,
                  timedOut: false,
                  durationMs: 1,
                  exposedEnvKeys: [],
                  stdoutSnippet: "",
                  stderrSnippet: "",
                  secretScan: {
                    findings: [],
                    findingCount: 0,
                    findingsTruncated: false,
                    scanErrors: [],
                    scanErrorCount: 0,
                    scanErrorsTruncated: false,
                    scannedUntrackedFiles: 0,
                  },
                };
              }
              if (cmd === "git rev-parse --short HEAD" || cmd === "git merge-base HEAD main") {
                return {
                  launched: true,
                  exitCode: 0,
                  timedOut: false,
                  durationMs: 1,
                  exposedEnvKeys: [],
                  stdoutSnippet: cmd.includes("merge-base") ? "d4e5f67\n" : "a1b2c3d\n",
                  stderrSnippet: "",
                };
              }
              if (cmd === "git diff --numstat HEAD") {
                return {
                  launched: true,
                  exitCode: 0,
                  timedOut: false,
                  durationMs: 1,
                  exposedEnvKeys: [],
                  stdoutSnippet: "4\t1\tsrc/api.ts\n",
                  stderrSnippet: "",
                };
              }
              return {
                launched: true,
                exitCode: 0,
                timedOut: false,
                durationMs: 1,
                exposedEnvKeys: [],
                stdoutSnippet: "",
                stderrSnippet: "",
              };
            }
            if (method === "inspectProjectChecks") {
              return { isUnderGit: true, hasCommits: true, ...checksOf(JSON.stringify({ scripts: { typecheck: "tsc --noEmit", test: "vitest run" } })) };
            }
            if (method === "inspectRepoGrounding") {
              return {
                canonicalWorkspaceRoot: "/tmp/seam-repo",
                hasSourceFiles: true,
                hasPackageOrBuildManifest: false,
                detectedStacks: ["typescript"],
                entryPoints: [],
                symbols: [],
                astGrepAvailable: false,
                inspectedFileCount: 1,
                productMapMarkdown: null,
                architectureMarkdown: null,
                inFlightMarkdown: null,
                adrFiles: [],
                roadmapMarkdown: null,
                ideasMarkdown: null,
                rulesMarkdown: null,
                packageJsonRaw: null,
                aiFactoryDescriptionMarkdown: null,
                aiFactoryArchitectureMarkdown: null,
                aiFactoryRoadmapMarkdown: null,
              };
            }
            throw new Error("Unexpected host method: " + method);
          },
        }),
      },
      sdk: {
        ...host.bb.sdk,
        threads: {
          ...host.bb.sdk.threads,
          async spawn(args: { title?: string; prompt?: string }) {
            spawnCounter += 1;
            spawnedPrompts.push({ title: args.title ?? "", prompt: args.prompt ?? "" });
            return {
              thread: { id: "thr_spawn_" + String(spawnCounter) },
            };
          },
        },
      },
    };

    try {
      registerPluginServer(patchedBb as unknown as typeof host.bb);

      // 1. Foreign child subthread (spawned by another plugin, parentThreadId !== null) stays clean (no AI-PM leakage)
      expect(configureCallback).not.toBeNull();
      const foreignSubthreadCfg = configureCallback!({
        thread: { id: "thr_foreign_sub", parentThreadId: "thr_other_parent" },
      }) as {
        tools: string[];
        instructions?: string;
      };
      expect(foreignSubthreadCfg.tools).toEqual([...ALL_PLUGIN_TOOL_NAMES]);
      expect(foreignSubthreadCfg.instructions).toBeUndefined();

      // 1b. Brand-new top-level user thread on Turn 1 (BEFORE pmGetComposerPrefs RPC is called)
      // immediately inherits default composer prefs + active thread/project/workspace context
      const turn1Cfg = configureCallback!({
        thread: { id: "thr_turn1_fresh", parentThreadId: null },
        project: { id: "proj_feedgen" },
        provider: { id: "claude-code" },
        environment: { id: "env_feedgen", path: "/tmp/feed-gen" },
      }) as {
        tools: string[];
        instructions?: string;
      };
      expect(turn1Cfg.tools).toEqual([...ALL_PLUGIN_TOOL_NAMES]);
      expect(turn1Cfg.instructions).toContain("NEVER silently edit application code files");
      expect(turn1Cfg.instructions).toContain("graph_orchestrator_handoff_start");
      expect(turn1Cfg.instructions).toContain("parentThreadId=thr_turn1_fresh");
      expect(turn1Cfg.instructions).toContain("projectId=proj_feedgen");
      expect(turn1Cfg.instructions).toContain("environmentId=env_feedgen");
      expect(turn1Cfg.instructions).toContain("workspaceRoot=/tmp/feed-gen");

      // 1c. Live thread where composer mounted (pmGetComposerPrefs) also receives full v0.7 AI-PM instructions
      const callRpc = async <T>(method: string, input: unknown): Promise<T> =>
        await host.harness.behavior.callRpc(method, input) as T;

      await callRpc("pmGetComposerPrefs", { threadId: "thr_brand_new" });
      const freshCfg = configureCallback!({ thread: { id: "thr_brand_new", parentThreadId: null } }) as {
        tools: string[];
        instructions?: string;
      };
      expect(freshCfg.tools).toEqual([...ALL_PLUGIN_TOOL_NAMES]);
      expect(freshCfg.instructions).toContain("graph_orchestrator_playbook_list");
      expect(freshCfg.instructions).toContain("graph_orchestrator_dreamer_digest");
      // Whatever an agent is told to call has to exist.
      const named = freshCfg.instructions!.match(/graph_orchestrator_[a-z0-9_]+/g)!.filter((name) => !name.endsWith("_"));
      expect(named.length).toBeGreaterThan(5);
      expect(named.filter((name) => !(ALL_PLUGIN_TOOL_NAMES as readonly string[]).includes(name))).toEqual([]);

      // 1d. When default composer prefs are toggled to plain-chat on New Thread screen, Turn 1 stays clean
      await callRpc("pmSetComposerPrefs", {
        threadId: null,
        prefs: {
          participationMode: "plain-chat",
          routeOverride: "auto",
          qualityLoopMode: "blockers-only",
          appetitePreset: "small",
        },
      });
      const turn1PlainCfg = configureCallback!({
        thread: { id: "thr_turn1_plain", parentThreadId: null },
      }) as {
        tools: string[];
        instructions?: string;
      };
      expect(turn1PlainCfg.tools).toEqual([]);
      expect(turn1PlainCfg.instructions).toBe(switchedOffRule("tools"));
      // Restore default pm-and-graph for remaining checks
      await callRpc("pmSetComposerPrefs", {
        threadId: null,
        prefs: {
          participationMode: "pm-and-graph",
          routeOverride: "auto",
          qualityLoopMode: "blockers-only",
          appetitePreset: "small",
        },
      });

      // 2. Restarted thread recovers persisted pluginMetadata.composerPrefs (plain-chat & grill-me)
      const plainCfg = configureCallback!({
        thread: {
          id: "thr_restarted_plain",
          pluginMetadata: {
            "graph-orchestrator": {
              composerPrefs: { participationMode: "plain-chat" },
            },
          },
        },
      }) as { tools: string[]; instructions?: string };
      expect(plainCfg.tools).toEqual([]);
      expect(plainCfg.instructions).toBe(switchedOffRule("tools"));

      const grillCfg = configureCallback!({
        thread: {
          id: "thr_restarted_grill",
          pluginMetadata: {
            "graph-orchestrator": {
              composerPrefs: { participationMode: "pm-and-graph", grillMeEnabled: true },
            },
          },
        },
      }) as { tools: string[]; instructions?: string };
      expect(grillCfg.instructions).toContain("Grill-Me layer is ON");

      // 3. Seed a taste exemplar of the night so a handoff gets it.
      await callRpc("dreamerRunNow", {
        trigger: "manual",
        sampleThreads: [
          {
            threadId: "thr_taste_src",
            projectId: "proj_seam",
            title: "Backend API fix",
            updatedAt: Date.now(),
            turns: [
              { role: "assistant", text: "Added silent catch block swallowing errors." },
              { role: "user", text: "Криво, переделай, не прячь ошибки!" },
            ],
          },
        ],
      });

      // 4. Start a real "fix" autonomous handoff pipeline bound to a workspace/host so wired Stage-0 runs and passes
      const started = await callRpc<{ ok: boolean; pipeline: { stage: string; status: string } }>(
        "handoffStartPipeline",
        {
          runId: "run_v072_fix_seam",
          projectId: "proj_seam",
          workspaceRoot: "/tmp/seam-repo",
          hostId: "host_seam",
          routeKind: "fix",
          workType: "backend",
          title: "Fix API null guard",
          goal: "Fix backend API error handling without swallowing exceptions.",
        },
      );
      expect(started.ok).toBe(true);
      expect(started.pipeline.stage).toBe("wave_exec");
      expect(spawnedPrompts.length).toBeGreaterThanOrEqual(1);

      // Verify enriched <handoff_context> includes matched playbook + learned [AVOID] taste
      const workerPrompt = spawnedPrompts[0]!.prompt;
      expect(workerPrompt).toContain("Matched playbook:");
      expect(workerPrompt).toContain("Learned owner taste exemplars");
      expect(workerPrompt).toContain("[AVOID]");

      // 5. Simulate wave_exec thread.idle -> wired Stage-0 passes -> advances automatically to review_fanout!
      const idleHandler = eventHandlers.get("thread.idle");
      expect(idleHandler).toBeDefined();
      await idleHandler!({
        thread: { id: "thr_spawn_1" },
        lastAssistantText: "Fixed null guard.\nHANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Null guard added and verified.\nHANDOFF_BLOCKERS: []",
      });

      const afterStage0 = await callRpc<{
        pipeline: { stage: string; status: string; error: string | null };
        stageThreads: { stage: string; verdict: string | null; summary: string | null }[];
      }>("handoffGetStatus", { runId: "run_v072_fix_seam" });
      expect(afterStage0.pipeline.status).toBe("running");
      expect(afterStage0.pipeline.error).toBeNull();
      expect(afterStage0.pipeline.stage).toBe("review_fanout");
      const stage0Row = afterStage0.stageThreads.find((row) => row.stage === "stage0_verify");
      expect(stage0Row?.verdict).toBe("pass");
      expect(stage0Row?.summary).toContain("Stage-0");
    } finally {
      await host.harness.lifecycle.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
