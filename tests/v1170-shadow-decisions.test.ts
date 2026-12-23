import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import type { ReviewFinding } from "@/src/contracts/stage-result-schemas";
import { redactForOutside } from "@/src/shared/redaction";
import { decisionInput, findingQuestions, routeQuestions, type DecisionAnswers } from "@/src/modules/execution-pool";
import {
  createGeminiDecisionsRepo, createShadowDecisionsService, createShadowDecisionsSqliteRepo, SHADOW_DECISIONS_MIGRATION_STATEMENTS,
} from "@/src/modules/execution-pool/server";

const cleanups: Array<() => unknown> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const RUN = { projectId: "proj", runId: "run-shadow", title: "Fix the total", goal: "The total is one cent off. password: hunter2222, ask me@shop.invalid" };
const finding = (effect: ReviewFinding["effect"]): ReviewFinding => ({ problem: "src/a.ts:1 wrong sum", scenario: "A buyer pays too much", effect });
const choice = (value: string, confidence: number): DecisionAnswers[string] => ({ type: "choice", choice: value, confidence });
const noul = (value: number): DecisionAnswers[string] => ({ type: "noul", noul: value, confidence: Math.max(value, 1 - value) });

describe("safeguards of an answer", () => {
  const [size, risk] = routeQuestions({ size: "normal", risk: "medium" });

  it("takes the heavier route when the model is not sure", () => {
    expect(size!.decide(choice("tiny", 0.9))).toBe("tiny");
    expect(size!.decide(choice("tiny", 0.69))).toBe("normal");
    expect(size!.decide(choice("large", 0.4))).toBe("large");
    expect([size!.decide(choice("huge", 1)), size!.decide(noul(1))]).toEqual([null, null]);
  });

  it("can raise the risk, never lower the one the files have", () => {
    expect([risk!.decide(noul(0.1)), risk!.decide(noul(0.4)), risk!.decide(noul(0.9))]).toEqual(["not_high", "high", "high"]);
    expect(routeQuestions({ size: "tiny", risk: "high" })[1]!.decide(noul(0))).toBe("high");
  });

  it("lets a finding go only when it is sure, and never one about data or access", () => {
    const decide = (today: ReviewFinding["effect"], answer: DecisionAnswers[string]) => findingQuestions("thr", [finding(today)])[0]!.decide(answer);
    expect(decide("ordinary_use", choice("rare_case", 0.9))).toBe("rare_case");
    expect(decide("ordinary_use", choice("rare_case", 0.6))).toBe("ordinary_use");
    expect(decide("data_loss", choice("rare_case", 0.99))).toBe("data_loss");
    expect(decide("rare_case", choice("breaks_existing", 0.5))).toBe("breaks_existing");
  });

  it("does not tell the model what the reviewer chose, and sends no secrets or addresses", () => {
    const { question } = findingQuestions("thr", [finding("rare_case")])[0]!;
    expect(question.instructions).not.toContain("rare_case");
    expect(decisionInput(RUN)).toContain("one cent off");
    expect(decisionInput(RUN)).not.toMatch(/hunter2222|me@shop/);
    const log = [
      "password: correcthorse", '{"password":"correct horse","user":1}', "пароль: солнышко", "Cookie: session=abcdef; csrf=zz", "Authorization: Basic abc def",
      "https://shop.invalid/reset?email=client%40shop.invalid&token=abc", "user@пример.рф", "C:\\\\Users\\\\TestUser\\\\demo", "C:\\Users\\Alice Smith\\demo",
      "deploy --password PROBE1 --yes", JSON.stringify({ message: JSON.stringify({ token: "PROBE2" }) }), "password: PROBE3 PROBE4", "postgres://user:PROBE5!x@db.example.org/app",
    ].join("\n");
    const key = "-----BEGIN PRIVATE KEY-----\nPROBE6\n-----END PRIVATE KEY-----";
    for (const text of [log, `PRIVATE_KEY="${key}"`, `вот ключ: ${key}`, `Here is the private key:\n${key}`, "password: |-\n  PROBE7\n  PROBE8\nnext: 1",
      "password:\n  PROBE9", "Пароль:\nPROBE10", '{"token":\n  "PROBE11"}', "tokens:\n  - PROBE12\n  - PROBE13\r\nsecret:\r\n\tPROBE14",
      'Database password:\nDB_PASSWORD="alpha,PROBE15"', 'secrets:\n\nDB_PASSWORD: "a;PROBE16"', JSON.stringify({ tokens: ["PROBE17", "PROBE18"], secret: { a: "PROBE19" } }, null, 2),
      JSON.stringify({ tokens: ["PROBE20", "PROBE21"] }), "tokens:\n- PROBE22\n- PROBE23", "password = PROBE24, PROBE25", "DEPLOY_TOKEN_" + "EU_BUILD_".repeat(20) + "ID=PROBE26"]) {
      expect(redactForOutside(text)).not.toContain("PROBE");
    }
    expect(redactForOutside(log)).not.toMatch(/correct|солнышко|abc|csrf=zz|client|пример|TestUser|Alice|Smith/);
    expect(redactForOutside("The token list is empty.\nToken: abc\nThe page stays white.")).toBe("The token list is empty.\nToken:[redacted]\nThe page stays white.");
    expect(redactForOutside("The total in src/total.ts:12 is wrong for 990 ₽.")).toBe("The total in src/total.ts:12 is wrong for 990 ₽.");
  });
});

