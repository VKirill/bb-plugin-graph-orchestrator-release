import { describe, expect, it } from "vitest";
import {
  canAuthorizeNode,
  compileStaticWaveDag,
  computeNodeAndWaveTransition,
  pathsCollideOnSegments,
  type DagRunStateSnapshot,
  type WaveDagDraft,
} from "@/src/modules/dag-engine";

function brownfieldFix(nodes: WaveDagDraft["nodes"]): WaveDagDraft {
  return { routeKind: "fix", projectMode: "brownfield", nodes };
}

describe("pathsCollideOnSegments", () => {
  it("does not collide on strict segment boundary", () => {
    expect(pathsCollideOnSegments("src/a", "src/ab")).toBe(false);
  });

  it("collides on equality and directory containment", () => {
    expect(pathsCollideOnSegments("src/a", "src/a")).toBe(true);
    expect(pathsCollideOnSegments("src/a", "src/a/file.ts")).toBe(true);
    expect(pathsCollideOnSegments("src/a/file.ts", "src/a")).toBe(true);
  });

  it("folds case for cross-OS determinism", () => {
    expect(pathsCollideOnSegments("SRC/A", "src/a/file.ts")).toBe(true);
    expect(pathsCollideOnSegments("src/Foo/Bar.ts", "src/foo/bar.ts")).toBe(true);
  });
});

describe("topological wave layering", () => {
  it("derives waves from dependencies", () => {
    const result = compileStaticWaveDag(
      brownfieldFix([
        { nodeId: "a", title: "A", dependsOn: [], ownsPaths: ["src/a.ts"] },
        { nodeId: "b", title: "B", dependsOn: ["a"], ownsPaths: ["src/b.ts"] },
        { nodeId: "c", title: "C", dependsOn: ["b"], ownsPaths: ["src/c.ts"] },
      ]),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.waves.map((w) => w.waveIndex)).toEqual([1, 2, 3]);
    expect(result.telemetry.waveCount).toBe(3);
  });

  it("keeps explicit valid waves", () => {
    const result = compileStaticWaveDag(
      brownfieldFix([
        { nodeId: "a", title: "A", dependsOn: [], ownsPaths: ["src/a.ts"], waveIndex: 1 },
        { nodeId: "b", title: "B", dependsOn: ["a"], ownsPaths: ["src/b.ts"], waveIndex: 2 },
      ]),
    );
    expect(result.ok).toBe(true);
  });
});

describe("structural rejections", () => {
  it("rejects empty dag", () => {
    const result = compileStaticWaveDag(brownfieldFix([]));
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.issues[0]?.code).toBe("empty_dag");
  });

  it("rejects duplicate node ids", () => {
    const result = compileStaticWaveDag(
      brownfieldFix([
        { nodeId: "a", title: "A", dependsOn: [], ownsPaths: ["src/a.ts"] },
        { nodeId: "a", title: "A2", dependsOn: [], ownsPaths: ["src/a2.ts"] },
      ]),
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.issues.some((i) => i.code === "duplicate_node_id")).toBe(true);
  });

  it("rejects unknown dependencies", () => {
    const result = compileStaticWaveDag(
      brownfieldFix([{ nodeId: "a", title: "A", dependsOn: ["ghost"], ownsPaths: ["src/a.ts"] }]),
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.issues.some((i) => i.code === "unknown_dependency")).toBe(true);
  });

  it("reports exact stuck node ids on cycle", () => {
    const result = compileStaticWaveDag(
      brownfieldFix([
        { nodeId: "a", title: "A", dependsOn: ["b"], ownsPaths: ["src/a.ts"] },
        { nodeId: "b", title: "B", dependsOn: ["a"], ownsPaths: ["src/b.ts"] },
        { nodeId: "c", title: "C", dependsOn: [], ownsPaths: ["src/c.ts"] },
      ]),
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    const cycle = result.issues.find((i) => i.code === "dependency_cycle");
    expect(cycle).toBeDefined();
    expect(cycle?.nodeIds).toEqual(["a", "b"]);
  });

  it("rejects explicit same-wave and backwards dependencies without reshuffling", () => {
    const sameWave = compileStaticWaveDag(
      brownfieldFix([
        { nodeId: "a", title: "A", dependsOn: [], ownsPaths: ["src/a.ts"], waveIndex: 1 },
        { nodeId: "b", title: "B", dependsOn: ["a"], ownsPaths: ["src/b.ts"], waveIndex: 1 },
      ]),
    );
    expect(sameWave.ok).toBe(false);
    if (!sameWave.ok) {
      expect(sameWave.issues.some((i) => i.code === "invalid_wave_dependency")).toBe(true);
    }
    const backwards = compileStaticWaveDag(
      brownfieldFix([
        { nodeId: "a", title: "A", dependsOn: [], ownsPaths: ["src/a.ts"], waveIndex: 2 },
        { nodeId: "b", title: "B", dependsOn: ["a"], ownsPaths: ["src/b.ts"], waveIndex: 1 },
      ]),
    );
    expect(backwards.ok).toBe(false);
    if (!backwards.ok) {
      expect(backwards.issues.some((i) => i.code === "invalid_wave_dependency")).toBe(true);
    }
  });
});

