import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import { buildStagePrompt, composeProjectContext, PROJECT_AIM_CHAR_LIMIT, PROJECT_CONTEXT_CHAR_LIMIT, projectAim } from "@/src/modules/execution-pool";
import { createLearningLoopService, createProjectContextService } from "@/src/modules/execution-pool/server";
import { createRunWorkspaceOnHost } from "@/src/modules/execution-pool/server/host";
import { createPmRoomService } from "@/src/modules/pm-room/server";
import { cardInMemory } from "./support/project-card";
import { pipeline } from "./fixtures/app-sdk";
import { inspectProjectRulesOnHost, inspectRepoGroundingOnHost, writePmPlanningArtifactsOnHost } from "@/src/modules/pm-room/server/host";

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 5 }); });
function folderWith(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "go-"));
  folders.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return root;
}
const OWN_PAGE = ".orchestrator/wiki/RULES.md";
const WRITTEN = { ".ai-factory/RULES.md": "- Prices are in cents.\n", ".ai-factory/rules/base.md": "- Errors carry a code.\n" };

const pmRoom = () => createPmRoomService({ projectCardService: cardInMemory(),
  settingsService: { getSettings: async () => ({ slopFreeZones: [] }), getCommonSettings: async () => ({ slopFreeZones: [] }), getProjectSettings: async () => ({ isOwn: false, changes: {}, carefulPaths: [] }) }, memoryHubService: { syncProjectWiki: async () => undefined },
  coreBridgeService: { kvGet: async () => null, kvSet: async () => undefined, publishRealtime: () => undefined },
  callHost: {
    inspectRepoGrounding: inspectRepoGroundingOnHost, inspectProjectRules: inspectProjectRulesOnHost,
    writePmPlanningArtifacts: async (input: Parameters<typeof writePmPlanningArtifactsOnHost>[0]) => writePmPlanningArtifactsOnHost(input),
  },
} as never);

describe("the setup and the rules of a project", () => {
  it("hides a password that stands in the notes, for the hub and for the copy of a run", async () => {
    const secret = "hunter2-" + "invented";
    const files = [".ai-factory/RULES.md", ".ai-factory/rules/base.md", ".ai-factory/DESCRIPTION.md", ".ai-factory/ARCHITECTURE.md"];
    const root = folderWith(Object.fromEntries(files.map((file) => [file, "# Notes\nDB_PASSWORD=" + secret + "\n"])));
    const seen = JSON.stringify(await inspectRepoGroundingOnHost({ workspaceRoot: root, maxFiles: 50, astGrepCandidates: [], disableAstGrep: true }));
    expect(seen).toContain("# Notes");
    expect(seen).not.toContain(secret);
  });

  it("leaves every No-Go in the task, however long the rules and the goal are", () => {
    const noGos = Array.from({ length: 10 }, (_, index) => "Never do thing number " + String(index) + " to the shop");
    const projectContextSummary = composeProjectContext({ rules: [{ file: "R.md", markdown: "- A rule that is quite long.\n".repeat(200) }], aim: projectAim("A shop", noGos, "P.md"), sections: [] })!;
    const run = { ...pipeline(), goal: "g".repeat(12_000), stage: "review_fanout" } as HandoffPipelineRecord;
    const prompt = buildStagePrompt("review_fanout", run, { criticKind: "code-critic", projectContextSummary });
    for (const noGo of noGos) expect(prompt).toContain(noGo);
  });

  it("writes its own page only where AI Factory has none", async () => {
    const setUp = async (root: string) => (await pmRoom().onboardProject({ projectId: "p", workspaceRoot: root, hostId: "h", primaryGoal: "g" })).writtenFiles;
    expect(await setUp(folderWith(WRITTEN))).not.toContain(OWN_PAGE);
    expect(await setUp(folderWith({ "a.ts": "" }))).toContain(OWN_PAGE);
    const moved = folderWith({ ".ai-factory/config.yaml": "paths:\n  rules_file: docs/rules.md\n", "docs/rules.md": "- Mine.\n" });
    expect(await setUp(moved)).not.toContain(OWN_PAGE);
  });
});

