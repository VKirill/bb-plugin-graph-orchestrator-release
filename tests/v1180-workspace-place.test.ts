import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCoreBridgeService } from "@/src/modules/core-bridge/server";
import { resolveProjectPlace } from "@/src/modules/pm-room/server";

interface Env {
  id: string;
  projectId: string;
  hostId: string;
  path: string;
}

let dataDir: string;
let host: ReturnType<typeof createFakePluginHost>;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "go-place-data-"));
});

afterEach(async () => {
  await host?.harness.lifecycle.dispose();
  rmSync(dataDir, { recursive: true, force: true });
});

function bridgeWith(environments: Env[], threads: Record<string, { projectId: string; environmentId: string | null }> = {}) {
  host = createFakePluginHost({ dataDir, pluginId: "graph-orchestrator" });
  const sdk = {
    environments: {
      get: async ({ environmentId }: { environmentId: string }) => {
        const found = environments.find((env) => env.id === environmentId);
        if (found === undefined) throw new Error("not found");
        return { ...found, isGitRepo: true, branchName: null };
      },
      list: async ({ projectId }: { projectId?: string }) =>
        environments.filter((env) => env.projectId === projectId).map((env) => ({ ...env, status: "ready" })),
    },
    threads: { get: async ({ threadId }: { threadId: string }) => threads[threadId] },
  };
  const bb = new Proxy(host.bb, { get: (target, key) => (key === "sdk" ? sdk : Reflect.get(target, key) as unknown) });
  return createCoreBridgeService(bb);
}

const DEFAULT_A: Env = { id: "env_a", projectId: "proj-a", hostId: "host_default", path: "/work/a" };
const FOREIGN: Env = { id: "env_b", projectId: "proj-b", hostId: "host_other", path: "/work/b" };

describe("project, environment, machine and folder belong together", () => {
  it("refuses an environment of another project", async () => {
    const bridge = bridgeWith([DEFAULT_A, FOREIGN]);
    const place = await resolveProjectPlace(bridge, { projectId: "proj-a", environmentId: "env_b" });
    expect(place).toMatchObject({ found: false });
    if (!place.found) expect(place.problem).toContain("proj-b");
  });

  it("does not take the default checkout when the named environment is gone", async () => {
    const bridge = bridgeWith([DEFAULT_A]);
    const place = await resolveProjectPlace(bridge, { projectId: "proj-a", environmentId: "env_gone" });
    expect(place).toMatchObject({ found: false });
    if (!place.found) expect(place.problem).toContain("env_gone");
  });

  it("refuses a folder or a machine that is not the one of the environment, and accepts a subfolder", async () => {
    const bridge = bridgeWith([DEFAULT_A]);
    const badFolder = await resolveProjectPlace(bridge, { projectId: "proj-a", environmentId: "env_a", workspaceRoot: "/work/other" });
    expect(badFolder).toMatchObject({ found: false });
    const badHost = await resolveProjectPlace(bridge, { projectId: "proj-a", environmentId: "env_a", hostId: "host_other" });
    expect(badHost).toMatchObject({ found: false });

    const sub = await resolveProjectPlace(bridge, { projectId: "proj-a", environmentId: "env_a", workspaceRoot: "/work/a/packages/site" });
    expect(sub).toEqual({ found: true, workspaceRoot: "/work/a/packages/site", hostId: "host_default" });
  });

  it("does not take the folder of a chat belonging to another project", async () => {
    const bridge = bridgeWith([DEFAULT_A, FOREIGN], { thr_b: { projectId: "proj-b", environmentId: "env_b" } });
    const place = await resolveProjectPlace(bridge, { projectId: "proj-a", threadId: "thr_b" });
    expect(place).toEqual({ found: true, workspaceRoot: "/work/a", hostId: "host_default" });
  });

  it("does not take the default checkout when the copy of the chat is gone", async () => {
    const bridge = bridgeWith([DEFAULT_A], { thr_a: { projectId: "proj-a", environmentId: "env_gone" } });
    const place = await resolveProjectPlace(bridge, { projectId: "proj-a", threadId: "thr_a" });
    expect(place).toMatchObject({ found: false });
    if (!place.found) expect(place.problem).toContain("env_gone");
  });

  it("never joins a named folder with the machine of another folder", async () => {
    const copy: Env = { id: "env_copy", projectId: "proj-a", hostId: "host_chat", path: "/copies/a1" };
    const bridge = bridgeWith([DEFAULT_A, copy], { thr_a: { projectId: "proj-a", environmentId: "env_copy" } });
    const place = await resolveProjectPlace(bridge, { projectId: "proj-a", threadId: "thr_a", workspaceRoot: "/work/a" });
    expect(place).toEqual({ found: true, workspaceRoot: "/work/a", hostId: "host_default" });
  });
});
