import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PLUGIN_VERSION } from "@/src/modules/core-bridge/server";

const readJson = (name: string) => JSON.parse(readFileSync(new URL("../" + name, import.meta.url), "utf8")) as {
  version: string;
  packages?: Record<string, { version?: string }>;
};

describe("plugin version", () => {
  it("is the same in package.json, package-lock.json and the status command", () => {
    const { version } = readJson("package.json");
    const lock = readJson("package-lock.json");
    expect(PLUGIN_VERSION).toBe(version);
    expect([lock.version, lock.packages?.[""]?.version]).toEqual([version, version]);
  });
});
