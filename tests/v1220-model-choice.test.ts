import { describe, expect, it, vi } from "vitest";
import { DEFAULT_ORCHESTRATOR_SETTINGS, createModelChoiceService, createProviderCatalogRepo } from "@/src/modules/pm-room/server";
import { inOrderOfTrust, MODEL_ROLES, modelOfRole, modelsForOpenRoles, ROLE_GROUPS, type UsableModel } from "@/src/modules/pm-room";
import { codeCanBeReadByAnother } from "@/src/shared/model-maker";

const efforts = ["low", "medium", "high", "xhigh"];
const claude: UsableModel = { providerId: "claude-code", model: "claude-opus-5-6", efforts, defaultEffort: "high" };
const codex: UsableModel = { providerId: "codex", model: "gpt-6.3-astra", efforts, defaultEffort: "medium" };
const devin: UsableModel = { providerId: "devin", model: "swe-2-high", efforts: [], defaultEffort: "medium" };
const open = DEFAULT_ORCHESTRATOR_SETTINGS.roleModels;
const makers = (models: ReturnType<typeof modelsForOpenRoles>) =>
  Object.fromEntries(Object.entries(ROLE_GROUPS).map(([group, roles]) => [group, [...new Set(roles.map((role) => models[role]?.providerId ?? null))]]));

describe("models for whoever has chosen none", () => {
  it.each([
    ["two companies: one writes, the other reads and takes the stronger repair", [claude, codex], { talk: ["claude-code"], code: ["claude-code", "codex"], check: ["codex"], texts: ["claude-code"] }],
    ["one company: it does everything", [codex], { talk: ["codex"], code: ["codex"], check: ["codex"], texts: ["codex"] }],
    ["neither of the two known best", [devin, codex], { talk: ["devin"], code: ["devin", "codex"], check: ["codex"], texts: ["devin"] }],
    ["nobody is signed in: BB decides", [], { talk: [null], code: [null], check: [null], texts: [null] }],
  ])("%s", (_name, usable, expected) => {
    expect(makers(modelsForOpenRoles(open, usable))).toEqual(expected);
  });

  it("a model the owner chose stays, and the reader is another than the writer he chose", () => {
    const mine = { providerId: "codex", model: "gpt-6-sol", reasoningLevel: "low" };
    const filled = modelsForOpenRoles({ ...open, "code-worker": mine, "pm-readonly": mine }, [claude, codex]);
    expect(filled).not.toHaveProperty("code-worker");
    expect(filled).not.toHaveProperty("pm-readonly");
    expect(filled["code-critic"]).toMatchObject({ providerId: "claude-code" });
  });

  it.each(ROLE_GROUPS.code)("whoever writes is followed by all who write but the stronger repair, so another company can read them: only %s chosen", (role) => {
    const mine = { providerId: "codex", model: "gpt-6-sol", reasoningLevel: "medium", serviceTier: "fast" };
    const models = { ...open, [role]: mine };
    const now = { ...models, ...modelsForOpenRoles(models, [claude, codex]) };
    const strongIsMine = role === "fixer-strong";
    expect(makers(now)).toEqual({ talk: ["claude-code"], code: strongIsMine ? ["codex"] : ["codex", "claude-code"], check: ["claude-code"], texts: ["claude-code"] });
    for (const writing of ROLE_GROUPS.code.filter((name) => strongIsMine || name !== "fixer-strong")) expect(now[writing]).toEqual(mine);
    expect(codeCanBeReadByAnother(now)).toBe(true);
  });

  it("with one company the stronger repair thinks more with the chosen model where that one is known to, and never less", () => {
    const strong = (reasoningLevel: string, model = codex.model) =>
      modelsForOpenRoles({ ...open, "code-worker": { providerId: "codex", model, reasoningLevel } }, [{ ...codex, efforts: [...efforts, "max"] }])["fixer-strong"]!.reasoningLevel;
    expect([strong("low"), strong("max"), strong("low", "gpt-6-sol")]).toEqual(["xhigh", "max", "low"]);
  });

  it("writers that nobody else can read are shown, and a writer of another company counts as a reader", () => {
    const [mine, theirs] = [{ ...codex, reasoningLevel: "high" }, { ...claude, reasoningLevel: "high" }].map(({ providerId, model, reasoningLevel }) => ({ providerId, model, reasoningLevel }));
    for (const role of ["frontend-worker", "fixer", "fixer-strong"] as const) {
      const models = { ...open, "code-worker": theirs!, [role]: mine! };
      expect(codeCanBeReadByAnother({ ...models, ...modelsForOpenRoles(models, [claude, codex]) })).toBe(true);
    }
    const allTheirs = Object.fromEntries(MODEL_ROLES.map((role) => [role, theirs!]));
    expect(codeCanBeReadByAnother(allTheirs)).toBe(false);
    expect(codeCanBeReadByAnother({ ...allTheirs, "spec-critic": mine! })).toBe(true);
  });

  it("thinks as much as the work asks where the model can, and takes what the model offers where it cannot", () => {
    const filled = modelsForOpenRoles(open, [claude, codex]);
    expect([filled["code-worker"], filled["fixer-strong"], filled["code-critic"]].map((model) => model?.reasoningLevel)).toEqual(["medium", "xhigh", "medium"]);
    expect(modelsForOpenRoles(open, [devin])["fixer-strong"]?.reasoningLevel).toBe("medium");
  });

  it("every role of the settings belongs to one group, and the judge of two results reads as the one who compares with the task", () => {
    expect([...MODEL_ROLES].sort()).toEqual(Object.keys(open).sort());
    expect(new Set(MODEL_ROLES).size).toBe(MODEL_ROLES.length);
    const mine = { providerId: "codex", model: "gpt-6-sol", reasoningLevel: "low" };
    expect(modelOfRole("merge-judge", { ...open, "spec-critic": mine })).toEqual(mine);
    expect(modelOfRole("code-worker", open)).toBeNull();
  });

  it("known providers first, then as BB lists them", () => {
    expect(inOrderOfTrust(["pi", "codex", "devin", "claude-code"])).toEqual(["claude-code", "codex", "pi", "devin"]);
  });
});

