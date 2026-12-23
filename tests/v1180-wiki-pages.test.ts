import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it } from "vitest";
import { ALL_MIGRATION_STATEMENTS } from "@/server";
import { createCoreBridgeService } from "@/src/modules/core-bridge/server";
import { serializeWikiMarkdownPage, type WikiPageDraft } from "@/src/modules/memory-hub";
import { createMemoryHubService, createMemorySqliteRepo, type MemoryHostCaller } from "@/src/modules/memory-hub/server";

const DAY = 86_400_000;
const START = 1_800_000_000_000;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "go-"));
  const host = createFakePluginHost({ dataDir, pluginId: "graph-orchestrator" });
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }), () => host.harness.lifecycle.dispose());
  const db = host.bb.storage.database();
  host.bb.storage.migrate(db, [...ALL_MIGRATION_STATEMENTS]);
  const state = { now: START, pages: [] as Array<{ relPath: string; content: string }> };
  const service = createMemoryHubService({
    memorySqliteRepo: createMemorySqliteRepo(host.bb), coreBridgeService: createCoreBridgeService(host.bb), nowFn: () => state.now,
    callHost: { readWikiDirectory: async () => ({ canonicalWorkspaceRoot: "/w", files: state.pages, scanComplete: true }) } as unknown as MemoryHostCaller,
  });
  const sync = () => service.syncProjectWiki({ projectId: "p", workspaceRoot: "/w", hostId: "h" });
  const pack = () => service.compileNodeContextPack({ projectId: "p", role: "coder", taskArchetype: "backend", stackTags: [], targetPaths: [], disclosureTier: "L1" });
  const search = (at: { asOfValidMs?: number } = {}) => service.searchMemory({ projectId: "p", query: "page", ...at }).wikiNodes.map(({ title }) => title);
  return { service, db, state, sync, pack, search };
}

const page = (relPath: string, canonicalId: string, title: string, maxAgeDays: number | null = null) => ({
  relPath,
  content: serializeWikiMarkdownPage({
    canonicalId, relPath, title, entityType: "module", scopePaths: [], supersedes: null, bodyMarkdown: "A page.\n",
    provenance: {
      sourceRun: "run", fetchedAt: START, projectScope: "p", authorKind: "worker", rawTracePtr: "t", version: 1,
      invalidationRule: { gitBlobShas: {}, maxAgeDays },
    },
  } satisfies WikiPageDraft),
});

it("a page is out of date from the day it says, also when nobody synchronized since", async () => {
  const { state, sync, pack, search, service } = setup();
  state.pages = [page("a.md", "short", "Short page", 1), page("b.md", "long", "Long page")];
  await sync();
  expect([pack().includedWikiIds, search()]).toEqual([["long", "short"], ["Long page", "Short page"]]);
  state.now = START + 2 * DAY;
  expect(pack()).toMatchObject({ includedWikiIds: ["long"], excludedStaleWikiIds: ["short"] });
  expect(search()).toEqual(["Long page"]);
  expect(service.listProjectWiki({ projectId: "p" }).find(({ canonicalId }) => canonicalId === "short")).toMatchObject({ driftStatus: "stale_ttl", needsReverification: true });
  // What was known then was fresh then.
  expect(search({ asOfValidMs: START + 1 })).toEqual(["Long page", "Short page"]);
});

it("two pages with one identifier change nothing until somebody decides between them", async () => {
  const { state, sync, pack, db } = setup();
  state.pages = [page("a.md", "same", "First page"), page("c.md", "other", "Other page")];
  await sync();
  state.pages = [page("a.md", "same", "First page, changed"), page("b.md", "same", "Second page"), page("c.md", "other", "Other page")];
  const rows = () => db.prepare("SELECT canonical_id, title FROM memory_wiki_nodes ORDER BY canonical_id").all();
  const before = rows();
  for (let round = 0; round < 3; round += 1) {
    state.now += 1000;
    const result = await sync();
    expect(result).toMatchObject({ totalPages: 1, scanComplete: false });
    expect(result.parseErrors.map(({ relPath, code }) => [relPath, code])).toEqual([["a.md", "duplicate_canonical_id"], ["b.md", "duplicate_canonical_id"]]);
    expect(rows()).toEqual(before);
  }
  expect(pack().fencedPromptBlock).toContain("First page (same)");
  state.pages = [page("a.md", "same", "First page, changed"), page("b.md", "second", "Second page"), page("c.md", "other", "Other page")];
  state.now += 1000;
  expect(await sync()).toMatchObject({ totalPages: 3, parseErrors: [], scanComplete: true });
});

it("a password in a note of the project does not get into the database", async () => {
  const env = setup();
  const note = page("a.md", "a", "Alpha");
  env.state.pages = [{ ...note, content: note.content.replace("A page.", 'Settings: {"password": "PROBE", "user": 1}\n\nThe rest stays.') }];
  await env.sync();
  const stored = JSON.stringify(env.service.listProjectWiki({ projectId: "p", freshOnly: false })) + JSON.stringify(env.db.prepare("SELECT * FROM memory_wiki_nodes").all());
  expect(stored).not.toContain("PROBE");
  expect(stored).toContain("The rest stays.");
});

it("nor does one in a title, and an older version is cleaned before it goes into the history", async () => {
  const env = setup();
  env.state.pages = [page("a.md", "a", "DB_PASSWORD=PROBE")];
  await env.sync();
  const rows = () => env.db.prepare("SELECT canonical_id, title, body_markdown FROM memory_wiki_nodes").all();
  expect(JSON.stringify(rows())).not.toContain("PROBE");
  // As v1.17.0 has stored it.
  env.db.prepare("UPDATE memory_wiki_nodes SET title = 'password: PROBE', body_markdown = 'token=PROBE'").run();
  env.state.now += DAY;
  await env.sync();
  expect(rows()).toHaveLength(2);
  expect(JSON.stringify(rows())).not.toContain("PROBE");
});
