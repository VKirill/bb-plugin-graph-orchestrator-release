// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appSdk, bb, resetBb, slot, v2Run } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", () => appSdk);

import { GraphOrchDirectiveCard, ThreadRightSidebarPanel } from "@/src/modules/pm-room/ui";

beforeEach(() => {
  resetBb();
  bb.projectOfThread["thr-1"] = "P";
});

afterEach(() => {
  cleanup();
});

describe("v2 run directive card and thread sidebar screens", () => {
  it("renders the 4 steps, slice progress, and saved lesson on a completed v2 run card", async () => {
    const completed = v2Run({
      runId: "run-done",
      title: "Калькулятор",
      status: "completed",
      stage: "deliver_run",
      slices: [{ id: "s1", title: "Core", task: "Build", ownsPaths: ["src/a.ts"], dependsOn: [], doneWhen: ["ok"] }],
      currentSliceIndex: 1,
      completedAt: 5000,
      data: { blockers: [], repairedDefects: [], lesson: "Check NaN division before formatting.", ownerNeed: null, ownerAnswer: null },
    });
    bb.answers["v2GetRun"] = { kind: "v2", run: completed, stages: [] };

    render(slot(GraphOrchDirectiveCard, { attributes: { run: "run-done" } }));
    await screen.findByText("Калькулятор");
    expect(screen.getByText("1. План")).toBeTruthy();
    expect(screen.getByText("2. Код и тесты")).toBeTruthy();
    expect(screen.getByText("3. Проверка")).toBeTruthy();
    expect(screen.getByText("4. Доставка")).toBeTruthy();
    expect(screen.getByText(/Check NaN division before formatting/)).toBeTruthy();
  });

  it("renders a calm read-only archive stub for legacy v1.x runs", async () => {
    bb.answers["v2GetRun"] = { kind: "legacy_v1", runId: "old-v1-run" };
    render(slot(GraphOrchDirectiveCard, { attributes: { run: "old-v1-run" } }));
    await screen.findByText("Запуск прошлой версии — архив");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows project runs and saved lessons in the right sidebar panel", async () => {
    const run = v2Run({ runId: "run-side", title: "Сайдбар-запуск", status: "running", stage: "code_slices" });
    bb.answers["v2ListRuns"] = [run];
    bb.answers["v2GetRun"] = { kind: "v2", run, stages: [] };
    bb.answers["v2ListLessons"] = [{ runId: "run-prev", projectId: "P", sectionKey: "", lesson: "Run tests before PR.", createdAt: 100 }];

    render(slot(ThreadRightSidebarPanel, { threadId: "thr-1" }));
    await screen.findByText("Сайдбар-запуск");
    fireEvent.click(screen.getByRole("tab", { name: "Уроки" }));
    await screen.findByText("Run tests before PR.");
  });

  it("shows 1/1 for a completed single-slice run with currentSliceIndex 0 and hides unsaved lessons before completion", async () => {
    const completed = v2Run({
      runId: "run-one-slice",
      title: "Один кусок",
      status: "completed",
      stage: "deliver_run",
      slices: [{ id: "core", title: "Core", task: "Build", ownsPaths: ["src/a.ts"], dependsOn: [], doneWhen: ["ok"] }],
      currentSliceIndex: 0,
      completedAt: 5000,
    });
    bb.answers["v2GetRun"] = { kind: "v2", run: completed, stages: [] };

    const { unmount } = render(slot(GraphOrchDirectiveCard, { attributes: { run: "run-one-slice" } }));
    await screen.findByText("Один кусок");
    expect(screen.getByText(/кусков: 1\/1/)).toBeTruthy();
    unmount();

    const failedDelivery = v2Run({
      runId: "run-failed-delivery",
      title: "Не доставлен",
      status: "awaiting_human",
      stage: "deliver_run",
      stopReason: "delivery_failed",
      data: { blockers: [], repairedDefects: ["bug"], lesson: "Not saved yet.", ownerNeed: null, ownerAnswer: null },
    });
    bb.answers["v2GetRun"] = { kind: "v2", run: failedDelivery, stages: [] };

    render(slot(GraphOrchDirectiveCard, { attributes: { run: "run-failed-delivery" } }));
    await screen.findByText("Не доставлен");
    expect(screen.queryByText(/Not saved yet/)).toBeNull();
  });
});
