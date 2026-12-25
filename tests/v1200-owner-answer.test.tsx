// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appSdk, bb, callsOf, resetBb, slot, v2Run } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", () => appSdk);

import { GraphOrchDirectiveCard } from "@/src/modules/pm-room/ui";

beforeEach(() => {
  resetBb();
});

afterEach(() => {
  cleanup();
});

describe("owner answer text typed under awaiting_human stop", () => {
  it("sends the typed answer with seenUpdatedAt when clicking «Продолжить (+1 круг)» and clears the box", async () => {
    const waiting = v2Run({
      runId: "run-ask",
      title: "Нужен ответ",
      status: "awaiting_human",
      stage: "review_change",
      stopReason: "owner_needed",
      updatedAt: 77,
      data: {
        blockers: [{ problem: "Непонятен формат выгрузки", scenario: "Выгрузка CSV vs JSON" }],
        repairedDefects: [],
        lesson: null,
        ownerNeed: "Оставить старый формат CSV или перейти на JSON?",
        ownerAnswer: null,
      },
    });
    bb.answers["v2GetRun"] = { kind: "v2", run: waiting, stages: [] };
    bb.answers["v2ControlRun"] = {
      ok: true,
      reasonCode: "ok",
      run: v2Run({ runId: "run-ask", status: "running", stage: "review_change", updatedAt: 78 }),
    };

    render(slot(GraphOrchDirectiveCard, { attributes: { run: "run-ask" } }));
    await screen.findByText("Оставить старый формат CSV или перейти на JSON?");
    expect(screen.getByText("Непонятен формат выгрузки")).toBeTruthy();

    const box = screen.getByPlaceholderText(/Комментарий или ответ/) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "Переходим на JSON" } });
    fireEvent.click(screen.getByRole("button", { name: "Продолжить (+1 круг)" }));

    await waitFor(() =>
      expect(callsOf("v2ControlRun")).toEqual([
        { runId: "run-ask", action: "continue", seenUpdatedAt: 77, answer: "Переходим на JSON" },
      ]),
    );
    await waitFor(() => expect(box.value).toBe(""));
  });
});
