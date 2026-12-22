import fs from "node:fs";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function normalizeEntry(raw) {
  if (typeof raw === "string") {
    return { mode: raw };
  }
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    return raw;
  }
  return { mode: "ok" };
}

function readSequence(sequencePath) {
  if (!sequencePath) {
    return [{ mode: "ok" }];
  }
  const parsed = JSON.parse(fs.readFileSync(sequencePath, "utf8"));
  const rawEntries = Array.isArray(parsed) ? parsed : parsed.responses;
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
    return [{ mode: "ok" }];
  }
  return rawEntries.map(normalizeEntry);
}

function usageFor(entry) {
  return entry.usage ?? {
    input_tokens: 11,
    cache_creation_input_tokens: 2,
    cache_read_input_tokens: 3,
    output_tokens: 7,
  };
}

function resultText(entry) {
  if (typeof entry.result === "string") {
    return entry.result;
  }
  return JSON.stringify(entry.payload ?? { ok: true });
}

function writeEnvelope(entry, overrides = {}) {
  process.stdout.write(JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: resultText(entry),
    usage: usageFor(entry),
    ...overrides,
  }));
}

const stdin = await readStdin();
const sequencePath = process.env.FAKE_CLAUDE_SEQUENCE_FILE;
const logPath = process.env.FAKE_CLAUDE_LOG_FILE;
let previousCalls = 0;
if (logPath && fs.existsSync(logPath)) {
  previousCalls = fs.readFileSync(logPath, "utf8").split("\n").filter((line) => line.trim().length > 0).length;
}

let entries;
try {
  entries = readSequence(sequencePath);
} catch (error) {
  process.stderr.write(`fake claude sequence is invalid: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}

const entry = entries[Math.min(previousCalls, entries.length - 1)];
const mode = typeof entry.mode === "string" ? entry.mode : "ok";
const argv = process.argv.slice(2);
const promptFlagIndex = argv.indexOf("--system-prompt-file");
const systemPromptFile = promptFlagIndex >= 0 ? argv[promptFlagIndex + 1] : null;
const systemPrompt = systemPromptFile && fs.existsSync(systemPromptFile)
  ? fs.readFileSync(systemPromptFile, "utf8")
  : null;
if (logPath) {
  fs.appendFileSync(logPath, JSON.stringify({
    index: previousCalls,
    pid: process.pid,
    mode,
    argv,
    cwd: process.cwd(),
    cwdEntries: fs.readdirSync(process.cwd()),
    stdin,
    systemPromptFile,
    systemPrompt,
    home: process.env.HOME ?? null,
    userProfile: process.env.USERPROFILE ?? null,
    secretKey: process.env.FAKE_SECRET_KEY ?? null,
  }) + "\n", "utf8");
}
if (typeof entry.stderr === "string") {
  process.stderr.write(entry.stderr);
}

if (mode === "term-resistant") {
  process.on("SIGTERM", () => {
    const sigtermPath = process.env.FAKE_CLAUDE_SIGTERM_FILE;
    if (sigtermPath) {
      try {
        fs.appendFileSync(sigtermPath, `${process.pid}\n`, "utf8");
      } catch {
        void 0;
      }
    }
  });
  const heartbeatPath = process.env.FAKE_CLAUDE_HEARTBEAT_FILE;
  let heartbeatCount = 0;
  const writeHeartbeat = () => {
    if (!heartbeatPath) {
      return;
    }
    try {
      fs.writeFileSync(heartbeatPath, `${process.pid}:${heartbeatCount}:${Date.now()}\n`, "utf8");
      heartbeatCount += 1;
    } catch {
      void 0;
    }
  };
  writeHeartbeat();
  setInterval(writeHeartbeat, 20);
  const stdoutBytes = Number.isInteger(entry.stdoutBytes) ? entry.stdoutBytes : 0;
  const stdoutDelayMs = Number.isInteger(entry.stdoutDelayMs) ? entry.stdoutDelayMs : 0;
  if (stdoutBytes > 0) {
    const writeStdout = () => {
      process.stdout.write("x".repeat(stdoutBytes));
    };
    if (stdoutDelayMs > 0) {
      setTimeout(writeStdout, stdoutDelayMs);
    } else {
      writeStdout();
    }
  }
} else if (mode === "slow") {
  await new Promise((resolve) => setTimeout(resolve, entry.delayMs ?? 10000));
  writeEnvelope(entry);
} else if (mode === "ok") {
  writeEnvelope(entry);
} else if (mode === "malformed") {
  process.stdout.write(entry.stdout ?? "this is not a json envelope");
  process.exitCode = entry.exitCode ?? 0;
} else if (mode === "error") {
  writeEnvelope(entry, {
    subtype: "error_during_execution",
    is_error: true,
    result: entry.message ?? resultText(entry),
  });
  process.exitCode = entry.exitCode ?? 0;
} else if (mode === "not_logged_in") {
  process.stderr.write(entry.message ?? "Not logged in. Run claude login to authenticate.");
  process.exitCode = entry.exitCode ?? 1;
} else {
  process.stderr.write(`unknown fake claude mode: ${mode}`);
  process.exitCode = 2;
}
