import { type ComponentType, createElement, useEffect, useSyncExternalStore } from "react";
import { act, fireEvent, screen } from "@testing-library/react";
import { vi } from "vitest";
import { v2RunRecordSchema, type V2RunRecord } from "@/src/contracts/v2-schemas";

type Answer = unknown | ((input: never) => unknown);
const listeners = new Set<(payload: unknown) => void>();
const afterWhatIsPlanned = setImmediate;
const screensUnderTest = import("@/src/modules/pm-room/ui/shelves");

export const bb = {
  answers: {} as Record<string, Answer>,
  calls: [] as { method: string; input: Record<string, unknown> }[],
  page: { projectId: null as string | null, threadId: null as string | null },
  projectOfThread: {} as Record<string, string>,
  threadStatus: "ready" as "ready" | "loading" | "error",
  composer: null as FakeComposer | null,
  activeComposer: null as FakeComposer | null,
  connection: "connected" as "connected" | "connecting" | "reconnecting",
  providers: [] as { id: string }[],
  projects: [] as { id: string; name: string }[],
  fileLinks: [] as string[],
  navigate: { toThread: vi.fn(), toPluginPanel: vi.fn(), experimental_toSettings: vi.fn(), toCompose: vi.fn() },
  panel: { close: vi.fn(), openTab: vi.fn(() => true) },
};

export function resetBb(): void {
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
    v2ListRuns: [],
    v2GetRun: ({ runId }: { runId: string }) => ({ kind: "legacy_v1", runId }),
    v2ListLessons: [],
    status: null,
    modelsInUse: ({ roleModels }: { roleModels: object }) => roleModels,
    projectSettingsGet: { isOwn: false, changes: {}, carefulPaths: [], settings: null, section: null, isOfWholeProject: false },
  };
}

export const slot = (screenEl: unknown, props: Record<string, unknown> = {}) =>
  createElement(screenEl as ComponentType<Record<string, unknown>>, props);

export const callsOf = (method: string) => bb.calls.filter((call) => call.method === method).map(({ input }) => input);

export const announce = (payload: unknown): Promise<void> =>
  act(async () => {
    for (const listener of [...listeners]) listener(payload);
    (await screensUnderTest).readNewsNow();
    await new Promise<void>((resolve) => { afterWhatIsPlanned(() => resolve()); });
  });

const onConnection = new Set<() => void>();
export const setConnection = (state: typeof bb.connection): Promise<void> =>
  act(async () => {
    bb.connection = state;
    for (const listener of [...onConnection]) listener();
  });

export function unfold(title: string): void {
  const details = screen.getByText(title).closest("details")!;
  details.open = true;
  fireEvent(details, new Event("toggle"));
}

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

const rpc = {
  call: async (method: string, input: Record<string, unknown>) => {
    bb.calls.push({ method, input });
    return answerTo(method, input);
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
    useEffect(() => { if (value.model === "") onChange({ ...value, model: "m-first", reasoningLevel: "high" }); });
    return <button type="button" onClick={() => onChange({ ...value, model: "m-new", reasoningLevel: "high" })}>Выбор модели {value.providerId}</button>;
  },
  experimental_Icon: nothing,
  experimental_ProviderIcon: nothing,
  UrlLink: (props: Record<string, unknown>) => createElement("a", props),
  experimental_FileLink: ({ target }: { target: { path: string } }) => { bb.fileLinks.push(target.path); return null; },
  Markdown: nothing,
};

export function v2Run(extra: Partial<V2RunRecord> = {}): V2RunRecord {
  return v2RunRecordSchema.parse({
    runId: "run-1",
    projectId: "P",
    title: "Invented v2 run",
    goal: "Do it.",
    status: "running",
    stage: "code_slices",
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  });
}
