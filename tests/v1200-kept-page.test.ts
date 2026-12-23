import { expect, it } from "vitest";
import { compareWithKeptPage } from "@/src/modules/pm-room";

const page = (goal: string, ...noGos: string[]): string => ["# Shop", "", "## Product Goal", "", goal, "", "## No-Gos", "", ...noGos.map((noGo) => "- " + noGo), ""].join("\n");
const CARD = "Never charge a card", ORDERS = "Never delete orders";

it.each([
  ["no page is kept", null, { primaryGoal: "Sell", noGos: [CARD] }, [], []],
  ["both say the same, whatever the writing", page("**Sell.**", CARD + "."), { primaryGoal: "sell", noGos: [CARD] }, [], []],
  ["another goal", page("Sell", CARD), { primaryGoal: "Rent", noGos: [CARD] }, ["primaryGoal: Rent"], []],
  ["another prohibition instead", page("Sell", CARD), { primaryGoal: "Sell", noGos: [ORDERS] }, ["noGo: " + ORDERS], [CARD]],
  ["one the call forgets", page("Sell", CARD, ORDERS), { primaryGoal: "Sell", noGos: [ORDERS] }, [], [CARD]],
  ["none named at all", page("Sell", CARD), { primaryGoal: "Sell" }, [], [CARD]],
] as const)("a setup is compared with the page that stays: %s", (_name, kept, request, notOnPage, noGosNotInRequest) => {
  expect(compareWithKeptPage(request, kept)).toEqual({ notOnPage, noGosNotInRequest });
});
