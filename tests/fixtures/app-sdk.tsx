import { cardFrom } from "@/src/modules/pm-room/server";
import { type ComponentType, createElement, useEffect, useSyncExternalStore } from "react";
import { act, fireEvent, screen } from "@testing-library/react";
import { vi } from "vitest";
import type { BigPlan, PlanPart } from "@/src/contracts/big-plan-schemas";
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import type { DiscoveryBriefRecord, GitDeliverySettings, PmGetProjectPassportOutput } from "@/src/contracts/pm-schemas";
import { gitDeliverySettingsSchema } from "@/src/contracts/pm-schemas";
import type { Work, WorkGetOutput } from "@/src/contracts/work-schemas";

/**
 * BB's side of a screen. Use it with
 * `vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk)`.
 */
type Answer = unknown | ((input: never) => unknown);
const listeners = new Set<(payload: unknown) => void>();
/** Taken before a test replaces the clock. */
const afterWhatIsPlanned = setImmediate;
/** Taken before a test loads the page anew: the screens it imported stay with these. */
const screensUnderTest = import("@/src/modules/pm-room/ui/shelves");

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
  /** Whether the events of the hub arrive. Changed with `setConnection`. */
  connection: "connected" as "connected" | "connecting" | "reconnecting",
  providers: [] as { id: string }[],
  projects: [] as { id: string; name: string }[],
  /** The files the screens lead to. */
  fileLinks: [] as string[],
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
  bb.connection = "connected";
  bb.providers = [];
  bb.projects = [];
  bb.fileLinks = [];
  for (const go of Object.values(bb.navigate)) go.mockReset();
  bb.answers = {
    handoffListPipelines: [], handoffGetStatus: { pipeline: null, stageThreads: [] }, pmListDiscoveryBriefs: [], pmListConnectedSections: [], playbookList: [],
    dreamerGetDigest: { proposals: [], pendingCount: 0, latestRun: null, tasteCounts: { approved: 0, rejected: 0 } },
    m9GetOverview: { openUnblockCards: [], forgeArtifacts: [] }, pmGetWorldModel: null, status: null,
    bigPlanList: [], bigPlanGet: null,
    modelsInUse: ({ roleModels }: { roleModels: object }) => roleModels,
    projectSettingsGet: { isOwn: false, changes: {}, carefulPaths: [], settings: null, section: null, isOfWholeProject: false },
    pmGetProjectPassport: ({ projectId }: { projectId: string }) => passport(projectId),
  };
}

/** A screen as BB mounts it. Only the props a test is about are given. */
export const slot = (screen: unknown, props: Record<string, unknown> = {}) =>
  createElement(screen as ComponentType<Record<string, unknown>>, props);

export const callsOf = (method: string) => bb.calls.filter((call) => call.method === method).map(({ input }) => input);

/** Tells every screen that something changed, as the hub does. */
export const announce = (payload: unknown): Promise<void> =>
  act(async () => {
    for (const listener of [...listeners]) listener(payload);
    // The screens gather news for a moment. No test has to wait for it.
    (await screensUnderTest).readNewsNow();
    await new Promise<void>((resolve) => { afterWhatIsPlanned(() => resolve()); });
  });

const onConnection = new Set<() => void>();
export const setConnection = (state: typeof bb.connection): Promise<void> =>
  act(async () => {
    bb.connection = state;
    for (const listener of [...onConnection]) listener();
  });

/** Opens a line of the panel as a press on it does. What is inside is built only then. */
export function unfold(title: string): void {
  const details = screen.getByText(title).closest("details")!;
  details.open = true;
  fireEvent(details, new Event("toggle"));
}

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

const answerTo = async (method: string, input: Record<string, unknown>): Promise<unknown> => {
  const answer = bb.answers[method];
  if (answer === undefined) throw new Error("nobody answers " + method);
  return typeof answer === "function" ? (answer as (given: unknown) => unknown)(input) : answer;
};

/** The hub puts one answer together from the runs, plans and proposals a test has given. Its own rules are tested with it. */
async function workGet({ projectId, known }: { projectId: string | null; known?: string }): Promise<WorkGetOutput> {
  const of = projectId === null ? {} : { projectId };
  const runs = async (input: object): Promise<HandoffPipelineRecord[]> => await answerTo("handoffListPipelines", { ...input, ...of }) as HandoffPipelineRecord[];
  const statuses = ["awaiting_human", "running", "paused", "completed", "failed", "closed"];
  const unread: Work["unread"] = [];
  const part = async <T,>(what: Work["unread"][number]["what"], read: Promise<T>, none: T): Promise<T> => read.catch((error: Error) => {
    unread.push({ what, why: error.message });
    return none;
  });
  const [byStatus, toRelease, plans, proposals] = await Promise.all([
    part("runs", Promise.all(statuses.map((status) => runs({ status, limit: ["awaiting_human", "running", "paused"].includes(status) ? 200 : 50 }))), []), runs({ waitsForRelease: true, limit: 200 }).catch(() => []),
    part("plans", answerTo("bigPlanList", of) as Promise<BigPlan[]>, []), part("proposals", answerTo("pmListDiscoveryBriefs", { status: "awaiting_approval", ...of }) as Promise<DiscoveryBriefRecord[]>, []),
  ]);
  const finished = new Map([...toRelease, ...byStatus.slice(3).flat()].map((run) => [run.runId, run]));
  const work = {
    open: byStatus.slice(0, 3).flat(), isCut: byStatus.slice(3).some((list) => list.length === 50), plans, proposals, unread,
    finished: [...finished.values()].sort((left, right) => (right.completedAt ?? right.updatedAt) - (left.completedAt ?? left.updatedAt)),
  };
  const version = JSON.stringify(work);
  return { version, work: version === known ? null : work };
}

