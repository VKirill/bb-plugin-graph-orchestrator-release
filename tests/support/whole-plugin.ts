import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost, makeMessageDispatchHookContext } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry from "@/host";
import registerPluginServer from "@/server";
import { SKILLS_OF_PLUGIN } from "./skills-of-plugin";
import { createRunWorkspaceOnHost } from "@/src/modules/execution-pool/server/host";

/**
 * The hub and the machine of a project as they are shipped, with BB's own transport between them. `isAway` makes the
 * machine silent. Chats stand in BB by their id, with the folder they work in; sections as the plugin tells them that keeps them.
 */
export function wholePlugin(
  chats: Record<string, { projectId: string; folder: string }> = {}, sections: Record<string, unknown>[] = [],
  /** A newer BB, which can connect the working copy of a run; without it no run with a copy of its own starts. */
  { connectsCopies = false }: { connectsCopies?: boolean } = {},
) {
  const dataDir = mkdtempSync(join(tmpdir(), "go-"));
  const machine = experimental_createHostEntryHarness(hostEntry, { experimental_paths: { dataDir, tempDir: dataDir } });
  /**
   * `isMute`: BB says nothing about its chats. `said` is what BB keeps of the owner's messages, by chat. `atWork` are the
   * chats in which a command of the agent goes on, `withCard` those with a card nobody has answered, `busy` those with a
   * turn. `stop` is what BB does when a chat is stopped.
   */
  const state = { isAway: false, isMute: false, said: {} as Record<string, string[]>, atWork: [] as string[], withCard: [] as string[], busy: [] as string[], stop: async (): Promise<void> => undefined };
  const stopped: string[] = [];
  /** What the hub asked of the machine, in order. */
  const asked: { method: string; input: unknown }[] = [];
  const host = createFakePluginHost({
    dataDir, pluginId: "graph-orchestrator", agentSkillIds: SKILLS_OF_PLUGIN,
    experimental_callHostRpc: async ({ method, input }) => {
      if (state.isAway) throw new Error("host is offline");
      asked.push({ method, input });
      // As shipped, the copies of runs lie in the home folder: here that of whoever runs the tests, and nobody would clear them away.
      if (method === "createRunWorkspace") {
        return createRunWorkspaceOnHost(input as Parameters<typeof createRunWorkspaceOnHost>[0], { worktreesRoot: join(dataDir, ".graph-orchestrator", "worktrees") });
      }
      return (machine as unknown as { experimental_call(name: string, given: unknown): Promise<unknown> }).experimental_call(method, input);
    },
  });
  host.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    if (state.isMute) throw new Error("BB is starting");
    return { id: threadId, status: state.busy.includes(threadId) ? "active" : "idle", projectId: chats[threadId]?.projectId ?? null, environmentId: chats[threadId] === undefined ? null : "env:" + threadId } as never;
  });
  /** The folders BB has connected, by the id it gave each. */
  const copies = new Map<string, string>();
  host.harness.sdk.stub("environments.get", async ({ environmentId }: { environmentId: string }) => {
    const copy = copies.get(environmentId);
    if (copy !== undefined) return { id: environmentId, projectId: "P", path: copy, hostId: "host", isGitRepo: true, branchName: null, status: "ready" } as never;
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
  const threads = {
    stop: async ({ threadId }: { threadId: string }) => {
      stopped.push(threadId);
      await state.stop();
    },
    interactions: { list: async ({ threadId }: { threadId: string }) => state.withCard.includes(threadId) ? [{ id: "1", status: "pending" }] : [{ id: "0", status: "resolved" }] },
    experimental_backgroundTasks: { list: async ({ threadId }: { threadId: string }) => (
      { backgroundTasks: state.atWork.includes(threadId) ? [{ itemId: "1", description: "npm test", taskStatus: "running", taskType: "command", stoppable: true }] : [] }) },
    spawn: (args: never) => sdk.threads.spawn(args), get: (args: never) => sdk.threads.get(args), output: (args: never) => sdk.threads.output(args),
    events: { list: async ({ threadId }: { threadId: string }) => (state.said[threadId] ?? []).map((text, index) => (
      { seq: index + 1, createdAt: 1000 + index, type: "client/turn/requested", data: { initiator: "user", senderThreadId: null, input: [{ type: "text", text }] } })) } };
  let onDeleted: (payload: unknown) => Promise<void> = async () => undefined;
  let onIdle: (payload: unknown) => Promise<void> = async () => undefined;
  registerPluginServer({
    ...host.bb, events: { on(event: string, handler: (payload: unknown) => Promise<void>) {
      if (event === "thread.deleted") onDeleted = handler;
      if (event === "thread.idle") onIdle = handler;
    } },
    sdk: { threads, hosts: { get: async ({ hostId }: { hostId: string }) => ({ id: hostId, status: state.isAway ? "disconnected" : "connected" }) }, environments: {
      get: (args: never) => sdk.environments.get(args),
      ...(connectsCopies ? {
        list: async () => [],
        experimental_create: async ({ provider }: { provider: { inputs: { path: string } } }) => {
          const id = "env-copy-" + String(copies.size + 1);
          copies.set(id, provider.inputs.path);
          return { id, path: provider.inputs.path, hostId: "host", status: "ready" };
        },
      } : {}),
    }, plugins: { callRpc: (args: never) => sdk.plugins.callRpc(args) } },
  } as never);
  const agentOf = async (threadId: string, hostId = "host", providerId = "claude-code"): Promise<{ tools: unknown[]; skills: string[]; instructions?: string | null }> => {
    const { projectId, folder } = chats[threadId]!;
    return await host.harness.behavior.resolveAgentConfiguration({
      pluginMetadata: {}, thread: { id: threadId, title: null, parentThreadId: null, sourceThreadId: null }, project: { id: projectId, kind: "standard", name: "P", gitRemoteUrl: null },
      environment: { id: "env:" + threadId, name: null, path: folder, branchName: null, workspaceProvisionType: null }, host: { id: hostId, name: hostId },
      provider: { id: providerId, model: "m", capabilities: { supportsNativeUserQuestion: true } },
    } as never) as { tools: unknown[]; skills: string[]; instructions?: string | null };
  };
  return {
    state, prompts, stopped, asked, bb: host.bb,
    /** BB says that the turn of a chat has ended. */
    endChat: (threadId: string, lastAssistantText = "Done.") => onIdle({ thread: { id: threadId }, lastAssistantText }),
    /** What BB hears when it asks about a message before an agent gets it. By default the owner writes into a chat that is there already. */
    send: async (threadId: string, text: string, more: Parameters<typeof makeMessageDispatchHookContext>[0] = {}) =>
      host.harness.inspection.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({
        initiator: "user", senderThreadId: null, originPluginId: null, parentThreadId: null, attempt: "start-turn", input: { text, blocks: [{ type: "text", text }] as never }, host: { id: "host", status: state.isAway ? "disconnected" : "connected" }, ...more, thread: { id: threadId, status: state.busy.includes(threadId) ? "active" : "idle", ...more.thread },
      })),
    deleteChat: (threadId: string) => onDeleted({ thread: { id: threadId } }),
    /** How often BB was asked to look at the waiting messages again. */
    recheckCount: () => host.harness.inspection.recheckCount,
    agentOf,
    rpc: <T>(method: string, input: unknown): Promise<T> => host.harness.behavior.callRpc(method, input) as Promise<T>,
    tool: async (name: string, input: unknown, threadId: string): Promise<Record<string, unknown>> => {
      const answer = await host.harness.behavior.callAgentTool(name, input, { threadId, projectId: chats[threadId]?.projectId ?? "P" });
      return JSON.parse(typeof answer === "string" ? answer : (answer as { content: { text?: string }[] }).content.map(({ text }) => text ?? "").join("")) as Record<string, unknown>;
    },
    /** `bb graph-orchestrator ...` */
    cli: async (...argv: string[]): Promise<string> => (await host.harness.inspection.registrations.cli!.run(argv, {})).stdout ?? "",
    /** What BB is told for the agent of a chat when it begins or goes on. BB asks this without waiting. */
    instructionsOf: async (threadId: string, hostId = "host"): Promise<string> => (await agentOf(threadId, hostId)).instructions ?? "",
    close: async (): Promise<void> => {
      await host.harness.lifecycle.dispose();
      await machine.experimental_dispose();
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
