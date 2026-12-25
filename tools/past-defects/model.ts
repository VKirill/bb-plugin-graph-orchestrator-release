import { spawn } from "node:child_process";
import { z } from "zod";
import { stageResultInputSchema, type StageResult } from "@/src/contracts/stage-result-schemas";

/**
 * Reads files of its folder and nothing else: no shell, no settings, memory, hooks or servers of the person who starts it.
 * Without a shell the reviewer cannot look up the later fix in the history it shares with this repository.
 */
const CLAUDE_COMMAND: readonly string[] = [
  "claude", "-p", "--model", "{model}", "--restricted", "--safe-mode", "--strict-mcp-config", "--tools", "Read,Grep,Glob",
  "--no-session-persistence", "--output-format", "json", "--json-schema", "{schema}",
];

export function commandFor(options: { model: string; effort: string | undefined; command: string | undefined; schemaFile: string }): string[] {
  const template = options.command === undefined
    ? [...CLAUDE_COMMAND, ...(options.effort === undefined ? [] : ["--effort", options.effort])]
    : z.array(z.string().min(1)).min(1).parse(JSON.parse(options.command));
  const values: Record<string, string> = { "{model}": options.model, "{schema}": answerSchema(), "{schema-file}": options.schemaFile };
  return template.map((part) => values[part] ?? part);
}

/** The form of a reviewer: a verdict and findings. Claude Code refuses a schema that names its dialect. */
export function answerSchema(): string {
  const { status, summary, findings } = stageResultInputSchema.shape;
  const form = z.strictObject({
    status: status.describe("pass: you found nothing. fail: you hand in findings. blocked: you could not do the review"),
    summary,
    findings: findings.unwrap(),
  });
  const { $schema: _dialect, ...schema } = z.toJSONSchema(form, { io: "input" });
  return JSON.stringify(schema);
}

export interface Answer {
  /** Null when there is no usable answer; `problem` says why. */
  result: StageResult | null;
  problem: string | null;
  costUsd: number | null;
  /** The models that really worked, as far as the command says so. */
  models: string[];
}

/** What Claude Code prints around an answer. Another command may print the answer alone. */
const envelopeSchema = z.looseObject({
  type: z.literal("result"),
  is_error: z.boolean().optional(),
  result: z.string().optional(),
  structured_output: z.unknown().optional(),
  total_cost_usd: z.number().optional(),
  modelUsage: z.record(z.string(), z.unknown()).optional(),
});

function jsonOf(text: string): unknown {
  for (const part of [text, text.trim().split("\n").at(-1)!]) {
    try {
      return JSON.parse(part);
    } catch {
      // Some commands print lines of their own first, so the last line is tried as well.
    }
  }
  return undefined;
}

export function readAnswer(stdout: string): Answer {
  const printed = jsonOf(stdout);
  const envelope = envelopeSchema.safeParse(printed);
  const about = { costUsd: envelope.data?.total_cost_usd ?? null, models: Object.keys(envelope.data?.modelUsage ?? {}) };
  const none = (problem: string): Answer => ({ result: null, problem, ...about });
  if (stdout.trim() === "") return none("the output is empty");
  if (printed === undefined) return none("the output is no JSON: " + stdout.trim().slice(0, 300));
  if (envelope.data?.is_error === true) return none("the command reports an error: " + (envelope.data.result ?? "").slice(0, 300));
  const form = stageResultInputSchema.safeParse(envelope.success ? envelope.data.structured_output : printed);
  if (!form.success) return none("the answer does not fit the form: " + z.prettifyError(form.error).slice(0, 300));
  const findings = form.data.findings ?? [];
  if (form.data.status === "blocked" && findings.length === 0) return none("the reviewer could not do the review: " + form.data.summary);
  // In a run the tool sends such a form back; here nobody can ask again.
  if (form.data.status === "fail" && findings.length === 0) return none("the review failed the change without naming a finding");
  return { result: form.data, problem: null, ...about };
}

/** Starts the command in the folder, with the task on its input. A model that takes too long gave no answer. */
export function askModel(options: {
  command: readonly string[]; task: string; folder: string; timeoutMs: number; signal: AbortSignal;
}): Promise<Answer & { output: string }> {
  // A chat of BB or Claude Code may start this; its session must not reach the reviewer. A sign-in may.
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => name === "CLAUDE_CODE_OAUTH_TOKEN" || !/^(?:BB_|CLAUDE|AI_AGENT$)/.test(name)));
  return new Promise((resolve) => {
    const child = spawn(options.command[0]!, options.command.slice(1), { cwd: options.folder, env, detached: true });
    let stdout = "";
    let stderr = "";
    let stopped: string | null = null;
    const stop = (reason: string): void => {
      stopped ??= reason;
      try {
        // The whole group: a command may have started others.
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        // It has ended already.
      }
    };
    const timer = setTimeout(() => stop(`no answer within ${String(options.timeoutMs / 60_000)} minutes`), options.timeoutMs);
    const interrupt = (): void => stop("interrupted");
    options.signal.addEventListener("abort", interrupt, { once: true });
    const finish = (failure: string | null): void => {
      clearTimeout(timer);
      options.signal.removeEventListener("abort", interrupt);
      const answer = readAnswer(stdout);
      const problem = stopped ?? failure;
      resolve({
        ...(problem === null ? answer : { ...answer, result: null, problem: [problem, answer.problem, stderr.trim().slice(-300)].filter(Boolean).join("; ") }),
        output: stdout,
      });
    };
    child.stdout.setEncoding("utf8").on("data", (text: string) => { stdout += text; });
    child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
    child.on("error", (error) => finish("the command did not start: " + error.message));
    child.on("close", (code) => finish(code === 0 ? null : `the command ended with ${String(code)}`));
    // A command that ends early closes its input; its exit says why.
    child.stdin.on("error", () => undefined).end(options.task);
    if (options.signal.aborted) interrupt();
  });
}
