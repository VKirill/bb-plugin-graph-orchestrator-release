import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCoreBridgeService } from "@/src/modules/core-bridge/server";
import {
  createCodeIntelRepo,
  createPmHostClientRepo,
  createPmRoomService,
  createPmSqliteRepo,
  createSettingsKvRepo,
  createSettingsService,
} from "@/src/modules/pm-room/server";
import { cardInMemory } from "./support/project-card";

let root: string;
let dataDir: string;
let host: ReturnType<typeof createFakePluginHost>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "go-setup-"));
  dataDir = mkdtempSync(join(tmpdir(), "go-setup-data-"));
});

afterEach(async () => {
  await host.harness.lifecycle.dispose();
  rmSync(root, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

const at = (relPath: string) => join(root, ...relPath.split("/"));
const read = (relPath: string) => readFileSync(at(relPath), "utf8");
function write(relPath: string, content: string): void {
  mkdirSync(dirname(at(relPath)), { recursive: true });
  writeFileSync(at(relPath), content, "utf8");
}

function pmRoom() {
  host = createFakePluginHost({ dataDir, pluginId: "graph-orchestrator" });
  const coreBridgeService = createCoreBridgeService(host.bb);
  const pmSqliteRepo = createPmSqliteRepo(host.bb);
  pmSqliteRepo.migrate();
  const service = createPmRoomService({ projectCardService: cardInMemory(),
    checkArchitecture: () => Promise.reject(new Error("nobody asked for the architecture")),
    inspectCarefulPaths: () => Promise.reject(new Error("nobody named a careful path")),
    pmSqliteRepo,
    settingsService: createSettingsService({ settingsKvRepo: createSettingsKvRepo({ coreBridgeService }), coreBridgeService }),
    codeIntelRepo: createCodeIntelRepo({ timeoutMs: 100 }),
    memoryHubService: { syncProjectWiki: async () => undefined } as never,
    coreBridgeService,
    callHost: createPmHostClientRepo(host.bb, { allowLocalHostFallback: true }),
    nowFn: () => 1,
  });
  const place = { projectId: "proj-setup", workspaceRoot: root, hostId: "local" };
  return {
    setUp: (more: Partial<Parameters<typeof service.onboardProject>[0]> = {}) => service.onboardProject({ ...place, primaryGoal: "Sell tickets.", ...more }),
    passport: () => service.getProjectPassport(place),
    ground: () => service.groundProject({ ...place, candidateTitle: "Pilot" }),
    save: (title: string, more: { kind?: "idea" | "milestone"; status?: "pending"; summary?: string } = {}) =>
      service.saveIdeaOrMilestone({ ...place, kind: "milestone", title, ...more }),
  };
}

const PRODUCT_MAP = ".orchestrator/wiki/PRODUCT-MAP.md";
const ARCHITECTURE = ".orchestrator/wiki/ARCHITECTURE.md";
const ROADMAP = ".orchestrator/wiki/ROADMAP.md";
const IDEAS = ".orchestrator/wiki/IDEAS.md";

describe("what a second setup says it did not apply", () => {
  it("names a restriction that stands only in another sentence", async () => {
    write(PRODUCT_MAP, "# Product\n\n## Product Goal\n\nNever delete orders or invoices, says the law.\n\n## No-Gos\n\n_None._\n");
    const result = await pmRoom().setUp({ noGos: [{ text: "Не удалять заказы", kind: "never", forAgents: "Never delete orders" }] });
    expect(result.passport.noGos).toEqual([]);
    expect(result.notApplied).toContain("noGo: Never delete orders");
  });

  it("names a goal that is only mentioned, and none that is there in another spelling", async () => {
    write(PRODUCT_MAP, "# Product\n\n## Product Goal\n\nSell  tickets\n\n## No-Gos\n\n- **never delete orders.**\n- We do not sell tickets by phone.\n");
    const room = pmRoom();
    expect((await room.setUp({ noGos: [{ text: "Не удалять заказы", kind: "never", forAgents: "Never delete orders" }] })).notApplied).toEqual([]);
    expect((await room.setUp({ primaryGoal: "sell tickets by phone" })).notApplied).toEqual(["primaryGoal: sell tickets by phone"]);
  });

  it("names a milestone that stands only in a roadmap the passport does not show", async () => {
    write(ROADMAP, "# Roadmap\n\n## Milestones\n\n- [ ] **M1: Draft**\n");
    write(".ai-factory/ROADMAP.md", "# Roadmap\n\n## Milestones\n\n- [ ] **M1: External**\n");
    const result = await pmRoom().setUp({ initialMilestones: ["External", "Draft"] });
    expect(result.passport.roadmapMilestones.map((row) => row.title)).toEqual(["Draft"]);
    expect(result.notApplied).toContain("initialMilestone: External");
    expect(result.notApplied).not.toContain("initialMilestone: Draft");
  });
});

describe("whether a project is new or has code", () => {
  it("is the same in setup, passport and grounding, also after the first setup", async () => {
    const room = pmRoom();
    const modes = async () => [(await room.setUp()).mode, (await room.passport()).mode, (await room.ground()).mode];
    expect(await modes()).toEqual(["greenfield", "greenfield", "greenfield"]);
    expect(await modes()).toEqual(["greenfield", "greenfield", "greenfield"]);
    write("src/index.ts", "export const a = 1;\n");
    expect(await modes()).toEqual(["brownfield", "brownfield", "brownfield"]);
  });
});

describe("a milestone or an idea", () => {
  it("is as far as its box says, whatever words its title has", async () => {
    write(ROADMAP, [
      "# Roadmap", "", "## Milestones", "", "- [ ] **M1: Complete checkout**", "- [ ] **M2: Show active orders**", "- [x] **M3: Work in progress page**",
      "- [~] **M4: Done button**", "- [ ] M5: Import (done)", "- [ ] M6: Export (in progress)", "- [ ] M7: Search (status: done)", "",
    ].join("\n"));
    expect((await pmRoom().passport()).roadmapMilestones.map((row) => row.id + " " + row.status)).toEqual([
      "M1 pending", "M2 pending", "M3 done", "M4 in_progress", "M5 done", "M6 in_progress", "M7 done",
    ]);
  });

  it("is saved as asked when its title ends like a status", async () => {
    const room = pmRoom();
    for (const title of ["Orders (active)", "Support isComplete(done)"]) await room.save(title, { status: "pending", summary: "s" });
    expect(read(ROADMAP)).toContain("- [ ] **M1: Orders (active)** — s\n- [ ] **M2: Support isComplete(done)** — s");
    expect((await room.passport()).roadmapMilestones).toMatchObject([
      { title: "Orders (active)", status: "pending" }, { title: "Support isComplete(done)", status: "pending" },
    ]);
  });

  it("with other brackets at its end is another milestone, and one held by hand is still found", async () => {
    const room = pmRoom();
    const initialMilestones = ["Orders (active)", "Orders (done)"];
    expect((await room.setUp({ initialMilestones })).passport.roadmapMilestones.map(({ title }) => title)).toEqual(initialMilestones);
    expect((await room.setUp({ initialMilestones: [...initialMilestones, "Orders (complete)"] })).notApplied).toEqual(["initialMilestone: Orders (complete)"]);
    write(ROADMAP, "# Roadmap\n\n## Milestones\n\n- [ ] Import (done) — all files\n- [ ] M2: Billing - phase 1 (done)\n");
    expect((await room.setUp({ initialMilestones: ["Import", "Billing - phase 1"] })).notApplied).toEqual([]);
  });

  it("written by hand has a status only where one stands apart", async () => {
    write(ROADMAP, "# Roadmap\n\n## Milestones\n\n- [ ] Read isComplete(done)\n- [ ] **M2: Shop** (done)\n- [ ] Import (done) — all files\n");
    expect((await pmRoom().passport()).roadmapMilestones.map(({ title, status }) => title + " " + status))
      .toEqual(["Read isComplete(done) pending", "Shop done", "Import done"]);
  });

  it.each([
    "Export user_id", "Support __init__ files", "Read _private and trailing_", "Glob src/**/*.ts and lib/**/*.js", "Price a*b*c", "Keep `raw_text` as it is",
  ])("keeps every character of: %s", async (title) => {
    const room = pmRoom();
    await room.save(title, { summary: "Rename max_len in src/**/*.ts, see [the_plan](https://example.com/_plan_a)" });
    await room.save(title, { kind: "idea" });
    expect((await room.passport()).roadmapMilestones.map((row) => row.title)).toEqual([title.replaceAll("`", "")]);
    const row = read(ROADMAP).split("\n").find((line) => line.startsWith("- [ ]"))!;
    expect(row.replaceAll("`", "")).toContain(title.replaceAll("`", ""));
    expect(row.replaceAll("`", "")).toContain("Rename max_len in src/**/*.ts, see [the_plan](https://example.com/_plan_a)");
    expect(read(IDEAS).replaceAll("`", "")).toContain(title.replaceAll("`", ""));
    // Asking for it again finds it.
    expect((await room.setUp({ initialMilestones: [title] })).notApplied).toEqual([]);
  });

  it("still loses the bold around it", async () => {
    const room = pmRoom();
    await room.save("**Pilot** with two shops");
    expect((await room.passport()).roadmapMilestones.map((row) => row.title)).toEqual(["Pilot with two shops"]);
  });
});
