import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveProjectMode } from "@/src/modules/pm-room";
import { inspectRepoGroundingOnHost } from "@/src/modules/pm-room/server/host";

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 5 }); });

async function lookAt(files: readonly string[]) {
  const root = mkdtempSync(path.join(os.tmpdir(), "go-"));
  folders.push(root);
  for (const file of files) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "x\n");
  }
  const inspection = await inspectRepoGroundingOnHost({ workspaceRoot: root, maxFiles: 500, astGrepCandidates: [], disableAstGrep: true });
  return { mode: resolveProjectMode(inspection), stacks: inspection.detectedStacks };
}

describe("a project that exists is not taken for a new one", () => {
  it.each([
    ["PHP", ["index.php"], "php"], ["HTML only", ["index.html", "img/logo.png"], "html"], ["Vue only", ["src/App.vue"], "vue"],
    ["Roblox with Luau", ["game/src/server.luau", "game/default.project.json"], "luau"], ["Roblox by its map alone", ["place.rbxl"], null],
    ["Godot", ["project.godot", "scenes/main.tscn"], "godot"], ["Swift", ["Sources/App.swift"], "swift"], ["C#", ["Game/Player.cs"], "csharp"],
    ["Kotlin", ["app/src/Main.kt"], "kotlin"], ["shell", ["deploy.sh"], null], ["a language nobody thought of", ["main.nim"], null],
  ])("%s", async (_name, files, stack) => {
    const { mode, stacks } = await lookAt(["README.md", ...files]);
    expect(mode).toBe("brownfield");
    if (stack !== null) expect(stacks).toContain(stack);
  });

  it.each([
    ["an empty folder", []], ["a brief with pictures", ["README.md", "brief.docx", "mood/one.jpg", "prices.xlsx"]],
    ["the notes of this plugin and of AI Factory", [".orchestrator/checks.json", ".ai-factory/x.py", ".agents/skills/a/run.sh", "AGENTS.md", "LICENSE"]],
    ["settings before the first code", ["package.json", ".gitignore", "tsconfig.json"]],
  ])("%s is new", async (_name, files) => {
    expect((await lookAt(files)).mode).toBe("greenfield");
  });
});
