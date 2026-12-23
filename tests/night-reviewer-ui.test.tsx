// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SleepDistillerTab } from "@/src/modules/memory-hub/ui";
import { NightLessonsCard } from "@/src/modules/night-reviewer/ui";
import { OrchestratorSettingsSection } from "@/src/modules/pm-room/ui";
import type { NightLessonRecord, NightReviewNightSummary } from "@/src/contracts/night-reviewer-schemas";
import { overview } from "./fixtures/memory";

const { rpc, toThread, toCompose } = vi.hoisted(() => ({ rpc: { call: vi.fn() }, toThread: vi.fn(), toCompose: vi.fn() }));
vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => rpc,
  useBbNavigate: () => ({ toThread, toCompose }),
  useRealtime: () => undefined,
  experimental_useProviders: () => ({ providers: [], status: "ready" }),
  experimental_ProviderModelPicker: () => null,
  experimental_Icon: () => null,
  experimental_ProviderIcon: () => null,
}));

const night: NightReviewNightSummary = {
  nightId: "today", status: "completed", startedAt: 1000, completedAt: 2000, model: "test",
  runsRead: 4, newLessons: 1, repeats: 2, skipped: 1, dryRun: false, error: null, skipReason: null,
  skippedRuns: [{ runId: "waiting", reason: "unchanged evidence" }],
};

function lesson(lessonId: string, patch: Partial<NightLessonRecord> = {}): NightLessonRecord {
  return {
    lessonId, nightId: "today", runIds: ["sample-run"], runCount: 1, relatedTo: null,
    ownerRu: "Сначала проверьте резервную копию.", createdAt: 1001, updatedAt: 1001,
    title: "Check backup", when: "Before migration", cause: "Backup was incomplete",
    rule: "Check backup first", target: "agent", scope: "universal", evidence: ["s1"], hidden: false,
    ...patch,
  };
}

beforeEach(() => {
  toThread.mockReset();
  rpc.call.mockReset().mockImplementation(async (name: string, input: unknown) => {
    switch (name) {
      case "distillerGetOverview": return { ...overview(), events: [], candidates: [] };
      case "settingsGet": return {
        roleModels: {}, autoEscalateFailures: 2, defaultQualityLoopMode: "blockers-only",
        maxParallelWorkers: 3,
        allowGreenAutoAdvance: true, slopFreeZones: [], nightlyDistillerEnabled: true,
        nightReviewerModel: "claude-haiku-5-5", repowiseUrl: "local", gitnexusUrl: "local",
        envCatalogBindings: [], envCatalogStatus: {},
      };
      case "settingsUpdate": return { ...await rpc.call("settingsGet", null) as object, ...input as object };
      case "status": return null;
      case "nightReviewerListLessons": return { lessons: [lesson("one")], variants: [], latestNight: night };
      case "nightReviewerHideLesson": return { ok: true, lesson: lesson("one", { hidden: true }) };
      case "handoffGetStatus": return { pipeline: { parentThreadId: "sample-thread", title: "Проверка", status: "failed" } };
      default: throw new Error(name);
    }
  });
});
afterEach(cleanup);

