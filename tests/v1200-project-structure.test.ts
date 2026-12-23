import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import { buildStagePrompt, structureForAgents } from "@/src/modules/execution-pool";
import { createLearningLoopService, createProjectContextService } from "@/src/modules/execution-pool/server";
import { createRunWorkspaceOnHost, openReadingCopyOnHost, writeReviewChangeOnHost } from "@/src/modules/execution-pool/server/host";
import { inspectRepoGroundingOnHost } from "@/src/modules/pm-room/server/host";
import { readAiFactoryNotes } from "@/src/shared/ai-factory-notes";
import { pipeline } from "./fixtures/app-sdk";

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true, maxRetries: 5 })));
});
const temp = (): string => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "go-")));
  folders.push(folder);
  return folder;
};
const write = (root: string, file: string, content: string): void => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
};

const DESCRIPTION = [
  "---", "title: x", "---", "# Architecture: Structured Modules", "", "## Overview", "Long story. ".repeat(400), "",
  "## Current Baseline Layout", "- everything lies in `lib/`", "",
  "## Target Folder Structure (Structured Modules)", "```text", "src/", "├── modules/", "│   └── orders/", "│       └── models/", "## no heading", "```", "",
  "## Dependency Rules", "- ✅ `services` may import `models`", "- ❌ `models` importing `services`", "",
  "## Gradual Migration Policy", "- **New features:** go into `src/modules/`", "", "## Code Examples", "secret example", "",
].join("\n");
const of = (markdown: string, limit?: number): string => structureForAgents({ markdown, file: "A.md" }, limit)!;

