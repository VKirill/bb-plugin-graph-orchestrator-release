import { type ComponentType, createElement, useEffect } from "react";
import { act } from "@testing-library/react";
import { vi } from "vitest";
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import type { DiscoveryBriefRecord, PmGetProjectPassportOutput } from "@/src/contracts/pm-schemas";

/**
 * BB's side of a screen. Use it with
 * `vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk)`.
 */
type Answer = unknown | ((input: never) => unknown);
const listeners = new Set<(payload: unknown) => void>();

export const bb = {
  answers: {} as Record<string, Answer>,
  calls: [] as { method: string; input: Record<string, unknown> }[],
  page: { projectId: null as string | null, threadId: null as string | null },
  projectOfThread: {} as Record<string, string>,
  /** Anything but "ready" and BB does not say yet, or never, what a chat is. */
  threadStatus: "ready" as "ready" | "loading" | "error",
  /** The field of the surface itself, and the one that has the caret. */
  composer: null as FakeComposer | null,
  activeComposer: null as FakeComposer | null,
  providers: [] as { id: string }[],
  projects: [] as { id: string; name: string }[],
  navigate: { toThread: vi.fn(), toPluginPanel: vi.fn(), experimental_toSettings: vi.fn(), toCompose: vi.fn() },
  panel: { close: vi.fn(), openTab: vi.fn(() => true) },
};

export function resetBb(): void {
  // The invented runs changed at 1, 2, 3 …: a run that stopped long ago is folded away.
  vi.setSystemTime(1000);
  listeners.clear();
  bb.calls = [];
  bb.page = { projectId: null, threadId: null };
  bb.projectOfThread = {};
  bb.threadStatus = "ready";
  bb.composer = null;
  bb.activeComposer = null;
  bb.providers = [];
  bb.projects = [];
  for (const go of Object.values(bb.navigate)) go.mockReset();
  bb.answers = {
    handoffListPipelines: [], handoffGetStatus: { pipeline: null, stageThreads: [] }, pmListDiscoveryBriefs: [], playbookList: [],
    dreamerGetDigest: { proposals: [], pendingCount: 0, latestRun: null, tasteCounts: { approved: 0, rejected: 0 } },
    m9GetOverview: { openUnblockCards: [], forgeArtifacts: [] }, pmGetWorldModel: null, status: null,
    projectSettingsGet: { isOwn: false, changes: {}, settings: null },
    pmGetProjectPassport: ({ projectId }: { projectId: string }) => passport(projectId),
  };
}

/** A screen as BB mounts it. Only the props a test is about are given. */
export const slot = (screen: unknown, props: Record<string, unknown> = {}) =>
  createElement(screen as ComponentType<Record<string, unknown>>, props);

export const callsOf = (method: string) => bb.calls.filter((call) => call.method === method).map(({ input }) => input);

/** Tells every screen that something changed, as the hub does. */
export const announce = (payload: unknown): Promise<void> =>
  act(async () => { for (const listener of [...listeners]) listener(payload); });

/** An answer that comes when the test says so. */
export function later<T = unknown>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((done, failed) => { resolve = done; reject = failed; });
  return { promise, resolve: (value: T) => act(async () => { resolve(value); }), reject: (error: Error) => act(async () => { reject(error); }) };
}

export type FakeComposer = ReturnType<typeof composerOf>;
export function composerOf(threadId: string | null, projectId: string, extra: Record<string, unknown> = {}) {
  return {
    key: threadId ?? "new-" + projectId,
    scope: threadId === null ? { kind: "new-thread", projectId } : { kind: "thread", threadId, projectId, environmentId: "env-" + threadId },
    selection: null, isEmpty: true, replace: vi.fn(), insert: vi.fn(), focus: vi.fn(), submit: vi.fn(async () => undefined),
    experimental_openPopup: vi.fn(() => false), experimental_closePopup: vi.fn(() => true), ...extra,
  };
}

const rpc = {
  call: async (method: string, input: Record<string, unknown>) => {
    bb.calls.push({ method, input });
    const answer = bb.answers[method];
    if (answer === undefined) throw new Error("nobody answers " + method);
    return typeof answer === "function" ? (answer as (given: unknown) => unknown)(input) : answer;
  },
};

function nothing(): null {
  return null;
}

