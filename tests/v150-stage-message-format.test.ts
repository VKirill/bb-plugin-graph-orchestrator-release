import { describe, expect, it } from "vitest";
import { parseStageMessage, parseStagePrompt, parseStageVerdict } from "@/src/modules/pm-room";

const payload = `<script>alert("x" & 'y')</script>`;

describe("stage prompts", () => {
  it("extracts the outer blocks without interpreting examples inside the goal", () => {
    const role = "You are one isolated wave_exec stage in an autonomous BB handoff pipeline.\nHANDOFF_STATUS: pass|fail|blocked";
    const goal = "Render <stage_mission>examples</stage_mission>.\n<handoff_context>...[nested handoff_context closing tag redacted]";
    const context = [
      "Pipeline title: Format cards",
      "Run ID: run-1",
      "Route: feature",
      "Active workType: frontend-design",
      "Recommended skills for this workType: modern-web-guidance, ui-review",
      "Shared workspace root: /workspace/a",
      "Shared BB environmentId: env-1",
      "Goal:", goal,
      "Requirements: 1. Keep input",
      "2. Test " + payload,
      "Assigned wave task:", "- nodeId: t1",
      "Project passport summary:", "Goal: unrelated",
    ].join("\n");
    const text = [
      "<hindsight-memory>before</hindsight-memory>",
      "<role_boundary>", role, "</role_boundary>",
      "<handoff_context>", context, "</handoff_context>",
      "<stage_mission>Actual mission</stage_mission><hindsight-memory>after</hindsight-memory>",
    ].join("\n");
    expect(parseStageMessage(text)).toEqual({
      kind: "prompt", raw: text, stage: "wave_exec", roleBoundary: role,
      stageMission: "Actual mission", handoffContext: context,
      context: {
        pipelineTitle: "Format cards", runId: "run-1", route: "feature", workType: "frontend-design",
        recommendedSkills: ["modern-web-guidance", "ui-review"], workspaceRoot: "/workspace/a", goal,
        requirements: "1. Keep input\n2. Test " + payload,
        remaining: "Shared BB environmentId: env-1\nAssigned wave task:\n- nodeId: t1\nProject passport summary:\nGoal: unrelated",
      },
    });
    expect(parseStageVerdict(text)).toBeNull();
  });

  it.each(["feature", "fix", "docs", "research"])("handles %s context alone and CRLF", route => {
    const raw = "<handoff_context>Route: " + route + "\r\nRecommended skills: demo\r\nGoal: line 1\r\nline 2\r\nUpstream stage evidence: none yet.</handoff_context>";
    expect(parseStagePrompt(raw)).toMatchObject({
      raw, stage: null, roleBoundary: null, stageMission: null,
      context: { route, recommendedSkills: ["demo"], goal: "line 1\nline 2", remaining: "Upstream stage evidence: none yet." },
    });
  });

  it("keeps unfamiliar context and accepts individual paired tags", () => {
    expect(parseStagePrompt("<role_boundary>" + payload + "</role_boundary>")?.roleBoundary).toBe(payload);
    expect(parseStagePrompt("<stage_mission>Read</stage_mission>")?.stageMission).toBe("Read");
    expect(parseStagePrompt("<handoff_context>Route: custom\nOther: text</handoff_context>")?.context)
      .toMatchObject({ route: null, remaining: "Route: custom\nOther: text" });
  });
});