it("hides secrets in a long text without holding the server up", () => {
  for (const piece of ["пароль", "token", "token ", "a.b", "password:\n", "secret\\", "ключ-", "x@"]) {
    const started = performance.now();
    redactForOutside(piece.repeat(20_000 / piece.length));
    expect(performance.now() - started, piece).toBeLessThan(1000);
  }
});

describe("the call", () => {
  const ask = async (fetchFn: typeof fetch, key: string | null = "secret-key") =>
    createGeminiDecisionsRepo({ getKey: () => Promise.resolve(key), fetchFn }).ask("text", { q0: { type: "noul", instructions: "Yes?" } });

  it("sends the key in a header only and reads the answers", async () => {
    let url = "";
    let init: RequestInit = {};
    const result = await ask((input, options) => {
      url = String(input);
      init = options ?? {};
      return Promise.resolve(Response.json({ answers: { q0: noul(0.8) }, usage: { total_tokens: 1 } }));
    });
    expect(result).toEqual({ ok: true, answers: { q0: noul(0.8) } });
    expect(url + String(init.body)).not.toContain("secret-key");
    expect(new Headers(init.headers).get("x-goog-api-key")).toBe("secret-key");
  });

  it("names a failure without the text of the service", async () => {
    expect(await ask(() => Promise.resolve(new Response("secret-key is wrong", { status: 403 })))).toEqual({ ok: false, error: "HTTP 403" });
    expect(await ask(() => Promise.reject(new DOMException("late", "TimeoutError")))).toEqual({ ok: false, error: "TimeoutError" });
    expect(await ask(() => Promise.resolve(Response.json({ answers: [] })))).toMatchObject({ ok: false });
    expect(await ask(() => Promise.reject(new Error("never called")), null)).toEqual({ ok: false, error: "no key" });
  });
});

describe("next to a run", () => {
  function setUp(isOn: boolean, answers: DecisionAnswers | null) {
    const db = new Database(":memory:");
    cleanups.push(() => db.close());
    for (const statement of SHADOW_DECISIONS_MIGRATION_STATEMENTS) db.exec(statement);
    let calls = 0;
    const service = createShadowDecisionsService({
      repo: createShadowDecisionsSqliteRepo({} as BbPluginApi, { db }),
      model: {
        ask: () => {
          calls += 1;
          return Promise.resolve(answers === null ? { ok: false as const, error: "TimeoutError" } : { ok: true as const, answers });
        },
      },
      isOn: () => Promise.resolve(isOn),
    });
    const settled = () => new Promise((resolve) => setImmediate(resolve));
    return { service, settled, calls: () => calls };
  }

  it("keeps only the answers about the last form of a review", async () => {
    const { service, settled } = setUp(true, { q0: choice("rare_case", 0.95), q1: choice("rare_case", 0.95) });
    service.findings(RUN, "thr", [finding("ordinary_use"), finding("ordinary_use")]);
    service.findings(RUN, "thr", [finding("data_loss")]);
    service.findings(RUN, "thr_other", [finding("ordinary_use")]);
    await settled();
    expect(service.report(100).summary).toEqual([expect.objectContaining({ asked: 2, released: 1 })]);
    service.findings(RUN, "thr", []);
    await settled();
    expect(service.report(100).summary).toEqual([expect.objectContaining({ asked: 1 })]);
  });

  it("asks nobody while the setting is off or a review found nothing", async () => {
    const off = setUp(false, {});
    off.service.route(RUN, { size: "tiny", risk: "low" });
    const on = setUp(true, {});
    on.service.findings(RUN, "thr", []);
    await Promise.all([off.settled(), on.settled()]);
    expect([off.calls(), on.calls()]).toEqual([0, 0]);
  });

  it("stores both answers and counts what would change", async () => {
    const { service, settled } = setUp(true, { q0: choice("rare_case", 0.95), q1: choice("ordinary_use", 0.95) });
    const findings = [finding("ordinary_use"), finding("ordinary_use")];
    service.findings(RUN, "thr", findings);
    await settled();
    service.findings(RUN, "thr", findings);
    await settled();
    const { summary, different } = service.report(100);
    expect(summary).toEqual([expect.objectContaining({ kind: "finding_effect", asked: 2, answered: 2, same: 1, released: 1, held: 0 })]);
    expect(different).toEqual([expect.objectContaining({ subject: "thr#0", today: "ordinary_use", proposed: "rare_case" })]);
  });

  it("counts a missing answer as missing, not as a different one", async () => {
    const { service, settled } = setUp(true, null);
    service.route(RUN, { size: "tiny", risk: "low" });
    await settled();
    expect(service.report(100)).toMatchObject({ summary: [{ asked: 1, answered: 0, same: 0 }, { asked: 1, answered: 0, same: 0 }], different: [] });
  });
});
