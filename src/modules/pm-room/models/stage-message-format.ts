/** All content is untrusted plain text. The renderer owns escaping. */
export interface StagePromptContext {
  pipelineTitle: string | null;
  runId: string | null;
  route: "feature" | "fix" | "docs" | "research" | null;
  workType: string | null;
  recommendedSkills: string[];
  workspaceRoot: string | null;
  goal: string | null;
  requirements: string | null;
  remaining: string;
}

export interface StagePrompt {
  kind: "prompt";
  raw: string;
  stage: string | null;
  roleBoundary: string | null;
  handoffContext: string | null;
  stageMission: string | null;
  context: StagePromptContext;
}

export interface StageWaveTask {
  title: string;
  waveIndex: number;
  ownsPaths: string[];
  nodeId?: string;
}

export interface StageVerdict {
  kind: "verdict";
  raw: string;
  body: string;
  footer: string;
  status: "pass" | "fail" | "blocked";
  lane: "green" | "yellow" | "red" | null;
  summary: string | null;
  blockers: string[];
  blockersRaw: string | null;
  waveTasks: StageWaveTask[];
  waveTasksRaw: string | null;
  partial: boolean;
}

export type StageMessage = StagePrompt | StageVerdict;

// The builder appends its own sections after the free-form pipeline goal.
// Keep ordinary headings and numbered lists inside the user's text.
const contextTail = /^(?:Assigned wave task|Sibling wave tasks[^:]*|Current wave task graph[^:]*|Known blockers|Previous failure|Project passport summary|Stage-0 summary|Upstream stage evidence[^:]*|Completed dependency outputs[^:]*):/;

function parseContext(text: string): StagePromptContext {
  const context: StagePromptContext = {
    pipelineTitle: null, runId: null, route: null, workType: null,
    recommendedSkills: [], workspaceRoot: null, goal: null, requirements: null, remaining: "",
  };
  const sections = { goal: [] as string[], requirements: [] as string[], remaining: [] as string[] };
  let section: keyof typeof sections | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (contextTail.test(line)) section = "remaining";
    const colon = line.indexOf(":");
    if (section !== "remaining" && colon >= 0) {
      const key = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (key === "Goal" || key === "Requirements") {
        section = key === "Goal" ? "goal" : "requirements";
        if (value) sections[section].push(value);
        continue;
      }
      if (section === null) {
        switch (key) {
          case "Pipeline title": context.pipelineTitle = value; continue;
          case "Run ID": context.runId = value; continue;
          case "Active workType": context.workType = value; continue;
          case "Shared workspace root": context.workspaceRoot = value; continue;
          case "Recommended skills":
          case "Recommended skills for this workType":
            context.recommendedSkills = value.split(",").map(skill => skill.trim()).filter(Boolean);
            continue;
          case "Route":
            if (value === "feature" || value === "fix" || value === "docs" || value === "research") {
              context.route = value;
              continue;
            }
        }
      }
    }
    sections[section ?? "remaining"].push(line);
  }
  context.goal = sections.goal.join("\n").trim() || null;
  context.requirements = sections.requirements.join("\n").trim() || null;
  context.remaining = sections.remaining.join("\n").trim();
  return context;
}

// Ignore quoted examples without changing offsets into the original message.
function* outsideFences(text: string, pattern: RegExp) {
  let fence: string | null = null;
  for (const match of text.matchAll(pattern)) {
    const token = match[1] ?? "";
    if (token.startsWith("`") || token.startsWith("~")) {
      if (fence === null) fence = token;
      else if (token.startsWith(fence)) fence = null;
    } else if (fence === null) {
      yield match;
    }
  }
}