const rpc = {
  call: async (method: string, input: Record<string, unknown>) => {
    bb.calls.push({ method, input });
    return method === "workGet" && bb.answers[method] === undefined ? workGet(input as never) : answerTo(method, input);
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
  useRealtimeConnectionState: () =>
    useSyncExternalStore((listener) => { onConnection.add(listener); return () => { onConnection.delete(listener); }; }, () => bb.connection),
  experimental_ProviderModelPicker: function ModelPicker({ value, onChange }: { value: { providerId: string; model: string }; onChange: (next: unknown) => void }) {
    // The real one does this too: shown without a model it knows, it reports its first one by itself.
    useEffect(() => { if (value.model === "") onChange({ ...value, model: "m-first", reasoningLevel: "high" }); });
    return <button type="button" onClick={() => onChange({ ...value, model: "m-new", reasoningLevel: "high" })}>Выбор модели {value.providerId}</button>;
  },
  experimental_Icon: nothing,
  experimental_ProviderIcon: nothing,
  UrlLink: (props: Record<string, unknown>) => createElement("a", props),
  experimental_FileLink: ({ target }: { target: { path: string } }) => { bb.fileLinks.push(target.path); return null; },
  Markdown: nothing,
};

export function passport(projectId: string, extra: Partial<PmGetProjectPassportOutput> = {}): PmGetProjectPassportOutput {
  return {
    projectId, connected: true, onboarded: true, mode: "brownfield", workspaceRoot: "/work/" + projectId, hostId: "host-" + projectId,
    detectedStacks: [], entryPoints: [], productSummary: "", architectureSummary: "", noGos: [], adrCount: 0,
    roadmapMilestones: [], ideasCount: 0, ideas: [], readiness: null, structure: null, forOwner: null, inheritedFrom: null, carefulPaths: [], carefulAbove: null, languages: null, hasLayoutRules: false, hasAgentsFile: false, setupAside: [], projectsInside: [],
    // As the hub puts it together while nothing was written on it.
    card: cardFrom([], { forOwner: extra.forOwner ?? null, productSummary: extra.productSummary ?? "", noGos: extra.noGos ?? [], file: "a" }), hasAiFactory: false, wikiPaths: { productMap: "a", architecture: "b", roadmap: "c", ideas: "d", inFlight: "e" }, ...extra,
  };
}

export function planPart(partId: string, extra: Partial<PlanPart> = {}): PlanPart {
  return {
    partId, title: "Часть " + partId, kind: "build", task: "Build " + partId + ".", doneWhen: ["It works"], dependsOn: [], routeKind: "feature", workType: "backend",
    status: "waiting", waitsFor: null, runId: null, attempts: 0, note: null, startedAt: null, askedAt: null, unheardSince: null, endedAt: null, toldAt: null, timesTold: 0, ...extra,
  };
}

export function bigPlan(extra: Partial<BigPlan> = {}): BigPlan {
  return {
    planId: "shop", projectId: "P", workspaceRoot: "/work/P", hostId: "host-P", parentThreadId: "A", title: "Магазин билетов", ownerWords: "I want a shop.",
    status: "running", branch: "plan/" + (extra.planId ?? "shop"), baseBranch: "main", startCommit: "a".repeat(40), parts: [planPart("P1"), planPart("P2")], createdAt: 1, updatedAt: 1, endedAt: null, endToldAt: null, ...extra,
  };
}

/** What a run of a plan carries with it. Its name says nothing: agents choose names freely. */
export function inPlan(planId: string, ofPlan: "part" | "whole" = "part", deliveryTarget: GitDeliverySettings["deliveryTarget"] = "open-pr"): Pick<HandoffPipelineRecord, "runWorkspace"> {
  const branch = "plan/" + planId;
  const settings = { ...gitDeliverySettingsSchema.parse({}), deliveryTarget, baseBranch: ofPlan === "part" ? branch : "main" };
  return { runWorkspace: { mode: "own", sourcePath: "/work/P", startBranch: branch, delivery: { settings, defaultBranch: "main", ofPlan } } };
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