export const appSdk = {
  useRpc: () => rpc,
  useBbContext: () => bb.page,
  useBbNavigate: () => bb.navigate,
  useComposer: () => {
    if (bb.composer === null) throw new Error("no composer here");
    return bb.composer;
  },
  experimental_useActiveComposer: () => bb.activeComposer,
  experimental_useAppPanel: () => bb.panel,
  experimental_useThread: (threadId: string) =>
    (bb.threadStatus === "ready" ? { status: "ready", thread: { projectId: bb.projectOfThread[threadId] ?? null } } : { status: bb.threadStatus, thread: null }),
  experimental_useSidebarThreads: () => ({ status: "ready", threads: [], projects: bb.projects }),
  experimental_useProviders: () => ({ providers: bb.providers, status: "ready" }),
  experimental_useQuestionFormHost: () => ({
    registerChoiceHandler: () => () => undefined, registerActionHandler: () => () => undefined,
    density: "normal", actionShortcuts: new Map(), shortcuts: new Map(), promptShownAbove: null,
  }),
  useRealtime: (_channel: string, listener: (payload: unknown) => void) =>
    useEffect(() => { listeners.add(listener); return () => { listeners.delete(listener); }; }, [listener]),
  experimental_ProviderModelPicker: ({ value, onChange }: { value: { providerId: string }; onChange: (next: unknown) => void }) => (
    <button type="button" onClick={() => onChange({ ...value, model: "m-new", reasoningLevel: "high" })}>Выбор модели {value.providerId}</button>
  ),
  experimental_Icon: nothing,
  experimental_ProviderIcon: nothing,
  experimental_FileLink: nothing,
  Markdown: nothing,
};

export function passport(projectId: string, extra: Partial<PmGetProjectPassportOutput> = {}): PmGetProjectPassportOutput {
  return {
    projectId, connected: true, onboarded: true, mode: "brownfield", workspaceRoot: "/work/" + projectId, hostId: "host-" + projectId,
    detectedStacks: [], entryPoints: [], productSummary: "", architectureSummary: "", noGos: [], adrCount: 0,
    roadmapMilestones: [], ideasCount: 0, readiness: null, structure: null, forOwner: null, projectsInside: [], hasAiFactory: false, wikiPaths: { productMap: "a", architecture: "b", roadmap: "c", ideas: "d", inFlight: "e" }, ...extra,
  };
}

export function pipeline(extra: Partial<HandoffPipelineRecord> = {}): HandoffPipelineRecord {
  return {
    pipelineId: "hp-" + (extra.runId ?? "run"), runId: "run", projectId: "P", environmentId: null, workspaceRoot: null, hostId: null, parentThreadId: null,
    routeKind: "feature", workType: "backend", title: "Invented run", goal: "Do it.", qualityLoopMode: "blockers-only", maxFixRounds: 3,
    autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "merge_judge",
    status: "awaiting_human", humanStopReason: "owner_input", ownerNeed: "Blue or green?", fixRound: 0, currentWaveIndex: 0, waveTasks: [],
    error: null, createdAt: 1, updatedAt: 1, completedAt: null, ...extra,
  };
}

export function stageThread(stage: HandoffStageThreadRecord["stage"], id: string, extra: Partial<HandoffStageThreadRecord> = {}): HandoffStageThreadRecord {
  return {
    stageThreadId: "st-" + id, pipelineId: "hp-run", stage, stageKey: stage + ":r0", threadId: "thr_" + id, role: "critic", modelRole: id,
    providerId: null, model: null, waveIndex: null, nodeId: null, status: "completed", verdict: "pass", mergeLane: null, summary: null, blockers: [],
    waveTasks: [], error: null, createdAt: 1, updatedAt: 1, completedAt: 1, ...extra,
  };
}

const option = (id: "A" | "B" | "C", recommended: boolean) => ({
  id, title: "Way " + id, summary: "Do it the " + id + " way", recommended, estimatedMinutes: 30, estimatedWaves: 1, riskTier: "low" as const,
  touchedPaths: ["src/" + id + ".ts"], tradeOffs: ["slower with " + id],
});
export function brief(extra: Partial<DiscoveryBriefRecord> = {}): DiscoveryBriefRecord {
  return {
    title: "Invented brief", problemStatement: "Orders get lost", mode: "brownfield", routeKind: "feature",
    appetite: { preset: "small", maxMinutes: 60, maxWaves: 2 } as DiscoveryBriefRecord["appetite"], noGos: ["Never delete orders"],
    options: [option("A", true), option("B", false)], selectedOptionId: null, rollbackStrategy: "Revert the commit", touchesUi: false,
    sketchRelPath: null, walkingSkeletonRequired: false, targetPaths: ["src/orders.ts"], screens: [], briefId: "brief-1", projectId: "P",
    threadId: null, status: "awaiting_approval", briefSha: "a".repeat(64), approvedBriefSha: null, handoffRunId: null, workspaceRoot: null,
    hostId: null, briefRelPath: null, createdAt: 1, updatedAt: 1, ...extra,
  };
}
