import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { InspectRepoGroundingHostOutput, PmGetProjectPassportOutput, PmOnboardProjectOutput, ProjectNotes } from "@/src/contracts/pm-schemas";
import { checkArchitectureOnHost, createRunWorkspaceOnHost } from "@/src/modules/execution-pool/server/host";
import { createLearningLoopService } from "@/src/modules/execution-pool/server";
import { notesOnlyAbove, notesThatHold } from "@/src/modules/pm-room";
import { inspectRepoGroundingOnHost } from "@/src/modules/pm-room/server/host";
import { rulesThatHold } from "@/src/shared/notes-that-hold";
import { repositoryWith } from "./support/projects";
import { copyReady } from "./support/ready-copy";
import { wholePlugin } from "./support/whole-plugin";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
function temp(): string {
  const folder = realpathSync.native(mkdtempSync(path.join(tmpdir(), "go-")));
  cleanups.push(() => rm(folder, { recursive: true, force: true, maxRetries: 5 }));
  return folder;
}
const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
function write(root: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
}

const NOTHING: ProjectNotes = {
  productMapMarkdown: null, architectureMarkdown: null, adrFiles: [], roadmapMarkdown: null, ideasMarkdown: null, rulesMarkdown: null, aiFactoryDescriptionMarkdown: null,
  aiFactoryArchitectureMarkdown: null, aiFactoryRoadmapMarkdown: null, aiFactoryConfig: null, aiFactoryRules: [], architectureRulesText: null, forOwner: null,
};
const WORDS = { goal: "Продавать курсы.", noGos: ["Не менять цены."], architecture: "По темам." };
const TOP: ProjectNotes = {
  ...NOTHING, productMapMarkdown: "top goal", aiFactoryArchitectureMarkdown: "top layout", roadmapMarkdown: "top plan", ideasMarkdown: "top ideas", rulesMarkdown: "- top page",
  aiFactoryRules: [{ file: "docs/rules.md", markdown: "- top rule" }], forOwner: WORDS, adrFiles: [{ relPath: "docs/adr/1.md", content: "# One" }], adrCount: 7,
};

describe("which notes hold in a folder inside a repository", () => {
  const look = (own: Partial<ProjectNotes>, notes: ProjectNotes | null = TOP): InspectRepoGroundingHostOutput => ({
    canonicalWorkspaceRoot: "/shop/apps/bot", section: { folder: "/shop/apps/bot", top: "/shop" }, hasSourceFiles: true, hasPackageOrBuildManifest: true, detectedStacks: [], entryPoints: [], symbols: [],
    astGrepAvailable: false, inspectedFileCount: 1, inFlightMarkdown: null, packageJsonRaw: null, hasAgentsFile: false, repositoriesInside: [], ...NOTHING, ...own,
    above: notes === null ? null : { folder: "/shop", way: "../../", notes },
  });
  const UP = "../../";

  it.each<[string, Partial<ProjectNotes>, object, object]>([
    ["everything from the top while it has nothing", {},
      { productMapMarkdown: "top goal", aiFactoryArchitectureMarkdown: "top layout", roadmapMarkdown: "top plan", ideasMarkdown: "top ideas", forOwner: WORDS, adrCount: 7, inheritedFrom: "/shop" },
      { goal: UP, layout: UP, plan: UP, ideas: UP }],
    // A page with the other's goal beside it would say something nobody wrote.
    ["its own goal, whichever of the two pages holds it", { aiFactoryDescriptionMarkdown: "own goal" },
      { productMapMarkdown: null, aiFactoryDescriptionMarkdown: "own goal", forOwner: null, aiFactoryArchitectureMarkdown: "top layout" }, { goal: "", layout: UP, plan: UP, ideas: UP }],
    ["its own layout, and not the owner's words about the one at the top", { architectureMarkdown: "own layout" },
      { productMapMarkdown: "top goal", architectureMarkdown: "own layout", aiFactoryArchitectureMarkdown: null, forOwner: null }, { goal: UP, layout: "", plan: UP, ideas: UP }],
    ["its own list of ideas", { ideasMarkdown: "own ideas" }, { ideasMarkdown: "own ideas", roadmapMarkdown: "top plan" }, { goal: UP, layout: UP, plan: UP, ideas: "" }],
  ])("%s", (_name, own, held, origin) => {
    expect(notesThatHold(look(own))).toMatchObject({ ...held, origin });
  });

  it("a page nobody has begun belongs beside the goal that holds", () => {
    const without = { ...TOP, roadmapMarkdown: null, ideasMarkdown: null };
    expect(notesThatHold(look({}, without)).origin).toMatchObject({ plan: UP, ideas: UP });
    expect(notesThatHold(look({ productMapMarkdown: "own goal" }, without)).origin).toMatchObject({ plan: "", ideas: "" });
    expect(notesThatHold(look({}, null))).toMatchObject({ origin: { goal: "", layout: "", plan: "", ideas: "" }, inheritedFrom: null });
  });

  it("rules add up, those of the section first, each with the way to its file", () => {
    const own = { aiFactoryRules: [{ file: ".ai-factory/RULES.md", markdown: "- own rule" }], rulesMarkdown: null };
    expect(rulesThatHold(own, { way: UP, notes: TOP })).toEqual([
      { file: ".ai-factory/RULES.md", markdown: "- own rule" }, { file: "../../docs/rules.md", markdown: "- top rule" }, { file: "../../.orchestrator/wiki/RULES.md", markdown: "- top page" },
    ]);
    expect(rulesThatHold(own, null)).toHaveLength(1);
  });

  it.each<[Partial<ProjectNotes>, ProjectNotes | null, string | null]>([
    [{}, TOP, "/shop"], [{ productMapMarkdown: "own goal" }, TOP, null], [{}, NOTHING, null], [{}, null, null], [{}, { ...NOTHING, rulesMarkdown: "- a rule" }, "/shop"],
  ])("a setup would write beside other notes: %o", (own, above, folder) => {
    expect(notesOnlyAbove(look(own, above))).toBe(folder);
  });
});

