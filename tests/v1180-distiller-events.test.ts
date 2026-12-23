import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { ALL_MIGRATION_STATEMENTS } from "@/server";
import { distillerEvaluateCandidateInputSchema, type DistillerEvaluateCandidateCallInput } from "@/src/contracts/distiller-schemas";
import { createCoreBridgeService } from "@/src/modules/core-bridge/server";
import { createDistillerService, createDistillerSqliteRepo, type DistillerHostCaller } from "@/src/modules/memory-hub/server";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function setup(statements: readonly string[] = ALL_MIGRATION_STATEMENTS) {
  const dataDir = mkdtempSync(join(tmpdir(), "go-"));
  const host = createFakePluginHost({ dataDir, pluginId: "graph-orchestrator" });
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }), () => host.harness.lifecycle.dispose());
  if (statements.length > 0) host.bb.storage.migrate(host.bb.storage.database(), [...statements]);
  const calls: Array<{ step: string; workspaceRoot: string; hostId: string }> = [];
  const sha = "a".repeat(64);
  const hostCaller = {
    computeIdentityManifestSha: async ({ workspaceRoot }: { workspaceRoot: string }, { hostId }: { hostId: string }) => {
      calls.push({ step: "check", workspaceRoot, hostId });
      return { manifestSha256: sha, fileShas: { "AGENTS.md": sha }, missingPaths: [] };
    },
    writeEvolveBlockSkill: async ({ workspaceRoot }: { workspaceRoot: string }, { hostId }: { hostId: string }) => {
      calls.push({ step: "write", workspaceRoot, hostId });
      return { skillPath: "s.md", beforeSha256: sha, afterSha256: sha, outsideMarkersByteEqual: true, charCount: 1 };
    },
  } as unknown as DistillerHostCaller;
  const service = createDistillerService({
    distillerSqliteRepo: createDistillerSqliteRepo(host.bb, { nowFn: () => 1_800_000_000_000 }),
    hostCaller, coreBridgeService: createCoreBridgeService(host.bb), nowFn: () => 1_800_000_000_000,
  });
  return { service, calls, sha, db: host.bb.storage.database() };
}

const EVENT = { projectId: "p", routeKind: "fix", sourceKind: "review_return" as const };

describe("a training event", () => {
  it("is told apart from another defect of the same kind, and from a pass", () => {
    const { service } = setup();
    const record = (summary: string, sourceKind: "review_return" | "run_pass" = "review_return") =>
      service.recordEvent({ ...EVENT, sourceKind, defectCategory: "review_blocker", summary }).deduplicated;
    expect([record("A lost cent"), record("A missing index"), record("A  lost CENT"), record("A lost cent", "run_pass")]).toEqual([false, false, true, false]);
  });

  it("still counts once when the caller names the same defect in other words", () => {
    const { service } = setup();
    const record = (summary: string) => service.recordEvent({ ...EVENT, failureSignature: "friction:slow build", summary }).deduplicated;
    expect([record("[x2] slow build"), record("[x3] slow build")]).toEqual([false, true]);
  });

  it("keeps what happened, without its secrets", () => {
    const { service, db } = setup();
    service.recordEvent({ ...EVENT, summary: 'The log shows {"password":"PROBE one"}', badExample: "token: PROBE2", payload: { password: "PROBE3", domain: "ui" } });
    const [event] = service.getOverview({ projectId: "p" }).events;
    expect(event).toMatchObject({ summary: 'The log shows {"password":[redacted]', badExample: "token:[redacted]", payload: { password: "[redacted]", domain: "ui" } });
    expect(JSON.stringify(db.prepare("SELECT * FROM distiller_training_events").all())).not.toContain("PROBE");
  });

  it("from before the summary was kept can still be read", () => {
    const { service, db } = setup();
    db.prepare("INSERT INTO distiller_training_events (event_id, project_id, route_kind, source_kind, dedupe_key, failure_regime, payload_json, created_at) VALUES ('old', 'p', 'fix', 'run_fail', 'k', 'skill_gap', '{}', 1)").run();
    expect(service.getOverview({ projectId: "p" }).events).toMatchObject([{ eventId: "old", summary: null }]);
  });
});

const CANDIDATE: DistillerEvaluateCandidateCallInput = {
  poolScope: "general", routeKind: "fix", targetSkillPath: ".orchestrator/skills/a.md", targetRegime: "skill_gap", seamKind: "evolve_block_skill",
  claims: [{ claimId: "one", statement: "Ask before rewriting.", novel: true, usefulOnHoldout: true }],
  nams: { groundingScore: 1, coverageScore: 1, stepCount: 5 },
  evaluation: { baselineScore: 0.5, optimizeDelta: 0.1, targetRegimeDelta: -1, confirmDelta: 0.1 },
};

describe("a skill candidate", () => {
  const pin = (sha: string) => ({ workspaceRoot: "/one", hostId: "host-x", manifestRelPaths: ["AGENTS.md"], baselineSha256: sha, baselineFiles: { "AGENTS.md": sha } });

  it("is written where its identity was checked, and nowhere else", async () => {
    const { service, calls, sha } = setup();
    for (const other of [{ workspaceRoot: "/two" }, { workspaceRoot: "/one", hostId: "host-y" }]) {
      await expect(service.evaluateAndPromoteCandidate({ ...CANDIDATE, applyToSkillFile: true, identityPin: pin(sha), ...other })).rejects.toThrow(/whose identity is checked/);
    }
    expect(calls).toEqual([]);
    expect((await service.evaluateAndPromoteCandidate({ ...CANDIDATE, applyToSkillFile: true, identityPin: pin(sha), workspaceRoot: "/one/" })).status).toBe("promoted");
    expect(calls).toEqual([{ step: "check", workspaceRoot: "/one", hostId: "host-x" }, { step: "write", workspaceRoot: "/one", hostId: "host-x" }]);
  });

  it("cannot name a cause that nothing repairs, or a repair for another cause", () => {
    const accepted = (targetRegime: string, seamKind: string) => distillerEvaluateCandidateInputSchema.safeParse({ ...CANDIDATE, targetRegime, seamKind }).success;
    expect([accepted("env_wall", "evolve_block_skill"), accepted("skill_gap", "critic_rubric"), accepted("judge_wrong", "critic_rubric")]).toEqual([false, false, true]);
  });
});
