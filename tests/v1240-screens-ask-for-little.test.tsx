// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { announce, appSdk, bb, callsOf, resetBb, slot, v2Run } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", () => appSdk);

import { GraphOrchDirectiveCard, MainPage } from "@/src/modules/pm-room/ui";

beforeEach(() => {
  resetBb();
});

afterEach(() => {
  cleanup();
});

describe("what v2 screens ask of the hub", () => {
  it("MainPage loads all runs in a single v2ListRuns call and refreshes on v2.* realtime events", async () => {
    bb.answers["v2ListRuns"] = [v2Run({ runId: "r-1", title: "Первая работа" })];
    render(slot(MainPage, { subPath: "" }));
    await screen.findByText("Первая работа");
    expect(callsOf("v2ListRuns")).toHaveLength(1);

    bb.answers["v2ListRuns"] = [v2Run({ runId: "r-1", title: "Обновлённая работа" })];
    await announce({ type: "v2.run.updated", runId: "r-1" });
    await screen.findByText("Обновлённая работа");
    expect(callsOf("v2ListRuns")).toHaveLength(2);
  });

  it("GraphOrchDirectiveCard ignores realtime events for other runs and reloads only for its own runId", async () => {
    bb.answers["v2GetRun"] = { kind: "v2", run: v2Run({ runId: "r-own", title: "Свой запуск" }), stages: [] };
    render(slot(GraphOrchDirectiveCard, { attributes: { run: "r-own" } }));
    await screen.findByText("Свой запуск");
    expect(callsOf("v2GetRun")).toHaveLength(1);

    // Event for another run should not trigger a refetch
    await announce({ type: "v2.run.updated", runId: "r-other" });
    expect(callsOf("v2GetRun")).toHaveLength(1);

    // Event for this run triggers a refetch
    await announce({ type: "v2.run.updated", runId: "r-own" });
    await waitFor(() => expect(callsOf("v2GetRun")).toHaveLength(2));
  });
});
