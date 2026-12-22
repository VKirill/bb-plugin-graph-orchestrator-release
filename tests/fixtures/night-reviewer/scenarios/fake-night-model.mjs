import fs from "node:fs";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function readScenario(path) {
  if (!path) {
    return { rules: [] };
  }
  const parsed = JSON.parse(fs.readFileSync(path, "utf8"));
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { rules: [] };
}

function promptType(systemPrompt) {
  if (systemPrompt.startsWith("You are a CLI authentication probe")) return "probe";
  if (systemPrompt.startsWith("You are the night reviewer")) return "extract";
  if (systemPrompt.startsWith("You check lessons")) return "check";
  if (systemPrompt.startsWith("You keep a list of lessons")) return "judge";
  if (systemPrompt.startsWith("Two lessons were marked")) return "confirm";
  return "unknown";
}

function matchNeedles(rule, text) {
  const needles = Array.isArray(rule.match) ? rule.match : [rule.match];
  return needles.every((needle) => typeof needle !== "string" || needle.length === 0 || text.includes(needle));
}

function matches(rule, type, stdin, priorEntries) {
  if (rule.type !== type || !matchNeedles(rule, stdin)) return false;
  if (!Number.isInteger(rule.occurrence)) return true;
  const priorCount = priorEntries.filter((entry) => entry.type === type && matchNeedles(rule, entry.stdin)).length;
  return priorCount + 1 === rule.occurrence;
}

function defaultCheckPayload(stdin) {
  const match = /<lessons>\n([\s\S]*?)\n<\/lessons>/.exec(stdin);
  let lessons = [];
  try {
    lessons = match ? JSON.parse(match[1]) : [];
  } catch {
    lessons = [];
  }
  return {
    results: Array.isArray(lessons)
      ? lessons.map((lesson) => ({ id: lesson.id, ok: true, wrong: "", fix: {}, drop: false }))
      : [],
  };
}

function defaultJudgePayload(stdin) {
  const existing = stdin.split("EXISTING\n")[1] ?? "";
  const firstLine = existing.split("\n").find((line) => line.trim().length > 0) ?? "";
  const closest = firstLine.includes(":") ? firstLine.slice(0, firstLine.indexOf(":")).trim() : "none";
  return {
    newMistake: "unspecified new mistake",
    closest: closest || "none",
    oldMistake: "unspecified existing mistake",
    quote: "",
    covered: false,
  };
}

function defaultPayload(type, stdin) {
  if (type === "probe") return { ok: true };
  if (type === "extract") return { lessons: [], skipped: [] };
  if (type === "check") return defaultCheckPayload(stdin);
  if (type === "judge") return defaultJudgePayload(stdin);
  if (type === "confirm") return { stepInA: "first action", stepInB: "second action", same: false };
  return { ok: true };
}

function usageFor(entry) {
  return entry.usage ?? {
    input_tokens: 11,
    cache_creation_input_tokens: 2,
    cache_read_input_tokens: 3,
    output_tokens: 7,
  };
}

function materializePayload(entry, type, stdin) {
  const payload = entry.payload ?? defaultPayload(type, stdin);
  if (type === "judge" && payload && typeof payload === "object" && payload.closest === "*") {
    return { ...payload, closest: defaultJudgePayload(stdin).closest };
  }
  return payload;
}

function resultText(entry, type, stdin) {
  if (typeof entry.result === "string") return entry.result;
  return JSON.stringify(materializePayload(entry, type, stdin));
}

const stdin = await readStdin();
const argv = process.argv.slice(2);
const promptFlagIndex = argv.indexOf("--system-prompt-file");
const systemPromptFile = promptFlagIndex >= 0 ? argv[promptFlagIndex + 1] : null;
const systemPrompt = systemPromptFile && fs.existsSync(systemPromptFile)
  ? fs.readFileSync(systemPromptFile, "utf8")
  : "";
const type = promptType(systemPrompt);
const scenario = readScenario(process.env.NIGHT_REVIEW_SCENARIO_FILE);
const rules = Array.isArray(scenario.rules) ? scenario.rules : [];
const logPath = process.env.NIGHT_REVIEW_MODEL_LOG_FILE;
// Several of these run at once: the last line may still be half written by another one.
const logText = logPath && fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
const priorEntries = logText.slice(0, logText.lastIndexOf("\n") + 1)
  .split("\n").filter((line) => line.trim().length > 0).map((line) => JSON.parse(line));
const entry = rules.find((rule) => rule && typeof rule === "object" && matches(rule, type, stdin, priorEntries)) ?? { mode: "ok" };
const mode = typeof entry.mode === "string" ? entry.mode : "ok";
const index = priorEntries.length;
if (logPath) {
  fs.appendFileSync(logPath, JSON.stringify({
    index,
    type,
    mode,
    argv,
    stdin,
    systemPrompt,
    model: argv[argv.indexOf("--model") + 1] ?? null,
  }) + "\n", "utf8");
}
if (typeof entry.stderr === "string") {
  process.stderr.write(entry.stderr);
}

function writeEnvelope(overrides = {}) {
  process.stdout.write(JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: resultText(entry, type, stdin),
    usage: usageFor(entry),
    ...overrides,
  }));
}

if (mode === "ok") {
  writeEnvelope();
} else if (mode === "malformed") {
  process.stdout.write(entry.stdout ?? "this is not a json envelope");
  process.exitCode = entry.exitCode ?? 0;
} else if (mode === "error") {
  writeEnvelope({
    subtype: "error_during_execution",
    is_error: true,
    result: entry.message ?? resultText(entry, type, stdin),
  });
  process.exitCode = entry.exitCode ?? 0;
} else if (mode === "not_logged_in") {
  process.stderr.write(entry.message ?? "Not logged in. Run claude login to authenticate.");
  process.exitCode = entry.exitCode ?? 1;
} else if (mode === "slow") {
  await new Promise((resolve) => setTimeout(resolve, entry.delayMs ?? 10000));
  writeEnvelope();
} else {
  process.stderr.write(`unknown fake night model mode: ${mode}`);
  process.exitCode = 2;
}
