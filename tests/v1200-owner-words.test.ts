import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import registerPluginServer from "@/server";
import { discoveryBriefRecordSchema } from "@/src/contracts/pm-schemas";
import { createCoreBridgeService } from "@/src/modules/core-bridge/server";
import { buildStagePrompt, handoffReviewCriticKindsForRoute, type HandoffPromptContext } from "@/src/modules/execution-pool";
import { createHandoffSqliteRepo } from "@/src/modules/execution-pool/server";
import { computeDiscoveryBriefSha } from "@/src/modules/pm-room";
import {
  createCodeIntelRepo, createPmHostClientRepo, createPmRoomService, createPmSqliteRepo, createSettingsKvRepo, createSettingsService,
} from "@/src/modules/pm-room/server";
import { driverWithAgents, GOAL_THAT_NEEDS_A_PLAN } from "./fixtures/driver";
import { cardInMemory } from "./support/project-card";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const WORDS = "Цена на сайте не меняется, почини. И чтобы на телефоне тоже.";
const HEADING = "The owner's own words";

describe("the words of the owner", () => {
  async function started(input: object = {}) {
    const env = driverWithAgents();
    cleanups.push(env.close);
    await env.start({ ownerWords: WORDS, ...input });
    return env;
  }

  it("reach whoever plans, reads the plan and measures the result, but no coder", async () => {
    const env = await started({ routeKind: "feature", goal: "Repair the price in src/price.ts, api/list.ts and web/page.ts.", parallelResearchEnabled: false });
    const heading = (context: HandoffPromptContext, stage: Parameters<typeof buildStagePrompt>[0], change: object = {}) =>
      buildStagePrompt(stage, { ...env.pipeline(), ...change }, context).includes(HEADING);

    expect(env.prompt("spec_architect")).toContain(HEADING + ". Where the goal says less or something else, they are the measure:\n" + WORDS);
    expect(heading({}, "plan_critic")).toBe(true);
    // No reviewer of the specification runs here, so the reviewer of the code answers for the goal.
    expect(env.pipeline().routePlan?.reviewers).toEqual(["code-critic"]);
    expect(heading({ criticKind: "code-critic" }, "review_fanout")).toBe(true);
    const both = { routePlan: { ...env.pipeline().routePlan!, reviewers: ["spec-critic", "code-critic", "security-critic"] } };
    // The one reviewer of the code reads the goal itself, so it gets the words also beside a reviewer of the specification.
    expect(["spec-critic", "code-critic", "security-critic"].filter((criticKind) => heading({ criticKind }, "review_fanout", both)))
      .toEqual(["spec-critic", "code-critic"]);
    for (const stage of ["wave_exec", "fixer", "research_fanout", "merge_judge"] as const) expect(heading({}, stage)).toBe(false);
    // The items of a closing round are its only measure.
    expect(heading({ criticKind: "code-critic" }, "review_fanout", { closingRound: 1 })).toBe(false);
    expect(handoffReviewCriticKindsForRoute("feature")).toEqual(["code-critic"]);
  });

  it("reach the coder that takes the whole request, because no plan and maybe no reviewer comes between", async () => {
    const env = await started();
    expect(env.prompt("wave_exec:w0:main")).toContain(HEADING);
    expect(buildStagePrompt("fixer", env.pipeline(), {})).toContain(HEADING);
    for (const id of ["K1", "main"]) {
      const cards = await started({ cards: [{ id, result: "The price is right", files: ["src/price.ts"], doneWhen: [{ text: "It is" }] }] });
      expect(cards.prompt("wave_exec:w0:" + id)).not.toContain(HEADING);
    }
  });

  it("are stored without what must stay secret", async () => {
    const env = await started({ ownerWords: "Почини вход, пароль: hunter2-invented" });
    expect(env.pipeline().ownerWords).toBe("Почини вход, пароль: [redacted]");
  });

  it("are missing in a run without them and in one stored before they existed", async () => {
    const env = await started({ ownerWords: undefined, routeKind: "feature", goal: GOAL_THAT_NEEDS_A_PLAN, parallelResearchEnabled: false });
    expect(env.pipeline().ownerWords).toBeNull();
    expect(env.prompt("spec_architect")).not.toContain(HEADING);

    env.db.exec("ALTER TABLE handoff_pipelines DROP COLUMN owner_words");
    expect(createHandoffSqliteRepo({} as never, { db: env.db }).getPipelineByRunId("run-invented")?.ownerWords).toBeNull();
  });
});