describe("tracer enforcement", () => {
  it("requires brownfield feature tracer in wave 1", () => {
    const missing = compileStaticWaveDag({
      routeKind: "feature",
      projectMode: "brownfield",
      nodes: [{ nodeId: "a", title: "A", dependsOn: [], ownsPaths: ["src/a.ts"] }],
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.issues.some((i) => i.code === "missing_wave_tracer")).toBe(true);
    }
    const lateTracer = compileStaticWaveDag({
      routeKind: "feature",
      projectMode: "brownfield",
      nodes: [
        { nodeId: "a", title: "A", dependsOn: [], ownsPaths: ["src/a.ts"] },
        { nodeId: "b", title: "B", dependsOn: ["a"], ownsPaths: ["src/b.ts"], tracer: true },
      ],
    });
    expect(lateTracer.ok).toBe(false);
    if (!lateTracer.ok) {
      expect(lateTracer.issues.some((i) => i.code === "missing_wave_tracer")).toBe(true);
    }
    const ok = compileStaticWaveDag({
      routeKind: "feature",
      projectMode: "brownfield",
      nodes: [{ nodeId: "a", title: "A", dependsOn: [], ownsPaths: ["src/a.ts"], tracer: true }],
    });
    expect(ok.ok).toBe(true);
  });

  it("requires greenfield feature tracer in wave 0", () => {
    const missing = compileStaticWaveDag({
      routeKind: "feature",
      projectMode: "greenfield",
      nodes: [{ nodeId: "a", title: "A", dependsOn: [], ownsPaths: ["src/a.ts"], waveIndex: 0 }],
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.issues.some((i) => i.code === "missing_wave_tracer")).toBe(true);
    }
    const ok = compileStaticWaveDag({
      routeKind: "feature",
      projectMode: "greenfield",
      nodes: [
        { nodeId: "a", title: "A", dependsOn: [], ownsPaths: ["src/a.ts"], waveIndex: 0, tracer: true },
      ],
    });
    expect(ok.ok).toBe(true);
  });

  it("allows single-node fast runs without a tracer", () => {
    expect(
      compileStaticWaveDag(brownfieldFix([{ nodeId: "a", title: "A", dependsOn: [], ownsPaths: ["src/a.ts"] }])).ok,
    ).toBe(true);
    expect(
      compileStaticWaveDag({
        routeKind: "docs",
        projectMode: "brownfield",
        nodes: [{ nodeId: "a", title: "A", dependsOn: [], ownsPaths: ["docs/a.md"] }],
      }).ok,
    ).toBe(true);
    expect(
      compileStaticWaveDag({
        routeKind: "research",
        projectMode: "brownfield",
        nodes: [{ nodeId: "a", title: "A", dependsOn: [], ownsPaths: [] }],
      }).ok,
    ).toBe(true);
  });
});

