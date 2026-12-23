import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { architectureRulesSchema } from "@/src/contracts/architecture-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { checkArchitectureOnHost } from "@/src/modules/execution-pool/server/host";
import { sectionSchema } from "@/src/contracts/section-schemas";
import { createPmRoomService, DEFAULT_ORCHESTRATOR_SETTINGS, type PmHostCaller } from "@/src/modules/pm-room/server";
import { inspectProjectRulesOnHost, inspectRepoGroundingOnHost, writePmPlanningArtifactsOnHost } from "@/src/modules/pm-room/server/host";
import { repositoryWith } from "./support/projects";
import { copyReady } from "./support/ready-copy";
import { cardInMemory } from "./support/project-card";

let root: string;
const write = (file: string, text: string): void => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
};
const read = (file: string): string => readFileSync(join(root, file), "utf8");
const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString();

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "go-")));
  copyReady(root, repositoryWith, { "src/models/a.ts": 'import { b } from "../services/b";\n', "src/services/b.ts": "export const b = 1;\n" });
});
afterEach(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));

const rules = architectureRulesSchema.parse({ areas: [{ name: "models", files: ["src/models/**"], mayImport: [] }, { name: "services", files: ["src/services/**"], mayImport: ["models"] }] });
const decision = (choice: string) => ({ choice, because: "Orders and billing change apart", cost: "One more folder per area", rejected: ["Microservices: one owner, one release"], reconsiderWhen: "A part has to be released on its own" });

/** What somebody else does while the setup looks at the imports. */
let checkMeanwhile = (): void => undefined;
afterEach(() => { checkMeanwhile = () => undefined; });

function setup() {
  const kvSet = vi.fn(async () => undefined);
  const card = cardInMemory();
  const service = createPmRoomService({ projectCardService: card,
    pmSqliteRepo: {} as never, codeIntelRepo: {} as never, nowFn: () => 1_700_000_000_000,
    memoryHubService: { syncProjectWiki: async () => ({}) } as never,
    settingsService: { getSettings: async () => DEFAULT_ORCHESTRATOR_SETTINGS, getCommonSettings: async () => DEFAULT_ORCHESTRATOR_SETTINGS, getProjectSettings: async () => ({ isOwn: false, changes: {}, carefulPaths: [] }) } as never,
    coreBridgeService: { kvSet, kvGet: async () => undefined, publishRealtime: () => undefined } as unknown as CoreBridgeService,
    callHost: { inspectRepoGrounding: inspectRepoGroundingOnHost, inspectProjectRules: inspectProjectRulesOnHost, writePmPlanningArtifacts: writePmPlanningArtifactsOnHost } as unknown as PmHostCaller,
    checkArchitecture: async (input) => { checkMeanwhile(); return checkArchitectureOnHost(input); },
    inspectCarefulPaths: () => Promise.reject(new Error("nobody named a careful path")),
  });
  const ask = (extra: object) => service.onboardProject({ projectId: "P", workspaceRoot: root, hostId: "h", primaryGoal: "Sell tickets", ...extra } as Parameters<typeof service.onboardProject>[0]);
  return { ask, kvSet, card };
}

