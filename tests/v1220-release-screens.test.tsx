// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appSdk, bb, callsOf, resetBb, slot, v2Run } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", () => appSdk);

import { controlsOf, GraphOrchDirectiveCard } from "@/src/modules/pm-room/ui";

beforeEach(() => {
  resetBb();
});
afterEach(() => {
  cleanup();
});

const prDelivery = (goesLive: boolean, releasedAt: number | null = null) => ({
  ok: true,
  skipped: false,
  branchName: "feat/x",
  baseBranch: "main",
  commitSha: "a".repeat(40),
  pushed: true,
  prUrl: "https://github.com/org/repo/pull/7",
  prCommented: false,
  mergedToBase: false,
  branchDeleted: false,
  worktreeCleaned: true,
  summary: "PR opened",
  pullRequest: {
    url: "https://github.com/org/repo/pull/7",
    commit: "a".repeat(40),
    baseBranch: "main",
    goesLive,
    releasedAt,
  },
});

describe("the release button and its sentence in v2 UI", () => {
  it("explains whether releasing goes straight to production or into the main branch", () => {
    const liveRun = v2Run({ status: "completed", stage: "deliver_run", delivery: prDelivery(true) });
    const mainOnlyRun = v2Run({ status: "completed", stage: "deliver_run", delivery: prDelivery(false) });
    const releasedRun = v2Run({ status: "completed", stage: "deliver_run", delivery: prDelivery(true, 999) });

    expect(controlsOf(liveRun).controls[0]).toMatchObject({
      action: "release",
      label: "Выложить",
      says: expect.stringContaining("продакшен"),
    });
    expect(controlsOf(mainOnlyRun).controls[0]).toMatchObject({
      action: "release",
      label: "Выложить",
      says: "Изменения войдут в основную ветку проекта.",
    });
    expect(controlsOf(releasedRun).controls).toEqual([]);
  });

  it("asks for confirmation on «Выложить» and calls v2ReleaseRun", async () => {
    const waiting = v2Run({ runId: "run-rel", status: "completed", stage: "deliver_run", delivery: prDelivery(true) });
    bb.answers["v2GetRun"] = { kind: "v2", run: waiting, stages: [] };
    bb.answers["v2ReleaseRun"] = {
      ok: true,
      reasonCode: "ok",
      run: v2Run({ runId: "run-rel", status: "completed", stage: "deliver_run", delivery: prDelivery(true, 1234) }),
    };

    render(slot(GraphOrchDirectiveCard, { attributes: { run: "run-rel" } }));
    const btn = await screen.findByRole("button", { name: "Выложить" });
    fireEvent.click(btn);
    expect(screen.getByText("Выложить прямо сейчас?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Да, выложить" }));
    await waitFor(() => expect(callsOf("v2ReleaseRun")).toEqual([{ runId: "run-rel" }]));
    await screen.findByText("Выложено в основную ветку.");
  });
});