describe("path overlap and mechanical exemptions", () => {
  it("does not flag src/a vs src/ab", () => {
    const result = compileStaticWaveDag(
      brownfieldFix([
        { nodeId: "a", title: "A", dependsOn: [], ownsPaths: ["src/a"] },
        { nodeId: "b", title: "B", dependsOn: [], ownsPaths: ["src/ab"] },
      ]),
    );
    expect(result.ok).toBe(true);
  });

  it("flags src/a vs src/a/file.ts in the same wave", () => {
    const result = compileStaticWaveDag(
      brownfieldFix([
        { nodeId: "a", title: "A", dependsOn: [], ownsPaths: ["src/a"] },
        { nodeId: "b", title: "B", dependsOn: [], ownsPaths: ["src/a/file.ts"] },
      ]),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((i) => i.code === "intra_wave_path_overlap")).toBe(true);
    }
  });

  it("flags case-folded cross-OS collisions", () => {
    const result = compileStaticWaveDag(
      brownfieldFix([
        { nodeId: "a", title: "A", dependsOn: [], ownsPaths: ["src/Foo/Bar.ts"] },
        { nodeId: "b", title: "B", dependsOn: [], ownsPaths: ["src/foo/bar.ts"] },
      ]),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((i) => i.code === "intra_wave_path_overlap")).toBe(true);
    }
  });

  it("flags related-path conflicts in the same wave", () => {
    const result = compileStaticWaveDag(
      brownfieldFix([
        { nodeId: "a", title: "A", dependsOn: [], ownsPaths: ["src/a/file.ts"] },
        {
          nodeId: "b",
          title: "B",
          dependsOn: [],
          ownsPaths: ["src/b.ts"],
          relatedPaths: ["src/a/file.ts"],
        },
      ]),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((i) => i.code === "intra_wave_related_conflict")).toBe(true);
    }
  });

  it("exempts shared mechanical files and records telemetry", () => {
    const readme = compileStaticWaveDag(
      brownfieldFix([
        { nodeId: "a", title: "A", dependsOn: [], ownsPaths: ["README.md"] },
        { nodeId: "b", title: "B", dependsOn: [], ownsPaths: ["README.md"] },
      ]),
    );
    expect(readme.ok).toBe(true);
    if (readme.ok) {
      expect(readme.telemetry.exemptedOverlaps.length).toBeGreaterThan(0);
    }
    const wiki = compileStaticWaveDag(
      brownfieldFix([
        { nodeId: "a", title: "A", dependsOn: [], ownsPaths: [".orchestrator/wiki/INDEX.md"] },
        { nodeId: "b", title: "B", dependsOn: [], ownsPaths: [".orchestrator/wiki/INDEX.md"] },
      ]),
    );
    expect(wiki.ok).toBe(true);
    if (wiki.ok) {
      expect(wiki.telemetry.exemptedOverlaps.length).toBeGreaterThan(0);
    }
  });
});

describe("spec promises and deterministic contract sha", () => {
  it("rejects uncovered spec promises", () => {
    const result = compileStaticWaveDag({
      routeKind: "fix",
      projectMode: "brownfield",
      specPromises: ["P1"],
      nodes: [{ nodeId: "a", title: "A", dependsOn: [], ownsPaths: ["src/a.ts"] }],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((i) => i.code === "uncovered_spec_promise")).toBe(true);
    }
  });

  it("passes when promises are covered", () => {
    const result = compileStaticWaveDag({
      routeKind: "fix",
      projectMode: "brownfield",
      specPromises: ["P1"],
      nodes: [
        { nodeId: "a", title: "A", dependsOn: [], ownsPaths: ["src/a.ts"], specPromiseIds: ["P1"] },
      ],
    });
    expect(result.ok).toBe(true);
  });

  it("produces identical sha regardless of input ordering", () => {
    const base = {
      routeKind: "fix" as const,
      projectMode: "brownfield" as const,
      nodes: [
        { nodeId: "a", title: "A", dependsOn: [], ownsPaths: ["src/a.ts"] },
        { nodeId: "b", title: "B", dependsOn: ["a"], ownsPaths: ["src/b.ts"] },
      ],
    };
    const first = compileStaticWaveDag(base);
    const second = compileStaticWaveDag({
      routeKind: "fix",
      projectMode: "brownfield",
      nodes: [base.nodes[1] as never, base.nodes[0] as never] as never,
    });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(first.contractRef.sha).toBe(second.contractRef.sha);
    }
  });
});

function pilotRunState(sha: string): DagRunStateSnapshot {
  return {
    runStatus: "active",
    contractRef: { version: 1, sha },
    waves: [
      { waveIndex: 1, status: "pending", pilotNodeId: "pilot", fanoutHeld: true, nodeIds: ["pilot", "sibling"] },
      { waveIndex: 2, status: "pending", pilotNodeId: "next", fanoutHeld: true, nodeIds: ["next"] },
    ],
    nodes: [
      { nodeId: "pilot", waveIndex: 1, status: "prepared", dependsOn: [], attemptCount: 0, closedContractSha: null },
      { nodeId: "sibling", waveIndex: 1, status: "prepared", dependsOn: [], attemptCount: 0, closedContractSha: null },
      { nodeId: "next", waveIndex: 2, status: "prepared", dependsOn: ["pilot"], attemptCount: 0, closedContractSha: null },
    ],
  };
}

