import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PLUGIN_VERSION } from "@/src/modules/dag-engine/server";

describe("plugin version", () => {
  it("reports the version of package.json in the status command", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(PLUGIN_VERSION).toBe(manifest.version);
  });
});