describe("owner night review", () => {
  it("mounts in the distiller, reports the last night and refreshes with the tab", async () => {
    render(<SleepDistillerTab />);
    const line = await screen.findByText(/Прочитано запусков 4/);
    expect(line.textContent).toContain("Новых уроков 1 · Повторов 2 · Пропущено 1");
    expect(screen.getByText(/Нет изменений с прошлого разбора/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Обновить" }));
    await waitFor(() => expect(rpc.call.mock.calls.filter(([name]) => name === "nightReviewerListLessons")).toHaveLength(2));
  });

  it("groups transitive relations, prioritizes this night's repeats and links to the contributing run", async () => {
    rpc.call.mockResolvedValueOnce({ nightlyDistillerEnabled: true }).mockResolvedValueOnce({
      latestNight: night,
      lessons: [
        lesson("old", { nightId: "past", ownerRu: "Старый урок" }),
        lesson("root", { nightId: "past", ownerRu: "Родитель" }),
        lesson("child", { nightId: "past", relatedTo: "root", ownerRu: "Продолжение" }),
        lesson("repeat", { nightId: "past", relatedTo: "child", runCount: 2, runIds: ["past-run", "new-run"] }),
        lesson("hidden", { hidden: true, ownerRu: "Скрытый урок" }),
      ],
      variants: [{ lessonId: "repeat", nightId: "today", runId: "new-run" }],
    });
    render(<NightLessonsCard refreshKey={0} />);
    const group = await screen.findByRole("group", { name: "Связанные уроки" });
    expect(within(group).getAllByRole("article")).toHaveLength(3);
    expect(within(group).getAllByText("не проверено")).toHaveLength(3);
    expect(screen.getAllByRole("article")[0].textContent).toContain("встречалось 2 раза");
    expect(screen.queryByText("Скрытый урок")).toBeNull();
    expect(screen.getByText("Старый урок").closest("details")).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "Открыть запуск new-run" }));
    await waitFor(() => expect(toThread).toHaveBeenCalledWith("sample-thread", { split: true }));
    expect(rpc.call).toHaveBeenCalledWith("handoffGetStatus", { runId: "new-run" });
  });

  it("hides immediately and restores the lesson on either kind of RPC failure", async () => {
    render(<NightLessonsCard refreshKey={0} />);
    const button = await screen.findByRole("button", { name: "Неверно" });
    rpc.call.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ ok: false, lesson: null });
    fireEvent.click(button);
    expect(screen.queryByRole("article")).toBeNull();
    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await screen.findByRole("alert")).textContent).toContain("Не удалось скрыть");
      expect(screen.getByText("встречалось 1 раз")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Неверно" }));
    }
    await screen.findByText(/нет уроков для просмотра/);
    expect(rpc.call).toHaveBeenCalledWith("nightReviewerHideLesson", { lessonId: "one" });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("article")).toBeNull();
  });

  it("opens a request the owner can send, without touching a draft, and says it was opened", async () => {
    const prevention = { stage: "structure" as const, how: "One backup type that cannot be incomplete." };
    rpc.call.mockResolvedValueOnce({ nightlyDistillerEnabled: true })
      .mockResolvedValueOnce({ lessons: [lesson("one", { prevention })], variants: [], latestNight: night })
      .mockResolvedValueOnce({ ok: true, lesson: lesson("one", { prevention, takenAt: 5 }), section: { projectId: "proj-invented", hostId: "host", folder: "/work/cakes" } });
    render(<NightLessonsCard refreshKey={0} />);
    fireEvent.click(await screen.findByRole("button", { name: "Исключить ошибку" }));
    await screen.findByText("запрос уже открывали");
    expect(rpc.call).toHaveBeenCalledWith("nightReviewerTakeLesson", { lessonId: "one" });
    const [options] = toCompose.mock.calls[0] as [Record<string, unknown>];
    expect(options).toMatchObject({ projectId: "proj-invented", hostId: "host", split: true });
    expect(options["initialPrompt"]).toContain(prevention.how);
    // One project of BB may hold many repositories. The lesson comes from one of them.
    expect(options["initialPrompt"]).toContain("Папка проекта: /work/cakes");
    expect(options).not.toHaveProperty("experimental_replacePrompt");
  });

  it("distinguishes the first night, a disabled schedule, and a missing CLI login", async () => {
    const empty = { latestNight: null, lessons: [], variants: [] };
    rpc.call.mockResolvedValueOnce({ nightlyDistillerEnabled: true }).mockResolvedValueOnce(empty)
      .mockResolvedValueOnce({ nightlyDistillerEnabled: false }).mockResolvedValueOnce(empty)
      .mockResolvedValueOnce({ nightlyDistillerEnabled: true }).mockResolvedValueOnce({
        ...empty, latestNight: { ...night, skipReason: "no host has a working Claude CLI login (test)" },
      });
    const view = render(<NightLessonsCard refreshKey={0} />);
    await screen.findByText(/после первого ночного разбора/);
    view.rerender(<NightLessonsCard refreshKey={1} />);
    await screen.findByText(/Ночной разбор выключен/);
    view.rerender(<NightLessonsCard refreshKey={2} />);
    await screen.findByText(/Войдите в Claude CLI/);
  });

  it("saves the configured model through the existing settings form", async () => {
    render(<OrchestratorSettingsSection />);
    fireEvent.click(await screen.findByRole("tab", { name: /Память/ }));
    const field = screen.getByLabelText("Модель ночного разбора") as HTMLInputElement;
    expect(field.value).toBe("claude-haiku-5-5");
    fireEvent.change(field, { target: { value: "test-model" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await screen.findByText("Настройки сохранены.");
    expect(rpc.call).toHaveBeenCalledWith("settingsUpdate", expect.objectContaining({ nightReviewerModel: "test-model" }));
  });

  it("does not offer the two stored settings that nothing reads", async () => {
    render(<OrchestratorSettingsSection />);
    await screen.findByRole("tab", { name: /Память/ });
    // By their values: a label can be renamed, and then its absence would prove nothing.
    for (const stored of ["77", "4500"]) expect(screen.queryByDisplayValue(stored)).toBeNull();
    expect(screen.getByLabelText("Сколько агентов работают одновременно")).toBeTruthy();
    expect(screen.getByLabelText("Ночной разбор работ")).toBeTruthy();
  });
});
