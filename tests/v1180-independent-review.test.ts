import { describe, expect, it } from "vitest";
import { planV2Next } from "@/src/modules/execution-pool";
import { codeCanBeReadByAnother, independentReader, makerOfModel, type RoleModel } from "@/src/shared/model-maker";
import { v2RunRecordSchema, v2StageRecordSchema } from "@/src/contracts/v2-schemas";

const CLAUDE: RoleModel = { providerId: "claude-code", model: "claude-opus-5-6" };
const SONNET: RoleModel = { providerId: "claude-code", model: "claude-sonnet-4-6" };
const CODEX: RoleModel = { providerId: "codex", model: "gpt-6.3-astra" };
const PI_GPT: RoleModel = { providerId: "pi", model: "openai-codex/gpt-6.3-astra" };
const GEMINI: RoleModel = { providerId: "google", model: "gemini-4-hydrogen" };

describe("who reads the code (independent cross-model review)", () => {
  it("groups models by training company regardless of provider wrapper", () => {
    expect(makerOfModel(CLAUDE.providerId, CLAUDE.model)).toBe("anthropic");
    expect(makerOfModel(SONNET.providerId, SONNET.model)).toBe("anthropic");
    expect(makerOfModel(CODEX.providerId, CODEX.model)).toBe("openai");
    expect(makerOfModel(PI_GPT.providerId, PI_GPT.model)).toBe("openai");
    expect(makerOfModel(GEMINI.providerId, GEMINI.model)).toBe("google");
  });

  it("picks an independent reader from another maker or returns null when every candidate shares the author's maker", () => {
    expect(independentReader(CODEX, [CLAUDE], ["google"])).toEqual(CODEX);
    expect(independentReader(CODEX, [CLAUDE], ["openai"])).toEqual(CLAUDE);
    expect(independentReader(CODEX, [PI_GPT], ["openai"])).toBeNull();
    expect(codeCanBeReadByAnother({ coder: GEMINI, critic: CODEX, "fixer-strong": CLAUDE })).toBe(true);
    expect(codeCanBeReadByAnother({ coder: CLAUDE, critic: SONNET })).toBe(false);
  });

  it("records unavailable review instead of fake pass when no independent model exists for v2", () => {
    const run = v2RunRecordSchema.parse({
      runId: "run-indep",
      projectId: "P",
      title: "T",
      goal: "G",
      status: "running",
      stage: "review_change",
      slices: [{ id: "s1", title: "S1", task: "Do it", ownsPaths: ["src/a.ts"], dependsOn: [], doneWhen: ["ok"] }],
      currentSliceIndex: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const stages = [
      v2StageRecordSchema.parse({
        runId: "run-indep",
        stageKey: "code:s1:0",
        stage: "code",
        sliceId: "s1",
        role: "coder",
        providerId: "claude-code",
        model: "claude-opus-5-6",
        status: "completed",
        verdict: "pass",
        createdAt: 1,
        updatedAt: 2,
        completedAt: 2,
      }),
      v2StageRecordSchema.parse({
        runId: "run-indep",
        stageKey: "stage0:s1:0",
        stage: "stage0",
        sliceId: "s1",
        role: "program",
        status: "completed",
        verdict: "pass",
        createdAt: 2,
        updatedAt: 3,
        completedAt: 3,
      }),
    ];

    const plan = planV2Next({
      run,
      stages,
      models: { coder: CLAUDE, critic: SONNET, planner: CLAUDE, "fixer-strong": CLAUDE },
      now: 10,
    });
    expect(plan.actions.some((a) => a.type === "record_unavailable_review")).toBe(true);
    expect(plan.actions.some((a) => a.type === "start_agent")).toBe(false);
  });
});
