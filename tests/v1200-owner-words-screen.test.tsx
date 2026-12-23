// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { PmWorldModelTab } from "@/src/modules/pm-room/ui";
import { bb, brief, callsOf, resetBb } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async () => (await import("./fixtures/app-sdk")).appSdk);

beforeEach(resetBb);
afterEach(cleanup);

it.each([[{ ownerWords: "Почини цену." }, "Почини цену."], [{}, undefined]])("a run started from a proposal gets the words of the owner: %o", async (more, sent) => {
  const proposal = brief({ selectedOptionId: "B", ...more });
  bb.page = { projectId: "P", threadId: null };
  bb.answers["pmListDiscoveryBriefs"] = [proposal];
  bb.answers["pmApproveDiscoveryBrief"] = { ok: true, blockingReasons: [], brief: { ...proposal, status: "approved", handoffRunId: "run-1" } };
  bb.answers["handoffStartPipeline"] = { ok: true, reasonCode: "started", pipeline: null };
  render(<PmWorldModelTab />);
  fireEvent.click(await screen.findByRole("button", { name: "Одобрить и запустить" }));
  await screen.findByText("Работа запущена: Invented brief");
  expect(callsOf("handoffStartPipeline")[0]!["ownerWords"]).toBe(sent);
});
