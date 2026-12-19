import { describe, expect, it } from "vitest";
import {
  canReroute,
  evaluateReroute,
  EXECUTION_ROUTES,
  getExecutionRouteRule,
  isDocumentationPath,
  validateRouteFileMutations,
} from "@/src/modules/dag-engine";

describe("execution route metadata", () => {
  it("exposes all four routes in order", () => {
    expect(EXECUTION_ROUTES.map((r) => r.kind)).toEqual(["feature", "fix", "docs", "research"]);
  });

  it("defines feature pipeline with spec and TDD lock", () => {
    const rule = getExecutionRouteRule("feature");
    expect(rule.stages).toEqual([
      "discovery",
      "spec_adr",
      "wave_dag",
      "plan_critic",
      "tdd_lock",
      "wave_exec",
      "review_fanout",
      "merge_judge",
    ]);
    expect(rule.allowsCodeEdits).toBe(true);
    expect(rule.allowsAnyRepoWrites).toBe(true);
    expect(rule.requiresSpecAndTddLock).toBe(true);
    expect(rule.canEscalateToFeature).toBe(false);
  });

  it("defines fix pipeline with escalation allowed", () => {
    const rule = getExecutionRouteRule("fix");
    expect(rule.stages).toEqual(["code", "stage0_gates", "review_fanout", "merge_judge"]);
    expect(rule.allowsCodeEdits).toBe(true);
    expect(rule.allowsAnyRepoWrites).toBe(true);
    expect(rule.requiresSpecAndTddLock).toBe(false);
    expect(rule.canEscalateToFeature).toBe(true);
  });

  it("defines docs pipeline with code edits locked", () => {
    const rule = getExecutionRouteRule("docs");
    expect(rule.stages).toEqual(["markdown_edit", "path_verify", "review_fanout", "merge_judge"]);
    expect(rule.allowsCodeEdits).toBe(false);
    expect(rule.allowsAnyRepoWrites).toBe(true);
    expect(rule.requiresSpecAndTddLock).toBe(false);
    expect(rule.canEscalateToFeature).toBe(true);
  });

  it("defines research pipeline with zero writes", () => {
    const rule = getExecutionRouteRule("research");
    expect(rule.stages).toEqual(["grounding", "synthesis"]);
    expect(rule.allowsCodeEdits).toBe(false);
    expect(rule.allowsAnyRepoWrites).toBe(false);
    expect(rule.requiresSpecAndTddLock).toBe(false);
    expect(rule.canEscalateToFeature).toBe(true);
  });

  it("throws on unknown route kind", () => {
    expect(() => getExecutionRouteRule("unknown" as never)).toThrow();
  });
});

describe("isDocumentationPath", () => {
  it("accepts markdown and doc paths", () => {
    expect(isDocumentationPath("README.md")).toBe(true);
    expect(isDocumentationPath("CHANGELOG.md")).toBe(true);
    expect(isDocumentationPath("docs/guide.md")).toBe(true);
    expect(isDocumentationPath("docs/diagram.svg")).toBe(true);
    expect(isDocumentationPath(".orchestrator/wiki/INDEX.md")).toBe(true);
    expect(isDocumentationPath("packages/a/README.md")).toBe(true);
  });

  it("rejects code, config and non-repo-relative paths", () => {
    expect(isDocumentationPath("package.json")).toBe(false);
    expect(isDocumentationPath("src/index.ts")).toBe(false);
    expect(isDocumentationPath("docs/script.ts")).toBe(false);
    expect(isDocumentationPath("docs/app.js")).toBe(false);
    expect(isDocumentationPath("/abs/README.md")).toBe(false);
    expect(isDocumentationPath("../README.md")).toBe(false);
    expect(isDocumentationPath("docs\\a.md")).toBe(false);
  });
});