describe("pilot-first and wave barrier", () => {
  it("holds siblings while fanout is held and releases after pilot file_closed", () => {
    const sha = "abc123";
    const state = pilotRunState(sha);
    const held = canAuthorizeNode(state, "sibling", sha);
    expect(held.allowed).toBe(false);
    expect(held.reasonCode).toBe("pilot_fanout_held");
    expect(canAuthorizeNode(state, "pilot", sha).allowed).toBe(true);
    const toAuth = computeNodeAndWaveTransition(state, { nodeId: "pilot", nextStatus: "authorized", contractSha: sha });
    expect(toAuth.ok).toBe(true);
    if (!toAuth.ok) {
      return;
    }
    const toClosed = computeNodeAndWaveTransition(toAuth.runState, {
      nodeId: "pilot",
      nextStatus: "file_closed",
      contractSha: sha,
    });
    expect(toClosed.ok).toBe(true);
    if (!toClosed.ok) {
      return;
    }
    const pilotWave = toClosed.runState.waves.find((w) => w.waveIndex === 1);
    expect(pilotWave?.fanoutHeld).toBe(false);
    expect(canAuthorizeNode(toClosed.runState, "sibling", sha).allowed).toBe(true);
  });

  it("holds wave 2 behind prior_wave_incomplete until wave 1 closes", () => {
    const sha = "abc123";
    const state = pilotRunState(sha);
    expect(canAuthorizeNode(state, "next", sha).reasonCode).toBe("prior_wave_incomplete");
    const authPilot = computeNodeAndWaveTransition(state, {
      nodeId: "pilot",
      nextStatus: "authorized",
      contractSha: sha,
    });
    expect(authPilot.ok).toBe(true);
    if (!authPilot.ok) {
      return;
    }
    const closePilot = computeNodeAndWaveTransition(authPilot.runState, {
      nodeId: "pilot",
      nextStatus: "file_closed",
      contractSha: sha,
    });
    expect(closePilot.ok).toBe(true);
    if (!closePilot.ok) {
      return;
    }
    expect(canAuthorizeNode(closePilot.runState, "next", sha).allowed).toBe(false);
    const authSibling = computeNodeAndWaveTransition(closePilot.runState, {
      nodeId: "sibling",
      nextStatus: "authorized",
      contractSha: sha,
    });
    expect(authSibling.ok).toBe(true);
    if (!authSibling.ok) {
      return;
    }
    const closeSibling = computeNodeAndWaveTransition(authSibling.runState, {
      nodeId: "sibling",
      nextStatus: "file_closed",
      contractSha: sha,
    });
    expect(closeSibling.ok).toBe(true);
    if (!closeSibling.ok) {
      return;
    }
    expect(canAuthorizeNode(closeSibling.runState, "next", sha).allowed).toBe(true);
  });

  it("keeps non-shifting retries in the original wave and blocks dependents", () => {
    const sha = "abc123";
    const state = pilotRunState(sha);
    const auth = computeNodeAndWaveTransition(state, {
      nodeId: "pilot",
      nextStatus: "authorized",
      contractSha: sha,
    });
    expect(auth.ok).toBe(true);
    if (!auth.ok) {
      return;
    }
    const rework = computeNodeAndWaveTransition(auth.runState, {
      nodeId: "pilot",
      nextStatus: "rework_required",
      contractSha: sha,
    });
    expect(rework.ok).toBe(true);
    if (!rework.ok) {
      return;
    }
    const node = rework.runState.nodes.find((n) => n.nodeId === "pilot");
    expect(node?.attemptCount).toBe(1);
    expect(node?.waveIndex).toBe(1);
    expect(canAuthorizeNode(rework.runState, "next", sha).allowed).toBe(false);
    expect(canAuthorizeNode(rework.runState, "pilot", sha).allowed).toBe(true);
  });

  it("flips runStatus to completed when the final wave closes", () => {
    const sha = "deadbeef";
    const state: DagRunStateSnapshot = {
      runStatus: "active",
      contractRef: { version: 1, sha },
      waves: [{ waveIndex: 1, status: "active", pilotNodeId: "only", fanoutHeld: false, nodeIds: ["only"] }],
      nodes: [
        { nodeId: "only", waveIndex: 1, status: "authorized", dependsOn: [], attemptCount: 0, closedContractSha: null },
      ],
    };
    const result = computeNodeAndWaveTransition(state, {
      nodeId: "only",
      nextStatus: "file_closed",
      contractSha: sha,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.runState.runStatus).toBe("completed");
    expect(result.telemetry.runStatus).toBe("completed");
  });
});