describe("what an agent is told about the layout of a project", () => {
  it("is the rules themselves, not an overview of the target that stands before them", () => {
    const text = of(DESCRIPTION.replace("## Overview", "## Target Architecture\nLayers, one day.\n\n## Overview"));
    expect(text).toContain("❌ `models` importing `services`");
    expect(text).not.toContain("Layers, one day.");
  });

  it("is the rules, the folders new code goes into and the policy for old code, not the story around them", () => {
    const text = of(DESCRIPTION);
    expect(text.indexOf("Dependency Rules")).toBeLessThan(text.indexOf("Target Folder Structure"));
    for (const part of ["❌ `models` importing `services`", "│       └── models/", "## no heading", "**New features:**", "Whole description: A.md."]) expect(text).toContain(part);
    for (const other of ["Long story", "Baseline", "secret example", "title: x"]) expect(text).not.toContain(other);
  });

  it("is found in Russian too, and a short text comes whole", () => {
    const russian = "# А\n\n## Обзор\n" + "Слова. ".repeat(900) + "\n## Структура папок\n- `src/`\n\n## Правила зависимостей\n- ❌ `a` → `b`\n";
    expect(of(russian)).toMatch(/Правила зависимостей[\s\S]*❌ `a` → `b`[\s\S]*Структура папок/);
    expect(of("# Bot\n\nOne process.\n\n## Processes\n- server\n")).toContain("One process.");
    expect(structureForAgents(null)).toBeNull();
    expect(structureForAgents({ markdown: "---\na: b\n---\n", file: "A.md" })).toBeNull();
  });

  it("gets shorter from the deepest folders up and says so, and a long list of rules leaves room for folders", () => {
    const files = Array.from({ length: 120 }, (_, index) => "│   ├── file-" + String(index) + ".ts   # what it is for").join("\n");
    const long = "# A\n\n## Dependency Rules\n" + "- a rule of some length that has to be kept\n".repeat(200) +
      "\n## Folder Structure\n```\n├── src/\n" + files + "\n└── last-folder/\n```\n";
    const text = of(long);
    expect(text.length).toBeLessThanOrEqual(4000);
    expect(text).toContain("└── last-folder/");
    expect(text).not.toContain("file-7.ts");
    expect(text).toContain("Shortened here. Whole description: A.md.");
    expect(text.match(/```/g)).toHaveLength(2);
  });
});

describe("the settings and notes of AI Factory", () => {
  it("are read from where the project keeps them, and never from outside of it", () => {
    const root = temp();
    expect(readAiFactoryNotes(root)).toMatchObject({ config: null, architectureMarkdown: null });
    write(root, ".ai-factory/config.yaml", "language:\n  ui: ru\n  artifacts: 7\ngit:\n  base_branch: master\npaths:\n  architecture: docs/arch.md\n  roadmap: ../outside.md\n");
    write(root, "docs/arch.md", "moved\n");
    writeFileSync(join(dirname(root), "outside.md"), "");
    const { config, architectureMarkdown, roadmapMarkdown } = readAiFactoryNotes(root);
    expect(config).toMatchObject({ problem: null, chatLanguage: "ru", docsLanguage: null, baseBranch: "master" });
    expect(architectureMarkdown).toBe("moved\n");
    expect(roadmapMarkdown).toBeNull();
  });

  it.each([["a: [", "no valid YAML"], ["- one\n", "holds no settings"], ["", "holds no settings"]])("a file that cannot be used says so: %j", (text, problem) => {
    const root = temp();
    write(root, ".ai-factory/config.yaml", text);
    write(root, ".ai-factory/ARCHITECTURE.md", "usual place\n");
    const notes = readAiFactoryNotes(root);
    expect(notes.config?.problem).toContain(problem);
    expect(notes.architectureMarkdown).toBe("usual place\n");
  });

  it.skipIf(process.platform === "win32")("a link is not followed", () => {
    const root = temp();
    const other = temp();
    write(other, "secret.md", "not yours\n");
    mkdirSync(join(root, ".ai-factory"));
    symlinkSync(join(other, "secret.md"), join(root, ".ai-factory/ARCHITECTURE.md"));
    expect(readAiFactoryNotes(root).architectureMarkdown).toBeNull();
  });
});

describe("a project that keeps the description out of git", () => {
  /** The folder of the owner, and the copy a run works in. */
  async function ownCopy() {
    const root = temp();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "invented@example.invalid");
    git("config", "user.name", "Invented");
    write(root, ".gitignore", ".ai-factory/\n");
    write(root, "src/a.ts", "export const a = 1;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    write(root, ".ai-factory/ARCHITECTURE.md", DESCRIPTION);
    const copy = await createRunWorkspaceOnHost(
      { sourcePath: root, slug: "run-one", branchName: "feat/run-one", uncommittedChanges: "leave", taskText: "The request." }, { worktreesRoot: temp() });
    return { root, copy };
  }

  it("hands it to the copy of the run and to the folder of the reviewers", async () => {
    const { copy } = await ownCopy();
    const own = copy.workspacePath!;
    expect(existsSync(join(own, ".ai-factory"))).toBe(false);
    expect(readFileSync(join(own, ".graph-orchestrator/architecture.md"), "utf8")).toBe(DESCRIPTION);
    const { change } = await writeReviewChangeOnHost({ workspacePath: own, baseCommit: copy.baseCommit!, round: "r0" });
    const reading = await openReadingCopyOnHost({ workspacePath: own, tree: change!.tree });
    expect(readFileSync(join(reading.workspacePath!, ".graph-orchestrator/architecture.md"), "utf8")).toBe(DESCRIPTION);
    // It is no part of what the run delivers.
    expect(change!.files).toEqual([]);
  });

  it("reaches the task of planners, coders, fixers and reviewers", async () => {
    const { root, copy } = await ownCopy();
    const run = { ...pipeline({ workspaceRoot: copy.workspacePath, hostId: "h" }), runWorkspace: { mode: "own", sourcePath: root } } as HandoffPipelineRecord;
    const learningLoop = createLearningLoopService({
      memoryHub: { listDeadEnds: () => [] }, distiller: {},
      pmHost: { inspectRepoGrounding: (input: { workspaceRoot: string }) => inspectRepoGroundingOnHost({ maxFiles: 50, astGrepCandidates: [], disableAstGrep: true, workspaceRoot: input.workspaceRoot }) },
    } as unknown as Parameters<typeof createLearningLoopService>[0]);
    const { structure } = await createProjectContextService({
      readOwnerRules: () => ({ rules: [], takenBack: [] }),
      readPassport: () => Promise.reject(new Error("offline")), readWarmup: learningLoop.readProjectWarmup, readDocsLanguage: () => Promise.reject(new Error("offline")), matchPlaybook: () => null, listTaste: () => [],
    }).read(run);
    expect(structure).toContain("❌ `models` importing `services`");
    const told = (stage: Parameters<typeof buildStagePrompt>[0], workType: "backend" | "content-post" = "backend") =>
      buildStagePrompt(stage, { ...run, workType }, { projectStructure: structure! });
    for (const stage of ["spec_architect", "plan_critic", "wave_exec", "fixer", "review_fanout"] as const) {
      expect(told(stage), stage).toContain("❌ `models` importing `services`");
      expect(told(stage), stage).toContain("Whole description: .graph-orchestrator/architecture.md.");
    }
    expect(told("merge_judge")).not.toContain("importing `services`");
    expect(told("wave_exec", "content-post")).not.toContain("importing `services`");
  });
});
