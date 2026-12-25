// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appSdk, bb, resetBb, slot, v2Run } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", () => appSdk);

import { MAIN_PAGE, MainPage, placeInMainPage, subPathOf } from "@/src/modules/pm-room/ui";

beforeEach(() => {
  resetBb();
  bb.projects = [{ id: "P", name: "Магазин" }];
});

afterEach(() => {
  cleanup();
});

describe("the runs of every project on the main page", () => {
  it("groups runs by awaiting_human, waiting for release, active, and finished, and opens the chosen run", async () => {
    const waiting = v2Run({ runId: "r-wait", title: "Ждёт ответа", status: "awaiting_human", stopReason: "review_limit" });
    const active = v2Run({ runId: "r-act", title: "Идёт сейчас", status: "running", stage: "code_slices" });
    const done = v2Run({ runId: "r-done", title: "Завершено", status: "completed", stage: "deliver_run", completedAt: 500 });
    bb.answers["v2ListRuns"] = [waiting, active, done];

    render(slot(MainPage, { subPath: "" }));
    await screen.findByText("Ждёт ответа");
    expect(screen.getByText("Ждут вас")).toBeTruthy();
    expect(screen.getByText("Идут сейчас")).toBeTruthy();
    expect(screen.getByText("Законченные")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Ждёт ответа/ }));
    expect(bb.navigate.toPluginPanel).toHaveBeenCalledWith(MAIN_PAGE, { subPath: subPathOf({ tab: "runs", runId: "r-wait" }) });
  });

  it("parses and builds main page subpaths cleanly", () => {
    const path = subPathOf({ tab: "runs", runId: "run-42" });
    expect(placeInMainPage(path)).toEqual({ tab: "runs", runId: "run-42" });
  });
});
