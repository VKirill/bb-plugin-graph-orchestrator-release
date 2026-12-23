// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { pmOnboardProjectInputSchema } from "@/src/contracts/pm-schemas";
import { PROJECT_ALIGN_PROMPT, PROJECT_AUDIT_PROMPT, PROJECT_CONNECT_PROMPT } from "@/src/modules/pm-room/ui";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

const SKILL = "skills/graph-project-setup";
const AIF = SKILL + "/references/aif";
const text = (file: string): string => readFileSync(file, "utf8").replaceAll("\r\n", "\n");

describe("the skill that sets a project up", () => {
  it("carries the skills of AI Factory exactly as they were taken", () => {
    const { files } = JSON.parse(text(AIF + "/origin.json")) as { files: Record<string, string> };
    const there = readdirSync(AIF, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
      .map((entry) => relative(AIF, join(entry.parentPath, entry.name)).split(sep).join("/")).filter((file) => file.includes("/")).sort();
    expect(there).toEqual(Object.keys(files).sort());
    for (const [file, hash] of Object.entries(files)) expect(createHash("sha256").update(text(AIF + "/" + file)).digest("hex"), file).toBe(hash);
    expect(text(AIF + "/NOTICE.md")).toContain("MIT");
  });

  it("leads only to what exists: its files, the tools of the plugin and their fields", () => {
    const skill = text(SKILL + "/SKILL.md");
    expect(skill).toMatch(/^---\nname: graph-project-setup\ndescription: .{80,}\n---\n/);
    for (const file of ["aif", "aif-architecture"]) expect(skill).toContain("references/aif/" + file + "/SKILL.md");
    for (const [file] of skill.matchAll(/SETUP-[A-Z]+\.md/g)) expect(existsSync(AIF + "/aif/references/" + file), file).toBe(true);
    const code = [text("src/modules/pm-room/server/handlers/pm-tools.ts"), text("src/modules/execution-pool/server/handlers/handoff-tools.ts")].join("\n");
    expect(skill).toContain("`AskUserQuestion`");
    for (const [tool] of skill.matchAll(/graph_orchestrator_\w+/g)) expect(code, tool).toContain('"' + tool + '"');
    for (const field of ["architecture", "preview"] as const) expect(pmOnboardProjectInputSchema.shape[field], field).toBeDefined();
    expect(readdirSync("skills").filter((name) => existsSync("skills/" + name + "/SKILL.md"))).toEqual(["graph-project-setup"]);
  });

  it("is what every setup button asks for, and the owner answers by pressing before anything is written", () => {
    for (const prompt of [PROJECT_CONNECT_PROMPT, PROJECT_AUDIT_PROMPT, PROJECT_ALIGN_PROMPT]) {
      expect(prompt).toContain("graph-project-setup");
      expect(prompt).toMatch(/карточк/);
      expect(prompt).not.toMatch(/«да»/);
    }
  });
});
