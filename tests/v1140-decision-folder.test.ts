import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { inspectRepoGroundingHostOutputSchema } from "@/src/contracts/pm-schemas";
import { createCoreBridgeService } from "@/src/modules/core-bridge/server";
import { createMemoryHubService, createMemorySqliteRepo } from "@/src/modules/memory-hub/server";
import { parseAdrSummary } from "@/src/modules/pm-room";
import {
  createCodeIntelRepo,
  createPmRoomService,
  createPmSqliteRepo,
  createSettingsKvRepo,
  createSettingsService,
} from "@/src/modules/pm-room/server";
import {
  inspectProjectRulesOnHost,
  inspectRepoGroundingOnHost,
  writePmPlanningArtifactsOnHost,
} from "@/src/modules/pm-room/server/host";
import { cardInMemory } from "./support/project-card";

const STARTER_ADR = ".orchestrator/wiki/DECISIONS/ADR-0001-architecture.md";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "go-decision-folder-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(relPath: string, content = "# Record\n"): void {
  const target = join(root, ...relPath.split("/"));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
}

function inspect() {
  return inspectRepoGroundingOnHost({ workspaceRoot: root, maxFiles: 100, astGrepCandidates: [], disableAstGrep: true });
}

async function recordPaths(): Promise<string[]> {
  return (await inspect()).adrFiles.map((file) => file.relPath);
}

function writeMoreRecordsThanAreRead(): void {
  for (let index = 1; index <= 205; index += 1) {
    write("docs/adr/ADR-" + String(index).padStart(3, "0") + ".md", "ж".repeat(20_000));
  }
  write(".orchestrator/wiki/DECISIONS/ADR-0001-wiki.md", "x".repeat(20_000));
}

describe("the project's own decision folder", () => {
  it("returns the records of the first folder that holds any, then the wiki records", async () => {
    write("docs/adr/README.md");
    write("docs/adr/index.md");
    write("docs/adr/adr-template.md");
    write("docs/adr/TEMPLATE.md");
    write("docs/adrs/ADR-002-second.md");
    write("docs/adrs/ADR-001-first.md");
    write("docs/decisions/ADR-003-later-folder.md");
    write("doc/adr/ADR-004-last-folder.md");
    write(".orchestrator/wiki/DECISIONS/ADR-0009-wiki.md");
    write(".orchestrator/wiki/DECISIONS/README.md");
    write(".orchestrator/wiki/DECISIONS/index.md");
    write(".orchestrator/wiki/DECISIONS/ADR-template.md");

    expect(await recordPaths()).toEqual([
      "docs/adrs/ADR-001-first.md",
      "docs/adrs/ADR-002-second.md",
      ".orchestrator/wiki/DECISIONS/ADR-0009-wiki.md",
    ]);
  });

  it.each(["docs/adr", "docs/adrs", "docs/decisions", "doc/adr"])("reads %s", async (folder) => {
    write(folder + "/0001-choice.md");
    expect(await recordPaths()).toEqual([folder + "/0001-choice.md"]);
  });

  it("returns only the highest 200 project names, each cut to 16,000 characters, then the wiki", async () => {
    writeMoreRecordsThanAreRead();

    const { adrFiles } = await inspect();
    expect(adrFiles).toHaveLength(201);
    expect(adrFiles.map((file) => file.relPath)).toEqual([
      ...Array.from({ length: 200 }, (_, index) => "docs/adr/ADR-" + String(index + 6).padStart(3, "0") + ".md"),
      ".orchestrator/wiki/DECISIONS/ADR-0001-wiki.md",
    ]);
    expect(adrFiles.slice(0, 200).every((file) => file.content === "ж".repeat(16_000))).toBe(true);
    expect(adrFiles[200]?.content).toBe("x".repeat(20_000));
  });
});

describe("the status of a record", () => {
  const status = (markdown: string) => parseAdrSummary(markdown, "docs/adr/ADR-001-x.md").status;

  it("is read under a Status heading", () => {
    expect(status("# ADR-014: Why\n\n- **Date:** 2026-12-22\n\n## Status\n\nAccepted\n\n## Context\n")).toBe("accepted");
    expect(status("# A\n\n## Status\n\nSuperseded by ADR-002\n")).toBe("superseded");
    expect(status("# A\n\n## Status\n\nStatus: accepted\n")).toBe("accepted");
    expect(status("# A\n\n## Status\n\nAccepted\n\n## Context\n\n- status: pass\n")).toBe("accepted");
    expect(status("# A\n\n## Status\n\n## Context\n\nAccepted practice.\n")).toBe("proposed");
  });

  it("is still read from a status line", () => {
    expect(status("# A\n\nStatus: accepted\n")).toBe("accepted");
    expect(status("# A\n\n- Status: superseded\n")).toBe("superseded");
    expect(status("# A\n\n- **Status:** Accepted (implemented)\n")).toBe("accepted");
  });
});

