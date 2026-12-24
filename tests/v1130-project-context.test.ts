import { describe, expect, it } from "vitest";
import {
  handoffPipelineRecordSchema,
  handoffStageSchema,
  type HandoffPipelineRecord,
} from "@/src/contracts/handoff-schemas";
import {
  buildHierarchicalStagePrompt,
  COMPACT_PROJECT_CONTEXT_CHARS,
  compactProjectContext,
  composeProjectContext,
  MAX_STAGE_PROMPT_CHARS,
  PROJECT_CONTEXT_CHAR_LIMIT,
} from "@/src/modules/execution-pool";
import { boundedPrompt } from "@/src/modules/execution-pool/server";

const FILE = ".orchestrator/wiki/RULES.md";
const HEADING = "Project Standing Rules (.orchestrator/wiki/RULES.md):";
const NOTE = "(The rest of the rules is in .orchestrator/wiki/RULES.md.)";

/** A section of exactly `length` characters. */
const section = (name: string, length: number) => `${name}:`.padEnd(length, "x");

const compose = (rulesMarkdown: string | null, sections: Array<string | null> = []) =>
  composeProjectContext({
    rules: rulesMarkdown === null ? [] : [{ file: FILE, markdown: rulesMarkdown }], sections: sections.map((text, index) => ({ title: `part ${index + 1}`, text })),
  });
const leftOut = (...titles: string[]) => `\n\nNot shown for lack of room: ${titles.join(", ")}.`;

describe("the project context puts the standing rules first", () => {
  it("has the rules before every other section, which keep their order", () => {
    expect(compose("- NEVER store secrets.", ["Known Project Dead-Ends", null, "  ", "Project mode: brownfield"])).toBe(
      `${HEADING}\n- NEVER store secrets.\n\nKnown Project Dead-Ends\n\nProject mode: brownfield`,
    );
  });

  it("is the sections alone without rules, and null with nothing at all", () => {
    expect(compose(null, ["Project mode: brownfield"])).toBe("Project mode: brownfield");
    expect(compose("<!-- nothing yet -->\n", [])).toBeNull();
    expect(compose(null, [null, ""])).toBeNull();
  });

  it("keeps the limit of 2,400 characters and takes a text that fills it exactly", () => {
    expect(PROJECT_CONTEXT_CHAR_LIMIT).toBe(2400);
    const rules = "- rule";
    const room = PROJECT_CONTEXT_CHAR_LIMIT - `${HEADING}\n${rules}\n\n`.length;
    expect(compose(rules, [section("fits", room)])).toHaveLength(PROJECT_CONTEXT_CHAR_LIMIT);
    expect(compose(rules, [section("too long", room + 1)])).toBe(`${HEADING}\n${rules}${leftOut("part 1")}`);
  });
});

describe("what does not fit in the project context", () => {
  it("leaves a later section out as a whole and names it, and a shorter one after it still gets in", () => {
    const first = section("first", 1500);
    const tooLong = section("second", 1500);
    const last = section("third", 100);
    expect(compose("- rule", [first, tooLong, last])).toBe(`${HEADING}\n- rule\n\n${first}\n\n${last}${leftOut("part 2")}`);
  });

  it("ends too long rules after a whole line and says where the rest is", () => {
    const lines = Array.from({ length: 100 }, (_, index) => `- rule ${index} ${"abcde ".repeat(8)}end`);
    const context = compose(lines.join("\n"))!;
    const out = context.split("\n");
    expect(context.length).toBeLessThanOrEqual(PROJECT_CONTEXT_CHAR_LIMIT);
    expect(out[0]).toBe(HEADING);
    expect(out.at(-1)).toBe(NOTE);
    const kept = out.slice(1, -1);
    expect(kept).toEqual(lines.slice(0, kept.length));
    // Not one more whole line would have fitted.
    expect(context.length + 1 + lines[kept.length]!.length).toBeGreaterThan(PROJECT_CONTEXT_CHAR_LIMIT);
  });

  it("keeps only the note when not even the first line of the rules fits", () => {
    expect(compose("x".repeat(3000))).toBe(`${HEADING}\n${NOTE}`);
  });
});

