// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import type { ProjectCard } from "@/src/contracts/project-card-schemas";
import { PART_NOTES } from "@/src/modules/big-plan";
import { GraphPlanDirectiveCard } from "@/src/modules/big-plan/ui";
import { HandoffPipelinePanel } from "@/src/modules/execution-pool/ui";
import {
  GraphOrchDirectiveCard, MainPage, OrchestratorSettingsSection, PmAbcInteractionForm, PmComposerControls, PmWorldModelTab, ThreadRightSidebarPanel,
} from "@/src/modules/pm-room/ui";
import { note, overview } from "./fixtures/memory";
import { bb, bigPlan, brief, composerOf, inPlan, passport, pipeline, planPart, resetBb, slot, stageThread } from "./fixtures/app-sdk";

vi.mock("@get-bb/plugin-sdk/app", async (original) => ({ ...await original<object>(), ...(await import("./fixtures/app-sdk")).appSdk }));

/** What the test data brings along, and names that have no Russian form. */
const NOT_OURS = [
  "Invented run", "Do it.", "Blue or green?", "Invented brief", "Way A", "Way B", "Do it the A way", "Do it the B way", "Never delete orders",
  "slower with A", "slower with B", "Feature-Sliced", "Env Catalog", "Threads, Telegram", "code-critic", "merge_judge", "review_fanout",
];
/** Two Latin words in a row are a sentence nobody translated. One alone may be a name: BB, Git, RepoWise. */
const FOREIGN = /[A-Za-z]{2,}[ ,]+[A-Za-z]{2,}/;

function foreignTexts(root: Element): string[] {
  const texts: string[] = [];
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) texts.push(walk.currentNode.textContent ?? "");
  for (const element of Array.from(root.querySelectorAll("*"))) {
    for (const name of ["aria-label", "title", "placeholder"]) texts.push(element.getAttribute(name) ?? "");
  }
  return texts.filter((text) => FOREIGN.test(NOT_OURS.reduce((rest, known) => rest.split(known).join(" · "), text)));
}

/** A placeholder vanishes with the first letter and a state is no name, so neither counts. */
function namelessControls(root: Element): string[] {
  return Array.from(root.querySelectorAll<HTMLInputElement>("button, input, select, textarea")).filter((control) =>
    !control.getAttribute("aria-label") && !Array.from(control.labels ?? []).some((label) => label.textContent?.trim()) &&
    (control.tagName !== "BUTTON" || !control.textContent?.trim())).map((control) => control.outerHTML.slice(0, 120));
}

const SETTINGS = {
  roleModels: { "code-worker": { providerId: "p1", model: "m", reasoningLevel: "high" } }, maxParallelWorkers: 2, defaultQualityLoopMode: "blockers-only",
  envCatalogStatus: {}, slopFreeZones: [], envCatalogBindings: ["KEY"], allowGreenAutoAdvance: true,
  nightlyDistillerEnabled: true, nightReviewerModel: "m", shadowDecisionsEnabled: false, repowiseUrl: "u", gitnexusUrl: "u",
};

/** A part in every state, and everything a plan may ask of the owner. */
const PLAN = bigPlan({ parts: [
  planPart("P1", { status: "done" }), planPart("P2", { status: "working", runId: "shop-p2-1" }), planPart("P3", { status: "stuck", waitsFor: "agent" }), planPart("P4"),
  planPart("P5", { kind: "outside", status: "working", waitsFor: "agent" }), planPart("P6", { kind: "owner", task: "Оплатите домен.", status: "working", waitsFor: "owner" }),
  planPart("P7", { status: "stuck", waitsFor: "owner", note: "Its run failed twice." }), planPart("P8", { status: "stuck", waitsFor: "owner", note: "Какая валюта?" }),
  planPart("whole", { status: "stuck", waitsFor: "owner", runId: "shop-whole-1", note: PART_NOTES.needs_yes }),
] });

/** A card with a line of every kind. The rule for agents is English and must not be shown. */
const from = { by: "agent" as const, at: 1, file: "NOTES.md", threadId: null, words: null };
const CARD: ProjectCard = {
  about: "Магазин открыток",
  links: [{ id: "link:0000000000000001", kind: "telegram_bot", url: "https://t.me/shop_bot", label: null, origin: from, isNew: true }],
  rules: [
    { id: "rule:0000000000000001", kind: "never", text: "Не менять цены", detail: "Never edit the price list", state: "holds", origin: { ...from, by: "setup" } },
    { id: "rule:0000000000000002", kind: "ask_first", text: "Удалять клиентов", detail: null, state: "proposed", origin: from },
  ],
  takenBack: [{ id: "rule:0000000000000003", text: "Только после юриста", detail: "Only after a lawyer" }],
  removedLinks: [{ id: "link:0000000000000002", url: "https://shop.ru" }],
};

