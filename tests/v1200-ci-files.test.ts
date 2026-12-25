import { expect, it } from "vitest";
import { goesLiveOnPush, isWorkflowFile, WORKFLOW_FOLDER } from "@/src/modules/execution-pool";

it("recognizes workflow yaml files and detects deploy triggers on main while ignoring CI tests", () => {
  expect(WORKFLOW_FOLDER).toBe(".github/workflows");
  expect(isWorkflowFile("deploy.yml")).toBe(true);
  expect(isWorkflowFile("release.YAML")).toBe(true);
  expect(isWorkflowFile("README.md")).toBe(false);

  const deploy = "name: Deploy\non:\n  push:\n    branches: [main]\njobs:\n  ship:\n    steps:\n      - name: Upload\n        run: ./deploy.sh\n";
  const ciTest = "name: Tests\non: push\njobs:\n  test:\n    steps:\n      - name: Run unit tests\n        run: npm test\n";

  expect(goesLiveOnPush("deploy.yml", deploy, "main")).toBe(true);
  expect(goesLiveOnPush("test.yml", ciTest, "main")).toBe(false);
});