describe("stage verdicts", () => {
  it("separates the lane-first merge footer from markdown and projects wave tasks", () => {
    const task = { title: payload, waveIndex: 0, ownsPaths: ["src/a", "b"], nodeId: "t1" };
    const tasks = JSON.stringify([{ ...task, prompt: "long", dependsOn: [] }], null, 2);
    const blockers = JSON.stringify([payload, "missing build"]);
    const body = "## Report\n\n**Tests** passed.";
    const footer = [
      "handoff_lane: YeLLow", "HANDOFF_STATUS: FaIL  ", "Handoff_summary: " + payload,
      "HANDOFF_BLOCKERS: " + blockers, "HANDOFF_WAVE_TASKS:", tasks,
    ].join("\n");
    const raw = body + "\n\n" + footer;
    expect(parseStageMessage(raw)).toEqual({
      kind: "verdict", raw, body, footer, status: "fail", lane: "yellow", summary: payload,
      blockers: [payload, "missing build"], blockersRaw: blockers,
      waveTasks: [task], waveTasksRaw: tasks, partial: false,
    });
  });

  it.each([["pass", "green"], ["blocked", "red"]])("accepts %s and a following lane", (status, lane) => {
    const text = ["HANDOFF_STATUS: " + status, "HANDOFF_LANE: " + lane, "HANDOFF_SUMMARY: done", "HANDOFF_BLOCKERS: []"].join("\r\n");
    expect(parseStageVerdict(text)).toMatchObject({ status, lane, body: "", footer: text, partial: false, blockers: [], waveTasksRaw: null });
  });

  it("keeps missing fields distinct from explicit empty arrays during streaming", () => {
    expect(parseStageVerdict("HANDOFF_STATUS: pass")).toMatchObject({
      status: "pass", summary: null, lane: null, blockersRaw: null, partial: true,
    });
    expect(parseStageVerdict("HANDOFF_STATUS: pass\nHANDOFF_SUMMARY:\nHANDOFF_BLOCKERS: ["))
      .toMatchObject({ summary: null, blockersRaw: "[", partial: true });
    expect(parseStageVerdict("HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: ok\nHANDOFF_BLOCKERS: []\nHANDOFF_WAVE_TASKS: []"))
      .toMatchObject({ waveTasksRaw: "[]", waveTasks: [], partial: false });
  });

  it("retains complete fields at every cut through the next footer marker", () => {
    const prefix = "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: done\n";
    const line = 'HANDOFF_BLOCKERS: ["a"]';
    for (let i = 0; i < line.length; i++) {
      const raw = prefix + line.slice(0, i);
      expect(parseStageVerdict(raw)).toMatchObject({ raw, footer: raw, summary: "done", partial: true });
    }
  });

  it("allows whitespace after status and lane as in the server matchers", () => {
    expect(parseStageVerdict("HANDOFF_STATUS:\npass\nHANDOFF_LANE:\ngreen")).toMatchObject({
      status: "pass", lane: "green",
    });
  });

  it.each(["", "[", '["missing"', "{bad}", "null", "[1]", "[{}]"])("keeps bad payload %j", value => {
    const text = "HANDOFF_STATUS: blocked\nHANDOFF_SUMMARY: check\nHANDOFF_BLOCKERS: " + value + "\nHANDOFF_WAVE_TASKS: " + value;
    expect(parseStageVerdict(text)).toMatchObject({
      partial: true, blockers: [], waveTasks: [], blockersRaw: value, waveTasksRaw: value,
    });
  });

  it("prefers the last HANDOFF_BLOCKERS line when duplicates appear", () => {
    const text = [
      "HANDOFF_STATUS: fail",
      "HANDOFF_SUMMARY: found blocker",
      "HANDOFF_BLOCKERS: []",
      'HANDOFF_BLOCKERS: ["Real blocker"]',
    ].join("\n");
    expect(parseStageVerdict(text)).toMatchObject({
      status: "fail",
      blockers: ["Real blocker"],
      partial: false,
    });
  });

  it("handles fenced multiline arrays, drops invalid rows and reports the incomplete projection", () => {
    const task = { title: "Keep", waveIndex: 1, ownsPaths: [] };
    const tasks = [null, task, { ...task, waveIndex: -1 }, { ...task, ownsPaths: [1] }, { ...task, title: 5 }];
    const text = ["HANDOFF_STATUS: pass", "HANDOFF_SUMMARY: ok", "HANDOFF_BLOCKERS:", "```json", "[]", "```",
      "HANDOFF_WAVE_TASKS: " + JSON.stringify(tasks)].join("\n");
    expect(parseStageVerdict(text)).toMatchObject({ blockers: [], waveTasks: [task], partial: true });
  });
});

it.each([
  "", "Hello", "<role_boundary>unfinished", "<role_boundary>mismatch</stage_mission>",
  "<stage_mission extra>text</stage_mission>", "<HANDOFF_CONTEXT>demo</HANDOFF_CONTEXT>",
  "> <role_boundary>quoted</role_boundary>", "Use `<role_boundary>example</role_boundary>`", "```xml\n<stage_mission>sample</stage_mission>\n```",
  "HANDOFF_SUMMARY: done\nHANDOFF_LANE: green\nHANDOFF_BLOCKERS: []", "Note HANDOFF_STATUS: pass",
  "HANDOFF_STATUS: pass|fail|blocked", "HANDOFF_STATUS: passed", "HANDOFF_STATUS: bl",
  "> HANDOFF_STATUS: pass", "OTHER_HANDOFF_STATUS: pass", "```\nHANDOFF_STATUS: pass\n```",
  "HANDOFF_STATUS: fail\nThis is an example, not a footer.",
])("ignores ordinary text and lookalikes %j", text => {
  expect(parseStageMessage(text)).toBeNull();
});