beforeEach(() => {
  resetBb();
  bb.page = { projectId: "P", threadId: null };
  bb.projectOfThread = { A: "P" };
  bb.composer = composerOf("A", "P");
  Object.assign(bb.answers, {
    bigPlanGet: PLAN, bigPlanList: [PLAN],
    settingsGet: SETTINGS, status: { runtimeMode: "stock", pluginVersion: "1", vkCapabilities: {} }, pmListDiscoveryBriefs: [brief()],
    pmGetComposerPrefs: { participationMode: "pm-and-graph" },
    handoffListPipelines: ({ status }: { status: string }) => (status === "awaiting_human" ? [pipeline()] : []),
    handoffGetStatus: ({ runId }: { runId: string }) => (runId === "shop-whole-1" ? { pipeline: pipeline({ runId, ...inPlan("shop", "whole") }), stageThreads: [] } : { pipeline: pipeline({ setAside: [] }), stageThreads: [stageThread("review_fanout", "code-critic"), stageThread("merge_judge", "code-critic")] }),
    pmGetProjectPassport: passport("P", { card: CARD }), memoryListWiki: [note()], distillerGetOverview: overview(),
    nightReviewerListLessons: { lessons: [], variants: [], latestNight: null },
    pmGetWorldModel: { initialized: true, syncedAt: 0, productMapMarkdown: "", architectureMarkdown: "", inFlightMarkdown: "", featureIds: [], noGos: [], slopFreeZonePatterns: [], adrSummaries: [] },
  });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(cleanup);

/** Some lines build what is inside them only when they are opened, and there may be more of them inside. */
async function openEveryFold(): Promise<void> {
  for (let closed = document.querySelectorAll<HTMLDetailsElement>("details:not([open])"); closed.length > 0; closed = document.querySelectorAll("details:not([open])")) {
    for (const details of Array.from(closed)) {
      details.open = true;
      fireEvent(details, new Event("toggle"));
    }
    await act(async () => undefined);
  }
}

const interaction = { interaction: { id: "i", threadId: "A", title: "Выбор", payload: { brief: brief() }, createdAt: 1, expiresAt: null }, submit: vi.fn(), cancel: vi.fn() };
const SCREENS: [string, () => void | Promise<void>][] = [
  ["chat card", () => { render(slot(GraphOrchDirectiveCard, { attributes: { run: "run" }, message: { id: "m" } })); }],
  ["chat card without a run", () => { render(slot(GraphOrchDirectiveCard, { attributes: { run: "" }, message: { id: "m" } })); }],
  ["plan card", () => { render(slot(GraphPlanDirectiveCard, { attributes: { id: "shop" }, message: { id: "m", threadId: "B" } })); }],
  ["full panel", () => { render(<HandoffPipelinePanel runId="run" />); }],
  ["variants", () => { render(slot(PmAbcInteractionForm, interaction)); }],
  ["settings", () => { render(<OrchestratorSettingsSection />); }],
  ["PM room", () => { render(<PmWorldModelTab />); }],
  ...["", "runs/run", "project", "memory", "night"].map((subPath): [string, () => void] => ["main page, " + subPath, () => {
    render(slot(MainPage, { subPath }));
  }]),
  ["main page without runs", () => { bb.answers["handoffListPipelines"] = []; render(slot(MainPage, { subPath: "" })); }],
  ["memory without a project", () => { bb.page = { projectId: null, threadId: null }; render(slot(MainPage, { subPath: "memory" })); }],
  ["message field", () => { render(<PmComposerControls />); fireEvent.click(document.querySelector(".go-composer-trigger")!); }],
  ...["Сейчас", "Проект", "Настройки"].map((name): [string, () => Promise<void>] => ["side panel, " + name, async () => {
    render(slot(ThreadRightSidebarPanel, { threadId: "A" }));
    fireEvent.click(screen.getByRole("tab", { name }));
    await act(async () => undefined);
    for (const more of screen.queryAllByRole("button", { name: "+ добавить" })) fireEvent.click(more);
    await openEveryFold();
    for (const more of screen.queryAllByRole("button", { name: "+ Добавить сценарий" })) fireEvent.click(more);
  }]),
];

describe("what the owner reads", () => {
  it.each(SCREENS)("is Russian, and every control has a name: %s", async (_name, open) => {
    await open();
    await act(async () => undefined);
    await act(async () => undefined);
    expect(document.body.textContent!.length).toBeGreaterThan(20);
    expect(foreignTexts(document.body)).toEqual([]);
    expect(namelessControls(document.body)).toEqual([]);
  });

  it("is Russian in the menus of BB too", async () => {
    const { default: app } = await import("@/app");
    const { navPanels, settingsSections, messageDirectives } = await loadPluginApp(app);
    expect(messageDirectives.map(({ id }) => id)).toEqual(["graph-orch", "graph-plan"]);
    const titles = [...navPanels.map(({ title }) => title ?? ""), ...settingsSections.flatMap(({ title, description }) => [title ?? "", description ?? ""])];
    expect(titles.length).toBeGreaterThan(2);
    expect(titles.filter((title) => !/[а-я]/i.test(title))).toEqual([]);
  });
});