async function setUpProject() {
  const dataDir = mkdtempSync(join(tmpdir(), "go-decision-data-"));
  const host = createFakePluginHost({
    dataDir,
    pluginId: "graph-orchestrator",
  });
  host.harness.sdk.stub("threads.get", async () => ({ projectId: "proj-records", environmentId: "env_records" }));
  host.harness.sdk.stub("environments.get", async () => ({
    path: root, hostId: "host_records", isGitRepo: false, branchName: null,
  }));
  const coreBridgeService = createCoreBridgeService(host.bb);
  const pmSqliteRepo = createPmSqliteRepo(host.bb);
  pmSqliteRepo.migrate();
  const service = createPmRoomService({ projectCardService: cardInMemory(),
    checkArchitecture: () => Promise.reject(new Error("nobody asked for the architecture")),
    inspectCarefulPaths: () => Promise.reject(new Error("nobody named a careful path")),
    pmSqliteRepo,
    settingsService: createSettingsService({
      settingsKvRepo: createSettingsKvRepo({ coreBridgeService }),
      coreBridgeService,
    }),
    codeIntelRepo: createCodeIntelRepo({ timeoutMs: 100 }),
    memoryHubService: createMemoryHubService({
      memorySqliteRepo: createMemorySqliteRepo(host.bb),
      coreBridgeService,
      callHost: {} as never,
      nowFn: () => 1,
    }),
    coreBridgeService,
    callHost: {
      inspectRepoGrounding: async (input: Parameters<typeof inspectRepoGroundingOnHost>[0]) => {
        const output = await inspectRepoGroundingOnHost(input);
        return inspectRepoGroundingHostOutputSchema.parse(JSON.parse(JSON.stringify(output)));
      },
      inspectProjectRules: inspectProjectRulesOnHost,
      writePmPlanningArtifacts: writePmPlanningArtifactsOnHost,
    } as never,
    nowFn: () => 1,
  });
  try {
    const result = await service.onboardProject({
      projectId: "proj-records", threadId: "thr_records", primaryGoal: "Keep decisions in one place.",
    });
    const target = { projectId: "proj-records", threadId: "thr_records" };
    return {
      ...result,
      laterPassport: await service.getProjectPassport(target),
      worldModel: await service.getWorldModel(target),
    };
  } finally {
    await host.harness.lifecycle.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

describe("project setup beside the project's own records", () => {
  it("writes no starter record and counts the records that exist", async () => {
    write("docs/adr/ADR-001-first.md");
    write("docs/adr/ADR-002-second.md");
    write(".orchestrator/wiki/DECISIONS/ADR-0007-wiki.md");

    const result = await setUpProject();

    expect(result.writtenFiles).not.toContain(STARTER_ADR);
    expect(existsSync(join(root, STARTER_ADR))).toBe(false);
    expect(result.writtenFiles.filter((relPath) => relPath.startsWith("docs/"))).toEqual([]);
    expect(result.passport.adrCount).toBe(3);
  });

  it("counts every record, also those whose text is not read", async () => {
    writeMoreRecordsThanAreRead();
    write("docs/adr/README.md");
    write("docs/adr/template.md");
    write("docs/adrs/ADR-206.md");
    write(".orchestrator/wiki/DECISIONS/index.md");

    const result = await setUpProject();

    expect(result.passport.adrCount).toBe(206);
    expect(result.laterPassport.adrCount).toBe(206);
    expect(result.worldModel.adrSummaries).toHaveLength(201);
  });

  it("keeps a real empty record in the world model", async () => {
    write("docs/adr/ADR-001.md", "");

    const result = await setUpProject();

    expect(result.writtenFiles).not.toContain(STARTER_ADR);
    expect(result.passport.adrCount).toBe(1);
    expect(result.worldModel.adrSummaries).toHaveLength(1);
  });

  it("invents no record when nobody has decided anything", async () => {
    write("docs/adr/README.md");

    const result = await setUpProject();

    expect(result.writtenFiles).not.toContain(STARTER_ADR);
    expect(result.passport.adrCount).toBe(0);
  });
});