describe("what RULES.md does not show takes up no room", () => {
  const visible = "# Rules\n\n- first\n- second";

  it("drops the frontmatter and HTML comments, also ones over several lines", () => {
    const markdown = [
      "---",
      "title: rules",
      `note: ${"x".repeat(3000)}`,
      "---",
      "# Rules",
      "",
      `<!-- ${"y".repeat(3000)}`,
      "second line of the comment -->",
      "",
      "- first <!-- inline -->",
      "<!-- distilled-rules:start -->",
      "- second",
      "<!-- distilled-rules:end -->",
      "",
    ].join("\r\n");
    expect(compose(markdown)).toBe(`${HEADING}\n${visible.replace("- first", "- first ")}`);
  });

  it("ends a comment at its own mark, not at the mark of a later one", () => {
    expect(compose("<!-- note --> Keep all edits.\n- Second\n<!-- end -->\n- Third"))
      .toContain("Keep all edits.\n- Second\n- Third");
  });

  it("keeps a line of dashes that is no frontmatter", () => {
    expect(compose("- first\n\n---\n\n- second")).toBe(`${HEADING}\n- first\n\n---\n\n- second`);
  });
});

describe("the project context in a stage prompt", () => {
  const rules = Array.from({ length: 25 }, (_, index) => `- rule ${index} `.padEnd(99, "r")).join("\n");
  const context = compose(rules)!;
  const siblings = Array.from({ length: 12 }, (_, index) => ({
    nodeId: `node-${index}`, title: "Sibling ".repeat(20), prompt: "p", waveIndex: 0,
    ownsPaths: [`src/${index}.ts`], dependsOn: [],
  }));
  const pipelineWith = (overrides: Partial<HandoffPipelineRecord>) => ({
    ...handoffPipelineRecordSchema.parse({
      pipelineId: "hp-1130", runId: "run-1130", projectId: "proj-invented", environmentId: "env-copy",
      workspaceRoot: "/copies/run-1130", hostId: "host-invented", parentThreadId: null, routeKind: "fix",
      workType: "backend", title: "Invented run", goal: "g", qualityLoopMode: "blockers-only", maxFixRounds: 2,
      autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false, allowGreenAutoAdvance: true,
      stage: "review_fanout", status: "running", fixRound: 0, currentWaveIndex: 0, waveTasks: [], error: null,
      createdAt: 1, updatedAt: 1, completedAt: null,
    }),
    ...overrides,
  });

  it.each([[9, 3000], [9, 4000], [60, 4000]])("keeps the short rules of a repair whole beside %i findings of %i characters", (count, length) => {
    const blockers = Array.from({ length: count }, (_, index) => `F${index + 1} src/${index}.ts:1 `.padEnd(length, "b"));
    const prompt = boundedPrompt(buildHierarchicalStagePrompt("fixer", pipelineWith({ fixRound: 1 }), {
      role: "code-worker", projectContextSummary: context, blockers,
    }));
    expect(prompt).toContain(`Project passport summary:\n${compactProjectContext(context)}`);
    for (let index = 0; index < count; index += 1) expect(prompt).toContain(`F${index + 1} src/${index}.ts:1 b`);
    expect(prompt.length).toBeLessThanOrEqual(MAX_STAGE_PROMPT_CHARS);
  });

  // 12,000 is the longest goal a run is started with; the longer one stands for a crowded prompt.
  // Only those that plan, or write from the facts of the project, read all of it.
  const readsAll = ["research_fanout", "spec_architect", "plan_critic", "content_draft", "content_voice_review", "content_revise", "content_ai_detect"];

  it.each([12_000, 60_000])("keeps what each stage gets of the rules whole beside a goal of %i characters", (length) => {
    expect(context.endsWith(NOTE)).toBe(true);
    const compact = compactProjectContext(context);
    expect(compact.length).toBeLessThanOrEqual(COMPACT_PROJECT_CONTEXT_CHARS);
    // Whole lines only, from the beginning.
    expect(context).toContain(compact.slice(0, compact.lastIndexOf("\n")));
    for (const stage of handoffStageSchema.options) {
      for (const waveTasks of [[], siblings]) {
        const prompt = buildHierarchicalStagePrompt(stage, pipelineWith({ goal: "g".repeat(length), waveTasks }), {
          role: "critic", projectContextSummary: context, stage0Summary: "z".repeat(5000),
        });
        expect(prompt, stage).toContain(`Project passport summary:\n${readsAll.includes(stage) ? context : compact}`);
        expect(prompt.length).toBeLessThanOrEqual(MAX_STAGE_PROMPT_CHARS);
      }
    }
  });
});