export function parseStagePrompt(text: string): StagePrompt | null {
  if (!text.includes("<")) return null;
  const blocks = new Map<string, string>();
  const unmatched = new Set<string>();
  let end = 0;
  // Consume each outer pair as a unit. The goal can mention the other tags.
  const markers = /^ *(`{3,}|~{3,})|(?:^|(?<=\w>))[ \t]*<(role_boundary|handoff_context|stage_mission)>/gm;
  for (const match of outsideFences(text, markers)) {
    const tag = match[2];
    if (match.index < end || blocks.has(tag) || unmatched.has(tag)) continue;
    const start = match.index + match[0].length;
    const close = "</" + tag + ">";
    const stop = text.indexOf(close, start);
    if (stop < 0) {
      unmatched.add(tag);
      continue;
    }
    blocks.set(tag, text.slice(start, stop).trim());
    end = stop + close.length;
  }
  if (blocks.size === 0) return null;
  const roleBoundary = blocks.get("role_boundary") ?? null;
  const handoffContext = blocks.get("handoff_context") ?? null;
  return {
    kind: "prompt", raw: text,
    stage: roleBoundary?.match(/You are one isolated ([\w-]+) stage\b/)?.[1] ?? null,
    roleBoundary, handoffContext, stageMission: blocks.get("stage_mission") ?? null,
    context: parseContext(handoffContext ?? ""),
  };
}

function parseTask(value: unknown): StageWaveTask | null {
  if (!value || typeof value !== "object") return null;
  const { title, waveIndex, ownsPaths, nodeId } = value as Record<string, unknown>;
  if (typeof title !== "string" || typeof waveIndex !== "number" || !Number.isSafeInteger(waveIndex) ||
      waveIndex < 0 || !Array.isArray(ownsPaths) || !ownsPaths.every(path => typeof path === "string")) {
    return null;
  }
  return { title, waveIndex, ownsPaths, ...(typeof nodeId === "string" ? { nodeId } : {}) };
}

function parseArray<T>(raw: string | null, project: (value: unknown) => T | null) {
  const items: T[] = [];
  if (raw === null) return { items, partial: false };
  try {
    const json = raw.match(/^```(?:json)?([\s\S]*)```$/i)?.[1] ?? raw;
    const values: unknown = JSON.parse(json);
    if (Array.isArray(values)) {
      for (const value of values) {
        const item = project(value);
        if (item !== null) items.push(item);
      }
      return { items, partial: items.length !== values.length };
    }
  } catch {
    // A streaming reply can stop anywhere in a JSON token.
  }
  return { items, partial: true };
}

// A line in bold or backticks, without the markup around it. Markup inside the value stays.
// The server reads these spellings too (plainMarkerLine), but this file also runs in the browser.
function unwrapValue(written: string, opening: string, closedAtName: boolean): string {
  const value = written.trim();
  if (!opening || closedAtName) return value;
  const closer = value.match(/^[*_`]+(?=\s|$)/)?.[0];
  if (closer) return value.slice(closer.length).trim();
  const mirrored = [...opening].reverse().join("");
  return value.endsWith(mirrored) ? value.slice(0, -mirrored.length).trim() : value;
}

export function parseStageVerdict(text: string): StageVerdict | null {
  if (!/HANDOFF_STATUS/i.test(text)) return null;
  const markers = /^ *(`{3,}|~{3,})|^([*_`]*)HANDOFF_(STATUS|LANE|SUMMARY|BLOCKERS|WAVE_TASKS)([*_`]*):/gim;
  const matches = [...outsideFences(text, markers)];
  const fields = new Map<string, string>();
  // A streaming marker is not part of the preceding summary or JSON payload.
  const lastLine = text.slice(text.lastIndexOf("\n") + 1).toUpperCase();
  const lastName = lastLine.replace(/^[*_`]+|[*_`]+$/g, "");
  // Bold and one backtick can open the next marker; a code fence has three backticks.
  const pending = !lastLine.includes(":") && (lastName === ""
    ? lastLine !== "" && /^(\*{1,2}|_{1,2})?`?$/.test(lastLine)
    : ["HANDOFF_LANE", "HANDOFF_SUMMARY", "HANDOFF_BLOCKERS", "HANDOFF_WAVE_TASKS"]
      .some(marker => marker.startsWith(lastName)));
  let start = pending ? text.length - lastLine.length : text.length;
  for (let i = matches.length - 1; i >= 0; i--) {
    const match = matches[i];
    const key = match[3].toUpperCase();
    // merge_judge emits LANE before STATUS, other replies can put it after.
    if (fields.has("STATUS") && (key !== "LANE" || fields.has("LANE"))) break;
    const value = unwrapValue(text.slice(match.index + match[0].length, start), match[2], match[4] !== "");
    if (key !== "BLOCKERS" && key !== "WAVE_TASKS" && /[\r\n]/.test(value)) {
      if (fields.has("STATUS")) break;
      return null;
    }
    if (!fields.has(key)) fields.set(key, value);
    start = match.index;
  }
  const status = fields.get("STATUS")?.toLowerCase();
  if (status !== "pass" && status !== "fail" && status !== "blocked") return null;
  const laneValue = fields.get("LANE")?.toLowerCase();
  const lane = laneValue === "green" || laneValue === "yellow" || laneValue === "red" ? laneValue : null;
  const summary = fields.get("SUMMARY") || null;
  const blockersRaw = fields.get("BLOCKERS") ?? null;
  const waveTasksRaw = fields.get("WAVE_TASKS") ?? null;
  const blockers = parseArray(blockersRaw, value => typeof value === "string" ? value : null);
  const waveTasks = parseArray(waveTasksRaw, parseTask);
  return {
    kind: "verdict", raw: text, body: text.slice(0, start).trimEnd(), footer: text.slice(start),
    status, lane, summary, blockersRaw, waveTasksRaw, blockers: blockers.items, waveTasks: waveTasks.items,
    partial: pending || summary === null || blockersRaw === null || blockers.partial || waveTasks.partial ||
      (laneValue !== undefined && lane === null),
  };
}

export function parseStageMessage(text: string): StageMessage | null {
  return parseStagePrompt(text) ?? parseStageVerdict(text);
}