describe("a proposal", () => {
  function pmRoom() {
    const dataDir = mkdtempSync(join(tmpdir(), "go-words-"));
    const host = createFakePluginHost({ dataDir, pluginId: "graph-orchestrator" });
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }), () => host.harness.lifecycle.dispose());
    const coreBridgeService = createCoreBridgeService(host.bb);
    const pmSqliteRepo = createPmSqliteRepo(host.bb);
    pmSqliteRepo.migrate();
    return {
      root: dataDir,
      service: createPmRoomService({ projectCardService: cardInMemory(),
        pmSqliteRepo, coreBridgeService,
        settingsService: createSettingsService({ settingsKvRepo: createSettingsKvRepo({ coreBridgeService }), coreBridgeService }),
        codeIntelRepo: createCodeIntelRepo({ timeoutMs: 100 }), memoryHubService: { syncProjectWiki: async () => undefined } as never,
        callHost: createPmHostClientRepo(host.bb, { allowLocalHostFallback: true }),
      checkArchitecture: () => Promise.reject(new Error("nobody asked for the architecture")),
      inspectCarefulPaths: () => Promise.reject(new Error("nobody named a careful path")),
      }),
    };
  }
  const draft = (root: string, more: object = {}) => ({
    briefId: "b1", projectId: "proj", workspaceRoot: root, hostId: "local", title: "Pilot", problemStatement: "p", mode: "brownfield", routeKind: "feature",
    appetite: { preset: "small", maxMinutes: 60, maxWaves: 1, tokenBudget: 1000 }, noGos: ["No payments"], selectedOptionId: "A",
    options: (["A", "B", "C"] as const).map((id) => ({
      id, title: "Way " + id, summary: "s", recommended: id === "A", estimatedMinutes: 30, estimatedWaves: 1, riskTier: "low", touchedPaths: ["src/a.ts"], tradeOffs: ["t"],
    })),
    rollbackStrategy: "r", touchesUi: false, walkingSkeletonRequired: false, targetPaths: ["src/a.ts"], ...more,
  });

  it("keeps them through another version and the approval", async () => {
    const { service, root } = pmRoom();
    await service.saveDiscoveryDraft(draft(root, { ownerWords: WORDS + " Пароль: hunter2-invented" }));
    const second = await service.saveDiscoveryDraft(draft(root, { title: "Pilot, second version" }));
    expect(second.ownerWords).toBe(WORDS + " Пароль: [redacted]");
    const answer = await service.approveDiscoveryBrief({ briefId: "b1", approvedBriefSha: second.briefSha, selectedOptionId: "B" });
    expect(answer).toMatchObject({ ok: true, brief: { status: "approved", selectedOptionId: "B", ownerWords: second.ownerWords } });
  });

  it("without them is the same version as before they existed", async () => {
    const { service, root } = pmRoom();
    const saved = await service.saveDiscoveryDraft(draft(root));
    expect("ownerWords" in saved).toBe(false);
    expect(discoveryBriefRecordSchema.parse(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
    expect(computeDiscoveryBriefSha({ ...saved, ownerWords: WORDS })).not.toBe(saved.briefSha);
  });
});

it("the tool that starts a run asks the chat for them", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "go-words-"));
  const host = createFakePluginHost({ dataDir, pluginId: "graph-orchestrator" });
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }), () => host.harness.lifecycle.dispose());
  registerPluginServer(host.bb);
  const tool = host.harness.inspection.registrations.agentTools.find(({ name }) => name === "graph_orchestrator_handoff_start");
  expect(tool?.description).toContain("ownerWords unchanged");
});
