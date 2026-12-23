import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry from "@/host";
import registerPluginServer from "@/server";
import { createRunWorkspaceOnHost } from "@/src/modules/execution-pool/server/host";

/**
 * The hub and the machine of a project as they are shipped, with BB's own transport between them. `isAway` makes the
 * machine silent. Chats stand in BB by their id, with the folder they work in; sections as the plugin tells them that keeps them.
 */
export function wholePlugin(chats: Record<string, { projectId: string; folder: string }> = {}, sections: Record<string, unknown>[] = []) {
  const dataDir = mkdtempSync(join(tmpdir(), "go-"));
  const machine = experimental_createHostEntryHarness(hostEntry, { experimental_paths: { dataDir, tempDir: dataDir } });
  /** `isMute`: BB says nothing about its chats. `said` is what BB keeps of the owner's messages, by chat. */
  const state = { isAway: false, isMute: false, said: {} as Record<string, string[]> };
  const host = createFakePluginHost({
    dataDir, pluginId: "graph-orchestrator",
    experimental_callHostRpc: async ({ method, input }) => {
      if (state.isAway) throw new Error("host is offline");
      // As shipped, the copies of runs lie in the home folder: here that of whoever runs the tests, and nobody would clear them away.
      if (method === "createRunWorkspace") {
        return createRunWorkspaceOnHost(input as Parameters<typeof createRunWorkspaceOnHost>[0], { worktreesRoot: join(dataDir, ".graph-orchestrator", "worktrees") });
      }
      return (machine as unknown as { experimental_call(name: string, given: unknown): Promise<unknown> }).experimental_call(method, input);
    },
  });
  host.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    if (state.isMute) throw new Error("BB is starting");
    return { id: threadId, projectId: chats[threadId]?.projectId ?? null, environmentId: chats[threadId] === undefined ? null : "env:" + threadId } as never;
  });
  host.harness.sdk.stub("environments.get", async ({ environmentId }: { environmentId: string }) => {
    const chat = chats[environmentId.slice("env:".length)]!;
    return { id: environmentId, projectId: chat.projectId, path: chat.folder, hostId: "host", isGitRepo: true, branchName: null } as never;
  });
  /** What agents were told, in the order they were started. */
  const prompts: string[] = [];
  host.harness.sdk.stub("threads.spawn", async (args: unknown) => {
    prompts.push(JSON.stringify(args));
    return { id: "thr-agent-" + String(prompts.length), threadId: "thr-agent-" + String(prompts.length) } as never;
  });
  host.harness.sdk.stub("plugins.callRpc", async ({ method }: { method: string }) => {
    if (method === "sections_list") return { sections } as never;
    throw new Error("no such plugin");
  });
  // The plugin looks at what BB offers before it calls it, and the fake answers any call without offering one.
  const { sdk } = host.bb;
  const threads = { spawn: (args: never) => sdk.threads.spawn(args), get: (args: never) => sdk.threads.get(args), output: (args: never) => sdk.threads.output(args),
    events: { list: async ({ threadId }: { threadId: string }) => (state.said[threadId] ?? []).map((text, index) => (
      { seq: index + 1, createdAt: 1000 + index, type: "client/turn/requested", data: { initiator: "user", senderThreadId: null, input: [{ type: "text", text }] } })) } };
  registerPluginServer({
    ...host.bb, events: { on() { /* no chat ends in these tests */ } },
    sdk: { threads, environments: { get: (args: never) => sdk.environments.get(args) }, plugins: { callRpc: (args: never) => sdk.plugins.callRpc(args) } },
  } as never);
  return {
    state, prompts, bb: host.bb,
    rpc: <T>(method: string, input: unknown): Promise<T> => host.harness.behavior.callRpc(method, input) as Promise<T>,
    tool: async (name: string, input: unknown, threadId: string): Promise<Record<string, unknown>> => {
      const answer = await host.harness.behavior.callAgentTool(name, input, { threadId, projectId: chats[threadId]?.projectId ?? "P" });
      return JSON.parse(typeof answer === "string" ? answer : (answer as { content: { text?: string }[] }).content.map(({ text }) => text ?? "").join("")) as Record<string, unknown>;
    },
    /** `bb graph-orchestrator ...` */
    cli: async (...argv: string[]): Promise<string> => (await host.harness.inspection.registrations.cli!.run(argv, {})).stdout ?? "",
    /** What BB is told for the agent of a chat when it begins or goes on. BB asks this without waiting. */
    instructionsOf: async (threadId: string, hostId = "host"): Promise<string> => {
      const { projectId, folder } = chats[threadId]!;
      const answer = await host.harness.behavior.resolveAgentConfiguration({
        pluginMetadata: {}, thread: { id: threadId, title: null, parentThreadId: null, sourceThreadId: null }, project: { id: projectId, kind: "standard", name: "P", gitRemoteUrl: null },
        environment: { id: "env:" + threadId, name: null, path: folder, branchName: null, workspaceProvisionType: null }, host: { id: hostId, name: hostId },
      } as never);
      return (answer as { instructions?: string | null }).instructions ?? "";
    },
    close: async (): Promise<void> => {
      await host.harness.lifecycle.dispose();
      await machine.experimental_dispose();
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