/** What an agent of a run in its own copy is told, with the notes only in the folder of the owner. */
async function toldInACopy(notes: Record<string, string>, noGos: string[] = []) {
  const root = folderWith({ ".gitignore": ".ai-factory/\n.orchestrator/\n", "a.ts": "1\n", ...notes });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: root });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "start");
  const copy = await createRunWorkspaceOnHost(
    { sourcePath: root, slug: "run-one", branchName: "feat/run-one", uncommittedChanges: "leave" }, { worktreesRoot: folderWith({}) });
  const learningLoop = createLearningLoopService({
    memoryHub: { listDeadEnds: () => [{ symptom: "s".repeat(150), failedApproach: "f", avoidanceRule: "Never again." }] }, distiller: {},
    pmHost: { inspectRepoGrounding: ({ workspaceRoot }: { workspaceRoot: string }) => inspectRepoGroundingOnHost({ workspaceRoot, maxFiles: 50, astGrepCandidates: [], disableAstGrep: true }) },
  } as never);
  const run = { projectId: "p", hostId: "h", goal: "g", parentThreadId: null, workspaceRoot: copy.workspacePath, runWorkspace: { mode: "own", sourcePath: root } } as unknown as HandoffPipelineRecord;
  const { summary } = await createProjectContextService({
    readOwnerRules: () => ({ rules: [], takenBack: [] }),
    readPassport: async () => ({ connected: true, mode: "brownfield", detectedStacks: [], productSummary: "Sells tickets.", noGos, card: null, wikiPaths: { productMap: ".orchestrator/wiki/PRODUCT-MAP.md" } }) as never,
    readWarmup: learningLoop.readProjectWarmup, readDocsLanguage: async () => "Write documents in Russian.", matchPlaybook: () => null, listTaste: () => [],
  }).read(run);
  return { summary: summary!, workspace: copy.workspacePath! };
}

describe("the rules agents are told", () => {
  it("are those AI Factory keeps, also when git does not know them, and lie in the copy in full", async () => {
    const { summary, workspace } = await toldInACopy({ ...WRITTEN, [OWN_PAGE]: "- A lesson the owner took.\n" });
    expect(summary.indexOf("Prices are in cents.")).toBeLessThan(summary.indexOf("Errors carry a code."));
    expect(summary).toContain("Project Standing Rules (.ai-factory/RULES.md):");
    expect(summary).toContain("A lesson the owner took.");
    expect(summary).toContain("Write documents in Russian.");
    expect(existsSync(path.join(workspace, ".ai-factory"))).toBe(false);
    const whole = readFileSync(path.join(workspace, ".graph-orchestrator/rules.md"), "utf8");
    for (const text of ["Prices are in cents.", "Errors carry a code.", "A lesson the owner took."]) expect(whole).toContain(text);
  });

  it("never push out the goal and the No-Gos, and name where their rest is", async () => {
    const long = Array.from({ length: 80 }, (_, index) => `- Rule ${index} ` + "x".repeat(60)).join("\n");
    const { summary, workspace } = await toldInACopy({ ...WRITTEN, ".ai-factory/RULES.md": long }, ["Never sell twice."]);
    expect(summary).toContain("(The rest of the rules is in .graph-orchestrator/rules.md.)");
    expect(summary).toContain("Product: Sells tickets.\nNo-Gos: Never sell twice.");
    expect(summary).toContain("Not shown for lack of room: known dead ends, mode and stacks.");
    expect(readFileSync(path.join(workspace, ".graph-orchestrator/rules.md"), "utf8")).toContain("- Rule 79 ");
  });

  it("names every file whose rules are not all shown", () => {
    const context = composeProjectContext({ rules: [{ file: "A.md", markdown: "- short" }, { file: "B.md", markdown: "- long\n" + "x".repeat(3000) }, { file: "C.md", markdown: "- last" }], sections: [] })!;
    expect(context).toBe("Project Standing Rules (A.md):\n- short\n\nProject Standing Rules (B.md):\n- long\n(The rest of the rules is in B.md and C.md.)");
    expect(context.length).toBeLessThanOrEqual(PROJECT_CONTEXT_CHAR_LIMIT);
  });

  it("keeps each No-Go whole and says how many more there are", () => {
    const noGos = Array.from({ length: 40 }, (_, index) => `Never do thing number ${index} in this project`);
    const aim = projectAim("Sells tickets.", noGos, "MAP.md")!;
    expect(aim.length).toBeLessThanOrEqual(PROJECT_AIM_CHAR_LIMIT);
    expect(aim).toMatch(/number (\d+) in this project \(\d+ more in MAP\.md\)$/);
  });
});