describe("the architecture a project strives for", () => {
  it("is looked at first: nothing is written, and the rules say how many places break them today", async () => {
    const { ask, kvSet } = setup();
    const seen = await ask({ preview: true, architecture: { rules, decision: decision("Layered") } });
    expect(seen).toMatchObject({ preview: true, architecture: { state: "checked", count: 1, added: [{ file: "src/models/a.ts", rule: "models must not import services; it may import no other area" }] } });
    expect(seen.writtenFiles).toEqual(expect.arrayContaining([".orchestrator/architecture.json", ".orchestrator/wiki/DECISIONS/ADR-0001-architecture.md"]));
    expect(existsSync(join(root, ".orchestrator"))).toBe(false);
    expect(kvSet).not.toHaveBeenCalled();
  });

  it("is written with its reason, and a later choice replaces it without losing the first", async () => {
    const { ask } = setup();
    write(".ai-factory/ARCHITECTURE.md", "# Architecture: Layered Architecture\n");
    const first = await ask({ architecture: { rules, decision: decision("Layered") } });
    expect(first.passport.structure).toEqual({ name: "Layered Architecture", file: ".ai-factory/ARCHITECTURE.md" });
    expect(JSON.parse(read(".orchestrator/architecture.json"))).toEqual(rules);
    expect(await checkArchitectureOnHost({ workspacePath: root })).toMatchObject({ state: "checked", count: 1 });
    const record = read(".orchestrator/wiki/DECISIONS/ADR-0001-architecture.md");
    for (const part of ["- Status: accepted", "Layered", "Orders and billing change apart", "One more folder per area", "- Microservices: one owner", "A part has to be released"]) expect(record).toContain(part);

    await ask({ architecture: { rules, decision: decision("Structured Modules") } });
    expect(read(".orchestrator/wiki/DECISIONS/ADR-0001-architecture.md")).toContain("- Status: superseded by ADR-0002");
    expect(read(".orchestrator/wiki/DECISIONS/ADR-0002-architecture.md")).toContain("Structured Modules");
  });

  it.each([["a folder git has just begun with", true], ["a folder without git", false]])("is agreed before there is any code: %s", async (_name, hasGit) => {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
    mkdirSync(root);
    if (hasGit) git("init", "-q");
    const { ask } = setup();
    expect((await ask({ preview: true, architecture: { rules, decision: decision("Layered") } })).architecture).toMatchObject({ state: "none", count: 0 });
    expect((await ask({ architecture: { rules, decision: decision("Layered") } })).writtenFiles).toContain(".orchestrator/architecture.json");
  });

  it("can be looked at with its rules alone, but is written only with the decision", async () => {
    const { ask } = setup();
    const seen = await ask({ preview: true, architecture: { rules } });
    expect(seen.architecture).toMatchObject({ state: "checked", count: 1 });
    // The owner is told every file, also those that come with the consent.
    expect(seen.writtenFiles).toEqual(expect.arrayContaining([".orchestrator/wiki/DECISIONS/ADR-0001-architecture.md", ".orchestrator/for-owner.json"]));
    await expect(ask({ architecture: { rules } })).rejects.toThrow(/what the owner chose/);
    expect(existsSync(join(root, ".orchestrator"))).toBe(false);
  });

  it("leaves a page somebody wrote, and says so the same before and after the description is there", async () => {
    const { ask } = setup();
    const page = "# Architecture\n\nWritten by the owner.\n";
    write(".orchestrator/wiki/ARCHITECTURE.md", page);
    const input = { architecture: { rules, decision: decision("Layered") } };
    const promised = await ask({ preview: true, ...input });
    write(".ai-factory/ARCHITECTURE.md", "# Architecture: Layered\n");
    const done = await ask(input);
    for (const answer of [promised, done]) {
      expect(answer.keptFiles).toContain(".orchestrator/wiki/ARCHITECTURE.md");
      expect(answer.notApplied.join()).toContain("Offer to keep only a link to .ai-factory/ARCHITECTURE.md");
    }
    expect(read(".orchestrator/wiki/ARCHITECTURE.md")).toBe(page);
  });

  it.each([true, false])("does not undo a rule that somebody added meanwhile (rules were there: %s)", async (wereThere) => {
    if (wereThere) write(".orchestrator/architecture.json", JSON.stringify(rules));
    const { ask } = setup();
    const added = JSON.stringify({ areas: [...rules.areas, { name: "admin", files: ["src/admin/**"], mayImport: [] }] });
    checkMeanwhile = () => write(".orchestrator/architecture.json", added);
    await expect(ask({ architecture: { rules, decision: decision("Layered") } })).rejects.toThrow(/changed during the setup/);
    expect(read(".orchestrator/architecture.json")).toBe(added);
  });

  it("links to where AI Factory keeps its notes in this project", async () => {
    write(".ai-factory/config.yaml", "paths:\n  architecture: docs/structure.md\n  roadmap: docs/plan.md\n");
    write("docs/structure.md", "# Architecture: Layered\n");
    write("docs/plan.md", "## Milestones\n\n- [ ] Shop\n");
    const { passport } = await setup().ask({ architecture: { rules, decision: decision("Layered") }, initialMilestones: ["Blog"] });
    expect(passport.structure?.file).toBe("docs/structure.md");
    expect(passport.roadmapMilestones.map(({ title }) => title)).toEqual(["Shop", "Blog"]);
    expect(read(".orchestrator/wiki/ARCHITECTURE.md")).toContain("](../../docs/structure.md)");
    expect(read(".orchestrator/wiki/ROADMAP.md")).toContain("](../../docs/plan.md)");
    expect(read(".orchestrator/wiki/DECISIONS/ADR-0001-architecture.md")).toContain("](../../../docs/structure.md)");
  });

  it("keeps the words the owner agreed to, and a second setup replaces them", async () => {
    const { ask } = setup();
    const agreed = (goal: string, forAgents = "Never delete orders") => ({
      noGos: [{ text: "Не удалять заказы.", kind: "never", forAgents }], forOwner: { goal, architecture: "У каждого дела своя папка." },
    });
    expect((await ask({ preview: true, ...agreed("Продавать билеты.") })).writtenFiles).toContain(".orchestrator/for-owner.json");
    const { passport } = await ask(agreed("Продавать билеты."));
    expect(passport.forOwner).toEqual({ ...agreed("").forOwner, goal: "Продавать билеты.", noGos: agreed("").noGos });
    expect(passport.card).toMatchObject({ about: "Продавать билеты.", rules: [{ text: "Не удалять заказы.", detail: "Never delete orders", state: "holds", origin: { by: "setup", at: 1_700_000_000_000 } }] });
    expect((await ask(agreed("Продавать билеты и мерч."))).passport.forOwner?.goal).toBe("Продавать билеты и мерч.");
    expect((await ask({})).passport.forOwner?.goal).toBe("Продавать билеты и мерч.");
    // The product map is kept, so the owner must not read what it does not say.
    const refused = await ask(agreed("Не терять заказы.", "Never delete customers"));
    expect(refused.passport.forOwner?.goal).toBe("Продавать билеты и мерч.");
    expect(refused.passport.card?.rules.map(({ detail }) => detail)).toEqual(["Never delete orders"]);
    expect(refused.writtenFiles).not.toContain(".orchestrator/for-owner.json");
    expect(refused.notApplied).toEqual([expect.stringContaining("noGo: Never delete customers"), expect.stringContaining("forOwner: not written")]);
    write(".orchestrator/for-owner.json", "{ broken");
    expect((await ask({})).passport.forOwner).toBeNull();
  });

  it("writes the condition of a No-Go beside it, and no second copy into the rules", async () => {
    const { ask } = setup();
    const noGos = [{ text: "Менять цены", kind: "ask_first", forAgents: "Change src/prices.ts" }];
    const { passport } = await ask({ noGos, forOwner: { goal: "Продавать билеты.", architecture: "По темам." } });
    expect(passport.noGos).toEqual(["Only with the owner's yes: Change src/prices.ts"]);
    expect(passport.card!.rules).toHaveLength(1);
    expect(read(".orchestrator/wiki/RULES.md")).not.toContain("prices");
    // The kept page says the same to a second setup.
    expect((await ask({ noGos, forOwner: { goal: "Продавать билеты.", architecture: "По темам." } })).notApplied).toEqual(["primaryGoal: Sell tickets"].slice(1));
  });

  it("brings no rule back that the owner took off, also when only the layout was asked about", async () => {
    const { ask, card } = setup();
    const noGos = [{ text: "Не удалять заказы", kind: "never", forAgents: "Never delete orders" }];
    const { passport } = await ask({ noGos, forOwner: { goal: "Продавать билеты.", architecture: "По темам." } });
    card.change({ keptAt: [sectionSchema.parse({ projectId: "P", hostId: "h", folder: passport.workspaceRoot, top: null })], notes: { forOwner: null, productSummary: "", noGos: [], file: "M" } }, { do: "remove", id: passport.card!.rules[0]!.id });
    for (const preview of [true, false]) {
      const again = await ask({ preview, noGos, forOwner: { goal: "Продавать билеты.", architecture: "По видам работы." } });
      expect(again.notApplied).toEqual([expect.stringContaining("the owner took it off the card")]);
      expect(again.passport.card).toMatchObject({ rules: [], takenBack: [{ text: "Не удалять заказы" }] });
    }
    // Leaving it out is no contradiction to the page that still says it.
    expect((await ask({ noGos: [], forOwner: { goal: "Продавать билеты.", architecture: "По темам." } })).notApplied).toEqual([]);
  });

  it("writes nothing that holds a password, and no more rules than every agent can be given", async () => {
    const { ask } = setup();
    await expect(ask({ noGos: [{ text: "Не менять цены", kind: "never", forAgents: "admin password: hunter22xyz" }] })).rejects.toThrow(/holds a password/);
    const long = Array.from({ length: 15 }, (_, index) => ({ text: String(index) + "т".repeat(99), kind: "never", forAgents: String(index) + "a".repeat(99) }));
    await expect(ask({ noGos: long, preview: true })).rejects.toThrow(/too long together/);
    expect(existsSync(join(root, ".orchestrator"))).toBe(false);
  });

  it("is recorded only when somebody decided it", async () => {
    const { ask } = setup();
    const { writtenFiles, architecture } = await ask({});
    expect(writtenFiles.filter((file) => /DECISIONS|architecture\.json/.test(file))).toEqual([]);
    expect(architecture).toBeNull();
    expect(read(".orchestrator/wiki/ARCHITECTURE.md")).toContain("Nobody has described yet how the code is laid out.");
  });
});