describe("validateRouteFileMutations", () => {
  it("allows code and docs on feature and fix", () => {
    expect(validateRouteFileMutations("feature", ["src/a.ts", "docs/guide.md"]).ok).toBe(true);
    expect(validateRouteFileMutations("fix", ["src/a.ts", "README.md"]).ok).toBe(true);
  });

  it("rejects invalid paths on feature and fix", () => {
    const featureBad = validateRouteFileMutations("feature", ["../evil.ts"]);
    expect(featureBad.ok).toBe(false);
    expect(featureBad.reasonCode).toBe("invalid_path");
    const fixBad = validateRouteFileMutations("fix", ["/abs/a.ts"]);
    expect(fixBad.ok).toBe(false);
    expect(fixBad.reasonCode).toBe("invalid_path");
  });

  it("allows docs-only paths on docs route", () => {
    const result = validateRouteFileMutations("docs", ["README.md", "docs/guide.md"]);
    expect(result.ok).toBe(true);
    expect(result.reasonCode).toBe("allowed");
  });

  it("fails closed with docs_non_doc_path", () => {
    const pkg = validateRouteFileMutations("docs", ["package.json"]);
    expect(pkg.ok).toBe(false);
    expect(pkg.reasonCode).toBe("docs_non_doc_path");
    expect(pkg.violatingPaths).toEqual(["package.json"]);
    const src = validateRouteFileMutations("docs", ["src/a.ts"]);
    expect(src.ok).toBe(false);
    expect(src.reasonCode).toBe("docs_non_doc_path");
  });

  it("allows empty list and fails closed on any research write", () => {
    expect(validateRouteFileMutations("research", []).ok).toBe(true);
    const readme = validateRouteFileMutations("research", ["README.md"]);
    expect(readme.ok).toBe(false);
    expect(readme.reasonCode).toBe("research_no_writes");
    expect(readme.violatingPaths).toEqual(["README.md"]);
    const code = validateRouteFileMutations("research", ["src/a.ts"]);
    expect(code.ok).toBe(false);
    expect(code.reasonCode).toBe("research_no_writes");
  });
});

describe("evaluateReroute", () => {
  it("permits fix/docs/research to feature on active run", () => {
    expect(evaluateReroute({ from: "fix", to: "feature", reason: " needs full spec ", currentStatus: "active" })).toEqual({
      ok: true,
      from: "fix",
      to: "feature",
      trimmedReason: "needs full spec",
      reasonCode: "reroute_allowed",
    });
    expect(evaluateReroute({ from: "docs", to: "feature", reason: "scope grew" }).ok).toBe(true);
    expect(evaluateReroute({ from: "research", to: "feature", reason: "validated idea" }).ok).toBe(true);
  });

  it("rejects feature downgrade, wrong target, self reroute, empty reason and terminal runs", () => {
    expect(evaluateReroute({ from: "feature", to: "fix", reason: "simpler" }).reasonCode).toBe(
      "feature_cannot_downgrade",
    );
    expect(evaluateReroute({ from: "fix", to: "docs", reason: "docs" }).reasonCode).toBe(
      "target_must_be_feature",
    );
    expect(evaluateReroute({ from: "fix", to: "fix", reason: "same" }).reasonCode).toBe("same_route");
    expect(evaluateReroute({ from: "fix", to: "feature", reason: "   " }).reasonCode).toBe(
      "empty_reason",
    );
    expect(
      evaluateReroute({ from: "fix", to: "feature", reason: "ok", currentStatus: "completed" }).reasonCode,
    ).toBe("run_terminal");
    expect(
      evaluateReroute({ from: "fix", to: "feature", reason: "ok", currentStatus: "failed" }).reasonCode,
    ).toBe("run_terminal");
    expect(
      evaluateReroute({ from: "fix", to: "feature", reason: "ok", currentStatus: "cancelled" }).reasonCode,
    ).toBe("run_terminal");
  });

  it("agrees with canReroute helper for escalation targets", () => {
    expect(canReroute("fix", "feature")).toBe(true);
    expect(canReroute("docs", "feature")).toBe(true);
    expect(canReroute("research", "feature")).toBe(true);
    expect(canReroute("feature", "fix")).toBe(false);
    expect(canReroute("fix", "fix")).toBe(false);
  });
});
