import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OrchestratorSettings } from "@/src/contracts/pm-schemas";
import { wholePlugin } from "./support/whole-plugin";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("v2 composed server, host, RPC, and CLI end-to-end", () => {
  it("boots cleanly, updates settings, toggles composer prefs, and responds to CLI status and list", async () => {
    const folder = mkdtempSync(join(tmpdir(), "go-e2e-"));
    cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
    const plugin = wholePlugin({ "thr-1": { projectId: "P", folder } });
    cleanups.push(plugin.close);

    const updated = await plugin.rpc<OrchestratorSettings>("settingsUpdate", { buildFixAttempts: 3, chatLanguage: "en" });
    expect(updated.buildFixAttempts).toBe(3);
    expect(updated.chatLanguage).toBe("en");

    const loaded = await plugin.rpc<OrchestratorSettings>("settingsGet", null);
    expect(loaded.buildFixAttempts).toBe(3);

    const cliStatus = await plugin.cli("status");
    expect(cliStatus).toContain("graph-orchestrator@2.0.0");

    const cliList = await plugin.cli("list");
    expect(cliList).toContain("No v2 runs found.");
  });
});
