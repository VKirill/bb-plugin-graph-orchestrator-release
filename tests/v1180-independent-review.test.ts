import { describe, expect, it } from "vitest";
import type { HandoffStage, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { codeCanBeReadByAnother, independentReader, makerOfModel, type RoleModel } from "@/src/shared/model-maker";
import { authorsUnderReview, roundsReadByTheirAuthor } from "@/src/modules/execution-pool";

const CLAUDE: RoleModel = { providerId: "claude-code", model: "claude-opus-5-5" };
const SONNET: RoleModel = { providerId: "claude-code", model: "claude-sonnet-5-6" };
const CODEX: RoleModel = { providerId: "codex", model: "gpt-6.3-astra" };
const PI: RoleModel = { providerId: "pi", model: "openai-codex/gpt-6.2-sol" };
const GEMINI: RoleModel = { providerId: "antigravity-pool", model: "gemini-4-neon" };

let clock = 0;
const record = (stage: HandoffStage, stageKey: string, modelRole: string, by: RoleModel): HandoffStageThreadRecord => {
  clock += 1;
  return {
    stageThreadId: "st" + String(clock), pipelineId: "hp", stage, stageKey, threadId: "t" + String(clock), role: "critic", modelRole, ...by, waveIndex: null, nodeId: null,
    status: "completed", verdict: "pass", mergeLane: null, waveTasks: [], summary: null, blockers: [], error: null, createdAt: clock, updatedAt: clock, completedAt: clock,
  } as HandoffStageThreadRecord;
};

describe("who reads the code", () => {
  it.each([
    ["claude-code", "claude-opus-5-5", "anthropic"], ["pi", "openai-codex/gpt-6.3-astra", "openai"], ["antigravity-pool", "claude-opus-5-5", "anthropic"],
    ["antigravity-pool", "gemini-4-neon", "google"], ["devin", "swe-2-1-medium", "cognition"], ["pi", "meta/muse-spark-1.3-contributor", "meta"],
    ["opencode", "o3-mini", "openai"], ["opencode", "qwen3-coder", "alibaba"], ["home", "my-model", "model:my-model"], ["codex", null, "openai"], [null, null, null],
  ])("knows the maker of %s %s", (provider, model, maker) => {
    expect(makerOfModel(provider, model)).toBe(maker);
  });

  it("keeps the owner's choice unless its maker wrote the change", () => {
    expect(independentReader(CODEX, [CLAUDE], ["anthropic"])).toBe(CODEX);
    expect(independentReader(CODEX, [PI, CLAUDE], ["openai"])).toBe(CLAUDE);
    expect(independentReader(CODEX, [CLAUDE, GEMINI], ["openai", "anthropic"])).toBe(GEMINI);
    expect(independentReader(CODEX, [PI], ["openai"])).toBeNull();
  });

  it("counts whoever wrote since the last review, not the author of what was read before", () => {
    const first = [record("wave_exec", "wave_exec:w0:K1", "code-worker", SONNET)];
    expect(authorsUnderReview({ fixRound: 0 }, first)).toEqual(["anthropic"]);
    // A reviewer that is asked again in the same round reads the same change.
    const asked = [...first, record("review_fanout", "review_fanout:r0:code-critic", "code-critic", CODEX)];
    expect(authorsUnderReview({ fixRound: 0 }, asked)).toEqual(["anthropic"]);
    const repaired = [...asked, record("fixer", "fixer:r1", "fixer-strong", CODEX)];
    expect(authorsUnderReview({ fixRound: 1 }, repaired)).toEqual(["openai"]);
  });

  it("names the rounds nobody else has read, and warns before a run when that is certain", () => {
    const rounds = [
      record("wave_exec", "wave_exec:w0:K1", "code-worker", SONNET),
      record("review_fanout", "review_fanout:r0:spec-critic", "spec-critic", CLAUDE), record("review_fanout", "review_fanout:r0:code-critic", "code-critic", CODEX),
      record("fixer", "fixer:r1", "fixer-strong", CODEX), record("review_fanout", "review_fanout:r1:code-critic", "code-critic", PI),
    ];
    expect(roundsReadByTheirAuthor(rounds)).toEqual(["r1"]);
    expect(codeCanBeReadByAnother({ "code-worker": SONNET, "code-critic": CLAUDE, "spec-critic": CODEX })).toBe(true);
    expect(codeCanBeReadByAnother({ "code-worker": SONNET, "code-critic": CLAUDE, "spec-critic": CLAUDE })).toBe(false);
    expect(codeCanBeReadByAnother({})).toBe(true);
  });
});