const page = (title: string, body: string) => "# " + title + "\n\n" + body + "\n";
const TOP_NOTES = {
  ".orchestrator/wiki/PRODUCT-MAP.md": page("Courses", "Sells courses to beginners.\n\n## No-Gos\n\n- Never change prices without the owner"),
  ".ai-factory/ARCHITECTURE.md": page("Architecture: Structured Modules", "## Dependency Rules\n\nApps never import each other."),
  ".ai-factory/RULES.md": "- Prices are in cents.\n",
};
const CODE = { ".gitignore": ".orchestrator/\n.ai-factory/\n", "apps/bot/src/a.ts": "export const a = 1;\n", "apps/web/src/w.ts": "export const w = 1;\n" };

/** A repository with two programs. As in most projects git does not know the notes. */
function shop(notes: Record<string, string> = TOP_NOTES) {
  const root = temp();
  copyReady(root, repositoryWith, CODE);
  write(root, notes);
  return { root, bot: path.join(root, "apps", "bot") };
}

describe("a section inside a repository that is set up", () => {
  function connected(notes?: Record<string, string>) {
    const { root, bot } = shop(notes);
    const plugin = wholePlugin({ bot: { projectId: "P", folder: bot } });
    cleanups.push(plugin.close);
    return { root, bot, plugin, passport: async () => await plugin.tool("graph_orchestrator_pm_passport", { projectId: "P" }, "bot") as unknown as PmGetProjectPassportOutput };
  }

  it("counts as connected, and shows what holds there and where it is written", async () => {
    const { root, bot, passport } = connected();
    expect(await passport()).toMatchObject({
      connected: true, onboarded: true, workspaceRoot: bot, inheritedFrom: root, productSummary: "Sells courses to beginners.", noGos: ["Never change prices without the owner"],
      structure: { name: "Structured Modules", file: "../../.ai-factory/ARCHITECTURE.md" },
      wikiPaths: { productMap: "../../.orchestrator/wiki/PRODUCT-MAP.md", ideas: "../../.orchestrator/wiki/IDEAS.md" },
    });
    // The program checks the layout by the rules at the top, so the step of the setup that asks for them is done here too.
    expect((await passport()).hasLayoutRules).toBe(false);
    write(root, { ".orchestrator/architecture.json": JSON.stringify({ areas: [{ name: "all", files: ["**"], mayImport: [] }] }) });
    expect((await passport()).hasLayoutRules).toBe(true);
    write(bot, { ".orchestrator/wiki/PRODUCT-MAP.md": page("Bot", "Answers questions of students.") });
    expect(await passport()).toMatchObject({ productSummary: "Answers questions of students.", noGos: [], structure: { name: "Structured Modules" }, wikiPaths: { productMap: ".orchestrator/wiki/PRODUCT-MAP.md" } });
  });

  it("tells the agents of a run the goal, the rules and the layout", async () => {
    const { bot, plugin } = connected();
    write(bot, { ".ai-factory/RULES.md": "- Answer within a second.\n" });
    await plugin.rpc("handoffStartPipeline", { runId: "run", projectId: "P", routeKind: "research", workType: "research-docs", title: "Look", goal: "Look at src/a.ts.", parentThreadId: "bot" });
    const told = plugin.prompts.join("\n");
    for (const said of ["Sells courses to beginners.", "Never change prices without the owner", "Prices are in cents.", "../../.ai-factory/RULES.md"]) expect(told).toContain(said);
    expect(told).toContain("Wiki pointers: ../../.orchestrator/wiki/PRODUCT-MAP.md\\n");
    expect(told.indexOf("Answer within a second.")).toBeLessThan(told.indexOf("Prices are in cents."));
    expect(told.indexOf("Answer within a second.")).toBeGreaterThan(-1);

    // Research is not told the layout, a run that writes code is.
    const { structure } = await createLearningLoopService({
      memoryHub: { listDeadEnds: () => [] }, distiller: {},
      pmHost: { inspectRepoGrounding: ({ workspaceRoot }: { workspaceRoot: string }) => inspectRepoGroundingOnHost({ workspaceRoot, maxFiles: 9, astGrepCandidates: [], disableAstGrep: true }) },
    } as never).readProjectWarmup({ projectId: "P", hostId: "host", workspaceRoot: bot, runWorkspace: null } as never);
    expect(structure).toMatchObject({ file: "../../.ai-factory/ARCHITECTURE.md", markdown: expect.stringContaining("Apps never import each other.") as string });
  });

  it("gives a run with a copy of its own the same texts as files", async () => {
    const { root, bot } = shop();
    write(bot, { ".ai-factory/RULES.md": "- Answer within a second.\n" });
    const start = (sourcePath: string, slug: string) => createRunWorkspaceOnHost({ sourcePath, slug, branchName: "feat/" + slug, uncommittedChanges: "leave" }, { worktreesRoot: temp() });
    const textIn = (copy: { workspacePath: string | null }, file: string) => readFileSync(path.join(copy.workspacePath!, ".graph-orchestrator", file), "utf8");
    const copy = await start(bot, "run-bot");
    expect(copy).toMatchObject({ ok: true, error: null });
    expect(textIn(copy, "architecture.md")).toContain("Apps never import each other.");
    expect(textIn(copy, "rules.md")).toBe("<!-- .ai-factory/RULES.md -->\n- Answer within a second.\n\n<!-- ../../.ai-factory/RULES.md -->\n- Prices are in cents.\n");
    expect(textIn(await start(root, "run-top"), "rules.md")).toBe("<!-- .ai-factory/RULES.md -->\n- Prices are in cents.\n");
  });

  it("writes no second set of notes unless the owner wants one, and an idea goes on the page that holds", async () => {
    const { root, bot, plugin } = connected({ ...TOP_NOTES, "AGENTS.md": "# Rules\n" });
    // A code project is not set up without a check that can run.
    const checks = { checks: [{ name: "node", folder: ".", command: [process.execPath, "-e", "0"] }] };
    const setUp = (more: object) => plugin.tool("graph_orchestrator_pm_onboard", { projectId: "P", primaryGoal: "Answer students.", checks, ...more }, "bot") as unknown as Promise<PmOnboardProjectOutput>;
    const seen = await setUp({ preview: true });
    expect(seen).toMatchObject({ notesAbove: root, agentsFile: { state: "present" } });
    expect(seen.agentsFile.nextStep).toContain("It lies in " + root + " and holds here too, so write no second one.");
    await expect(setUp({})).rejects.toThrow("The notes in " + root + " hold in " + bot + " already");
    expect(await plugin.tool("graph_orchestrator_pm_save_idea", { projectId: "P", kind: "idea", title: "Gift cards" }, "bot")).toMatchObject({ relPath: "../../.orchestrator/wiki/IDEAS.md", totalCount: 1 });
    expect(await plugin.tool("graph_orchestrator_pm_save_idea", { projectId: "P", kind: "idea", title: "Reminders" }, "bot")).toMatchObject({ totalCount: 2 });
    expect(readFileSync(path.join(root, ".orchestrator/wiki/IDEAS.md"), "utf8")).toContain("Gift cards");
    expect(existsSync(path.join(bot, ".orchestrator"))).toBe(false);

    expect(await setUp({ ownNotes: true })).toMatchObject({ notesAbove: root, writtenFiles: expect.arrayContaining([".orchestrator/wiki/PRODUCT-MAP.md"]) as string[] });
    // From now on the section has notes of its own, and setting it up again asks nothing.
    expect(await setUp({})).toMatchObject({ notesAbove: null });
    await plugin.tool("graph_orchestrator_pm_save_idea", { projectId: "P", kind: "idea", title: "Voice answers" }, "bot");
    expect(readFileSync(path.join(bot, ".orchestrator/wiki/IDEAS.md"), "utf8")).toContain("Voice answers");
    expect(readFileSync(path.join(root, ".orchestrator/wiki/IDEAS.md"), "utf8")).not.toContain("Voice answers");
  });
});

