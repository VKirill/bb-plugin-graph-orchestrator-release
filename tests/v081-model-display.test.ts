import { describe, expect, it } from "vitest";
import {
  humanizeModelId,
  inferProviderIdFromModel,
  resolveModelDisplay,
  resolveStageModelEntries,
} from "@/src/modules/pm-room/ui";
import type { HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";

function mockStageThread(overrides: Partial<HandoffStageThreadRecord>): HandoffStageThreadRecord {
  return {
    stageThreadId: "hst_1",
    pipelineId: "pipe_1",
    stage: "review_fanout",
    stageKey: "review_fanout:r0:code-critic",
    threadId: "thr_1",
    role: "critic",
    modelRole: "code-critic",
    providerId: "codex",
    model: "gpt-6.3-astra",
    waveIndex: 0,
    nodeId: null,
    status: "completed",
    verdict: "pass",
    mergeLane: null,
    summary: null,
    blockers: [],
    waveTasks: [],
    error: null,
    createdAt: 1,
    updatedAt: 1,
    completedAt: 2,
    ...overrides,
  };
}

describe("v0.8.1 human-readable model display and native BB provider icon resolution", () => {
  it("converts technical model slugs into clean display names", () => {
    expect(humanizeModelId("claude-opus-5-5")).toBe("Claude Opus 5.5");
    expect(humanizeModelId("claude-sonnet-4-6")).toBe("Claude Sonnet 4.6");
    expect(humanizeModelId("gpt-6.3-astra")).toBe("GPT-6.3 Astra");
    expect(humanizeModelId("gpt-6.2-sol")).toBe("GPT-6.2 Sol");
    expect(humanizeModelId("swe-2-1-medium")).toBe("SWE-2.1 Medium");
    expect(humanizeModelId("gemini-4-neon")).toBe("Gemini 4 Neon");
    expect(humanizeModelId("gemini-4-carbon")).toBe("Gemini 4 Carbon");
    expect(humanizeModelId("openai-codex/gpt-6.3-astra?reasoning=high")).toBe("GPT-6.3 Astra");
    expect(humanizeModelId("Claude Opus 5.5")).toBe("Claude Opus 5.5");
  });

  it("infers provider IDs from model slugs when providerId is absent", () => {
    expect(inferProviderIdFromModel("claude-opus-5-5")).toBe("claude-code");
    expect(inferProviderIdFromModel("gpt-6.3-astra")).toBe("codex");
    expect(inferProviderIdFromModel("swe-2-1-medium")).toBe("devin");
    expect(inferProviderIdFromModel("gemini-4-neon")).toBe("antigravity-pool");
    expect(inferProviderIdFromModel("muse-spark-1-3")).toBe("muse-commander");
  });

  it("resolves live BB provider icon metadata and groups multi-model stage entries cleanly", () => {
    const mockProviders = [
      {
        id: "claude-code",
        displayName: "Claude Code",
        logoUrl: "https://bb.vechkasov.pro/icons/claude.svg",
        icon: { glyph: "Sparkles" },
      },
      {
        id: "codex",
        displayName: "Codex",
        logoUrl: "https://bb.vechkasov.pro/icons/codex.svg",
        icon: { glyph: "Terminal" },
      },
    ] as unknown as Parameters<typeof resolveStageModelEntries>[1];

    const entries = resolveStageModelEntries(
      [
        mockStageThread({ stageThreadId: "hst_1", providerId: "claude-code", model: "claude-opus-5-5" }),
        mockStageThread({ stageThreadId: "hst_2", providerId: "codex", model: "gpt-6.3-astra" }),
      ],
      mockProviders,
    );

    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      providerId: "claude-code",
      modelLabel: "Claude Opus 5.5",
      isLocalCheck: false,
      providerIcon: {
        id: "claude-code",
        logoUrl: "https://bb.vechkasov.pro/icons/claude.svg",
      },
    });
    expect(entries[1]).toMatchObject({
      providerId: "codex",
      modelLabel: "GPT-6.3 Astra",
      isLocalCheck: false,
      providerIcon: {
        id: "codex",
        logoUrl: "https://bb.vechkasov.pro/icons/codex.svg",
      },
    });

    const localEntry = resolveModelDisplay({ role: "host", modelRole: "stage0-zero-llm" }, mockProviders);
    expect(localEntry?.isLocalCheck).toBe(true);
    expect(localEntry?.modelLabel).toBe("локальная проверка");
  });
});
