// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { pmGetProjectPassportOutputSchema, pmOnboardProjectInputSchema } from "@/src/contracts/pm-schemas";
import { asDraft, asParts, CARD_SEARCH_PROMPT, NEXT_STEP_PROMPT, PROJECT_ALIGN_PROMPT, PROJECT_AUDIT_PROMPT, PROJECT_CONNECT_PROMPT, SETUP_STEP_PROMPTS } from "@/src/modules/pm-room/ui";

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
    const passport = pmGetProjectPassportOutputSchema.shape;
    for (const [, field] of skill.matchAll(/`(?:passport\.)?(readiness|structure|hasLayoutRules|carefulPaths|hasAgentsFile|setupAside)`/g)) expect(Object.keys(passport), field).toContain(field);
    for (const [tool] of skill.matchAll(/graph_orchestrator_\w+/g)) expect(code, tool).toContain('"' + tool + '"');
    for (const field of ["architecture", "preview", "carefulPlaces"] as const) expect(pmOnboardProjectInputSchema.shape[field], field).toBeDefined();
    expect(readdirSync("skills").filter((name) => existsSync("skills/" + name + "/SKILL.md"))).toEqual(["graph-project-setup"]);
  });

  it("puts nothing on a card that only a programmer or a form would say", () => {
    const cards = text(SKILL + "/SKILL.md").split("## The cards")[1]!.split("\n## ")[0]!;
    // The words the owner reads: what stands in quotes, and the column that says what an option means.
    const said = [...cards.matchAll(/«[^»]+»/g)].map(([words]) => words).concat(cards.split("\n").filter((line) => line.trim().startsWith("| ")).slice(1).map((line) => line.split("|").slice(2).join(" ")));
    expect(said.length).toBeGreaterThan(20);
    expect(said.filter((words) => /цел[ьи]|запрет|требован|архитектур|модул|слой|слоя|паттерн|стек|фреймворк|репозитор|бэкенд/i.test(words))).toEqual([]);
    // The four patterns are those of AI Factory, by their names there.
    const patterns = text(AIF + "/aif-architecture/SKILL.md");
    for (const [, name] of cards.matchAll(/^\s*\| (Layered|Structured Modules|Explicit Architecture|Microservices) \|/gm)) expect(patterns).toContain(name);
    expect(cards.match(/^\s*\| (?:Layered|Structured Modules|Explicit Architecture|Microservices) \|/gm)).toHaveLength(4);
    for (const prompt of [PROJECT_CONNECT_PROMPT, PROJECT_AUDIT_PROMPT]) expect(prompt).not.toMatch(/цель|запрет/i);
  });

  it("is what every setup button asks for, and the owner answers by pressing before anything is written", () => {
    for (const prompt of [PROJECT_CONNECT_PROMPT, PROJECT_AUDIT_PROMPT, PROJECT_ALIGN_PROMPT, NEXT_STEP_PROMPT, ...Object.values(SETUP_STEP_PROMPTS)]) {
      // A pill of BB, not a name in the text: only so every model loads the skill in its own way.
      const { text, mentions } = asDraft(prompt);
      expect(mentions).toEqual([{ kind: "command", trigger: "/", name: "graph-project-setup", source: "skill", origin: "user", argumentHint: null, label: "graph-project-setup", from: 0, to: 20 }]);
      expect(text.slice(0, 21)).toBe("/graph-project-setup ");
      expect(asParts(prompt)).toEqual([mentions[0], prompt.slice(20)]);
      expect(prompt.slice(1)).not.toContain("/graph-project-setup");
      expect(prompt).toMatch(/карточк/);
      expect(prompt).not.toMatch(/«да»/);
    }
    expect([asDraft(CARD_SEARCH_PROMPT), asParts(CARD_SEARCH_PROMPT)]).toEqual([{ text: CARD_SEARCH_PROMPT, mentions: [] }, CARD_SEARCH_PROMPT]);
  });
});