it("the hub names the sections of a project that are set up, also those that follow the notes above them", async () => {
  const { root, bot } = shop();
  const [plain, described] = [temp(), shop({ ".ai-factory/DESCRIPTION.md": "Only a description.\n" }).root];
  const section = (id: string, name: string, folder: string, extra: object = {}) => ({ id, name, path: folder, hostId: "host", parentId: null, kind: "folder", ...extra });
  const plugin = wholePlugin({}, [
    section("g", "Курсы", root, { kind: "group" }), section("top", "Сайт", root, { parentId: "g" }), section("bot", "Бот", bot, { parentId: "top" }),
    section("plain", "Черновики", plain), section("described", "Описан", described), section("gone", "Удалён", path.join(plain, "gone")), section("other", "Ноутбук", root, { hostId: "", path: "" }),
  ]);
  cleanups.push(plugin.close);
  const list = () => plugin.rpc("pmListConnectedSections", { projectId: "P" });
  expect(await list()).toEqual([
    { name: "Курсы / Сайт", hostId: "host", folder: root }, { name: "Курсы / Сайт / Бот", hostId: "host", folder: bot },
  ]);
  plugin.state.isAway = true;
  expect(await list()).toEqual([]);
});

describe("the rules of the architecture in a section inside a repository", () => {
  const area = (name: string, folder: string) => ({ name, files: [folder + "/**"], mayImport: [] });
  const TOP_RULES = JSON.stringify({ areas: [area("bot", "apps/bot"), area("web", "apps/web")] });
  const OWN_RULES = JSON.stringify({ areas: [{ name: "code", files: ["src/**"], mayImport: [], mustNotUse: ["left-pad"] }] });

  /** What the check says about a change in the bot that imports from the other program and a package. */
  async function check(rules: { top?: string; own?: string; isCommitted?: boolean }) {
    const { root, bot } = shop({});
    const files = { ...(rules.top === undefined ? {} : { ".orchestrator/architecture.json": rules.top }), ...(rules.own === undefined ? {} : { "apps/bot/.orchestrator/architecture.json": rules.own }) };
    if (rules.isCommitted === true) { write(root, { ...files, ".gitignore": "" }); git(root, "add", "-A"); git(root, "commit", "-qm", "rules"); }
    const start = git(root, "rev-parse", "HEAD");
    const copy = path.join(temp(), "copy");
    git(root, "worktree", "add", "-q", copy);
    write(root, files);
    write(copy, { "apps/bot/src/a.ts": "import { w } from \"../../web/src/w\";\nimport pad from \"left-pad\";\nexport const a = w + pad;\n" });
    git(copy, "commit", "-qam", "change");
    return checkArchitectureOnHost({ workspacePath: path.join(copy, "apps", "bot"), sourcePath: bot, baseCommit: start });
  }

  it.each([[false], [true]])("are those at the top, and files are named from the folder agents work in (committed: %s)", async (isCommitted) => {
    const found = await check({ top: TOP_RULES, isCommitted });
    expect(found).toMatchObject({ state: "checked", countBefore: 0, addedCount: 1 });
    expect(found.added[0]).toEqual({ file: "src/a.ts", line: 1, imports: "../web/src/w.ts", rule: "bot must not import web; it may import no other area" });
  });

  it("are its own when it has some, whatever the top says", async () => {
    const found = await check({ top: TOP_RULES, own: OWN_RULES });
    expect(found.added).toEqual([{ file: "src/a.ts", line: 2, imports: "left-pad", rule: "code must not use left-pad" }]);
    expect(await check({ top: TOP_RULES, own: "{" })).toMatchObject({ state: "unreadable" });
    expect(await check({})).toMatchObject({ state: "none", problem: null });
  });
});
