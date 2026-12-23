/** The card as it is shipped: the hub, the machine of the project, the tool of an agent and the calls of the screen. */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PmChangeProjectCardOutput, PmGetProjectPassportOutput } from "@/src/contracts/pm-schemas";
import type { ProjectCard } from "@/src/contracts/project-card-schemas";
import { repositoryWith } from "./support/projects";
import { copyReady } from "./support/ready-copy";
import { wholePlugin } from "./support/whole-plugin";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const MAP = "# Courses\n\nSells courses to beginners.\n\n## No-Gos\n\n- Never change prices without the owner\n";
const CODE = { ".gitignore": ".orchestrator/\n.ai-factory/\n", "apps/bot/src/a.ts": "export const a = 1;\n", "apps/web/src/w.ts": "export const w = 1;\n" };

function shop() {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "go-")));
  cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  copyReady(root, repositoryWith, CODE);
  mkdirSync(path.join(root, ".orchestrator/wiki"), { recursive: true });
  writeFileSync(path.join(root, ".orchestrator/wiki/PRODUCT-MAP.md"), MAP);
  const plugin = wholePlugin({ bot: { projectId: "P", folder: path.join(root, "apps", "bot") }, top: { projectId: "P", folder: root } });
  cleanups.push(plugin.close);
  const passport = (threadId: string) => plugin.rpc<PmGetProjectPassportOutput>("pmGetProjectPassport", { projectId: "P", threadId });
  const press = async (threadId: string, change: object) => {
    const { workspaceRoot, hostId } = await passport(threadId);
    return plugin.rpc<PmChangeProjectCardOutput>("pmChangeProjectCard", { projectId: "P", workspaceRoot, hostId, change });
  };
  return { root, plugin, passport, press };
}
const inWords = (card: ProjectCard | null) => card!.rules.map(({ state, text }) => state + ": " + text);

describe("the card of a program with several folders", () => {
  it("is one card: written from the chat of a part, read at the top, and decided by the owner", async () => {
    const { plugin, passport, press } = shop();
    plugin.state.said["bot"] = ["Подключи всё нужное", "и без меня ничего не рассылай клиентам"];
    const answer = await plugin.tool("graph_orchestrator_pm_card", {
      projectId: "P", links: [{ address: "@courses_bot" }],
      rules: [
        { kind: "ask_first", text: "Рассылки клиентам только с вашего согласия", ownerWords: "без меня ничего не рассылай клиентам" },
        { kind: "ask_first", text: "Новые уроки только после юриста", file: "NOTES.md" },
      ],
    }, "bot");
    expect(answer).toMatchObject({ noted: ["https://t.me/courses_bot", "Рассылки клиентам только с вашего согласия"], proposed: ["Новые уроки только после юриста"], notNoted: [] });

    const { card } = await passport("top");
    // Only the way to the page of the setup is another one from there.
    expect(card).toEqual(JSON.parse(JSON.stringify((await passport("bot")).card).replaceAll("../../.orchestrator", ".orchestrator")));
    expect(inWords(card)).toEqual(["proposed: Новые уроки только после юриста", "holds: Never change prices without the owner", "holds: Рассылки клиентам только с вашего согласия"]);

    const lawyer = card!.rules[0]!;
    expect(await press("bot", { do: "remove", id: lawyer.id })).toMatchObject({ ok: true, card: { takenBack: [{ id: lawyer.id }] } });
    expect(inWords((await passport("top")).card)).toHaveLength(2);
    expect(await press("top", { do: "keep", id: lawyer.id })).toMatchObject({ ok: false, reasonCode: "not_on_the_card" });
  });

  it("reaches the agents of a run: what the owner said, without what was only proposed", async () => {
    const { plugin, press } = shop();
    await press("top", { do: "add_rule", kind: "never", text: "Не удалять старые уроки" });
    await plugin.tool("graph_orchestrator_pm_card", { projectId: "P", rules: [{ kind: "never", text: "Не трогать шрифты" }] }, "bot");
    await plugin.rpc("handoffStartPipeline", { runId: "run", projectId: "P", routeKind: "research", workType: "research-docs", title: "Look", goal: "Look at src/a.ts.", parentThreadId: "bot" });
    const told = plugin.prompts.join("\n");
    expect(told).toContain("- Never: Не удалять старые уроки");
    expect(told).toContain("No-Gos: Never change prices without the owner");
    expect(told).not.toContain("Не трогать шрифты");
  });

  it("is looked for in no other folder while BB does not answer about the chat", async () => {
    const { plugin, passport } = shop();
    await passport("top");
    plugin.state.isMute = true;
    const answer = await plugin.tool("graph_orchestrator_pm_card", { projectId: "P", links: [{ address: "@courses_bot" }] }, "bot");
    expect(answer).toMatchObject({ notNoted: [{ reasonCode: "no_folder", message: expect.stringContaining("no other one was taken") as string }] });
    plugin.state.isMute = false;
    expect((await passport("top")).card!.links).toEqual([]);
  });

  it("is not written on while the machine of the project is silent", async () => {
    const { plugin } = shop();
    plugin.state.isAway = true;
    await expect(plugin.tool("graph_orchestrator_pm_card", { projectId: "P", links: [{ address: "@courses_bot" }] }, "bot")).rejects.toThrow();
  });
});