describe("what BB is asked", () => {
  const catalogOf = (ready: string[], models: Record<string, UsableModel | Error>) => ({
    listReadyProviders: vi.fn(async (_hostId: string | null) => ready),
    readRecommendedModel: vi.fn(async (providerId: string, _hostId: string | null) => {
      const model = models[providerId];
      if (model instanceof Error) throw model;
      return model ?? null;
    }),
  });

  it("nobody more than needed, once for all agents that start together, and again after a minute", async () => {
    let now = 0;
    const catalog = catalogOf(["devin", "codex", "claude-code"], { "claude-code": claude, codex, devin });
    const choice = createModelChoiceService({ catalog, nowFn: () => now });
    const all = await Promise.all([choice.fillOpenRoles(open, "host_a"), choice.fillOpenRoles(open, "host_a")]);
    expect(codeCanBeReadByAnother(all[0]!)).toBe(true);
    expect(catalog.listReadyProviders).toHaveBeenCalledTimes(1);
    expect(catalog.readRecommendedModel.mock.calls).toEqual([["claude-code", "host_a"], ["codex", "host_a"]]);
    await choice.fillOpenRoles(open, "host_b");
    expect(catalog.listReadyProviders).toHaveBeenCalledTimes(2);
    now = 60_000;
    await choice.fillOpenRoles(open, "host_a");
    expect(catalog.listReadyProviders).toHaveBeenCalledTimes(3);
  });

  const mine = { providerId: "codex", model: codex.model, reasoningLevel: "low" };
  it("a second company takes the stronger repair of a chosen writer and reads it, so only that one is asked", async () => {
    const catalog = catalogOf(["claude-code", "codex", "devin"], { "claude-code": claude, codex, devin });
    const filled = await createModelChoiceService({ catalog }).fillOpenRoles({ ...open, "code-worker": mine }, null);
    expect([filled["fixer"], filled["fixer-strong"]]).toEqual([mine, { providerId: "claude-code", model: claude.model, reasoningLevel: "xhigh" }]);
    expect([filled["code-critic"]?.providerId, filled["pm-readonly"]?.providerId]).toEqual(["claude-code", "claude-code"]);
    expect(catalog.readRecommendedModel.mock.calls.map(([providerId]) => providerId)).toEqual(["claude-code"]);

    // With no second company the writer's own provider is asked, so that the repair knows how much more it can think.
    const alone = catalogOf(["codex"], { codex });
    const single = await createModelChoiceService({ catalog: alone }).fillOpenRoles({ ...open, "code-worker": mine }, null);
    expect(single["fixer-strong"]).toEqual({ ...mine, reasoningLevel: "xhigh" });
    expect(alone.readRecommendedModel.mock.calls.map(([providerId]) => providerId)).toEqual(["codex"]);

    // Listing the models starts a program, and with that repair chosen nobody needs the answer.
    const again = catalogOf(["claude-code", "codex"], { "claude-code": claude, codex });
    await createModelChoiceService({ catalog: again }).fillOpenRoles({ ...open, "code-worker": mine, "fixer-strong": mine }, null);
    expect(again.readRecommendedModel.mock.calls.map(([providerId]) => providerId)).toEqual(["claude-code"]);
  });

  it("a choice leads the other writers only while somebody is signed in to its provider", async () => {
    const chosen = { ...open, "frontend-worker": mine };
    const writers = async (ready: string[], models: Record<string, UsableModel | Error>) => {
      const filled = await createModelChoiceService({ catalog: catalogOf(ready, models) }).fillOpenRoles(chosen, null);
      expect(filled["frontend-worker"]).toEqual(mine);
      return [filled["code-worker"], filled["fixer"], filled["fixer-strong"], filled["code-critic"]].map((model) => model?.providerId);
    };
    expect(await writers(["claude-code"], { "claude-code": claude })).toEqual(["claude-code", "claude-code", "claude-code", "claude-code"]);
    expect(await writers(["claude-code", "devin"], { "claude-code": claude, devin })).toEqual(["claude-code", "claude-code", "devin", "devin"]);
    // Signed in, but its list of models did not come: that says nothing about the choice.
    expect(await writers(["claude-code", "codex"], { "claude-code": claude, codex: new Error("timeout") })).toEqual(["codex", "codex", "claude-code", "claude-code"]);
  });

  it("a provider that does not answer is passed over", async () => {
    const choice = createModelChoiceService({ catalog: catalogOf(["claude-code", "codex", "devin"], { "claude-code": new Error("timeout"), codex, devin }) });
    const filled = await choice.fillOpenRoles(open, null);
    expect([filled["code-worker"]?.providerId, filled["code-critic"]?.providerId]).toEqual(["codex", "devin"]);
  });

  it("without an answer from BB the roles stay open, and the next agent asks again", async () => {
    const catalog = catalogOf(["claude-code"], { "claude-code": claude });
    catalog.listReadyProviders.mockRejectedValueOnce(new Error("offline"));
    const choice = createModelChoiceService({ catalog });
    expect(await choice.fillOpenRoles(open, null)).toEqual(open);
    expect((await choice.fillOpenRoles(open, null))["code-worker"]?.providerId).toBe("claude-code");
  });

  it("a provider nobody signed in to is no provider, though BB lists its models", async () => {
    const models = vi.fn(async () => ({
      modelLoadError: null,
      models: [
        { model: "gpt-6-sol", isDefault: false, defaultReasoningEffort: "low", supportedReasoningEfforts: [] },
        { model: "gpt-6.3-astra", isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "high", description: "" }] },
      ],
    }));
    const catalog = createProviderCatalogRepo({ sdk: {
      system: { providerStates: async () => ({ providers: [
        { providerId: "claude-code", status: "unauthenticated" }, { providerId: "codex", status: "ready" }, { providerId: "acp-grok", status: "not_installed" },
      ] }) },
      providers: { models },
    } } as never);
    expect(await catalog.listReadyProviders("host_a")).toEqual(["codex"]);
    expect(await catalog.readRecommendedModel("codex", "host_a")).toEqual({ providerId: "codex", model: "gpt-6.3-astra", efforts: ["high"], defaultEffort: "medium" });
    expect(models).toHaveBeenCalledWith({ providerId: "codex", preferCached: true, hostId: "host_a" });
  });
});
