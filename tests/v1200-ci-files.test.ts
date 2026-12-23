import { expect, it } from "vitest";
import { classifyRepoPath, riskTagsOfPaths } from "@/src/modules/execution-pool";

it.each([".github/workflows/test.yml", ".github/workflows/e2e.test.yaml", ".gitlab-ci.yml", "tests/.github/workflows/run.yml"])("%s is watched like a release, whatever it is called", (path) => {
  expect(classifyRepoPath(path)).toBe("code");
  expect(riskTagsOfPaths([path])).toContain("deploy/infra");
});

it("tests beside them stay tests", () => {
  expect(["tests/ci.test.ts", "e2e/login.spec.ts"].map(classifyRepoPath)).toEqual(["test", "test"]);
});
