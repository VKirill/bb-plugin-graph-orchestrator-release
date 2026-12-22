export interface Stage0CheckSpec {
  id: "typecheck" | "lint" | "test" | "build";
  label: string;
  argv: string[];
  timeoutMs: number;
}

export interface Stage0CheckExecutionSummary {
  id: string;
  label: string;
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  errorSnippet?: string;
}

function isRunnableScript(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    return false;
  }
  if (/no test specified/i.test(trimmed)) {
    return false;
  }
  // Skip interactive watch-mode scripts that would hang Stage-0.
  if (/(?:^|\s)(?:--watch|watch)(?:\s|$)/i.test(trimmed) && !/--watch(?:All)?=false/i.test(trimmed)) {
    return false;
  }
  return true;
}

export function detectStage0ProjectChecks(packageJsonRaw: string | null | undefined): Stage0CheckSpec[] {
  if (typeof packageJsonRaw !== "string" || packageJsonRaw.trim() === "") {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(packageJsonRaw);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return [];
  }
  const scripts = (parsed as { scripts?: unknown }).scripts;
  if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts)) {
    return [];
  }
  const record = scripts as Record<string, unknown>;
  const checks: Stage0CheckSpec[] = [];

  if (isRunnableScript(record["typecheck"])) {
    checks.push({
      id: "typecheck",
      label: "npm run typecheck",
      argv: ["npm", "run", "typecheck"],
      timeoutMs: 45000,
    });
  }
  if (isRunnableScript(record["lint"])) {
    checks.push({
      id: "lint",
      label: "npm run lint",
      argv: ["npm", "run", "lint"],
      timeoutMs: 45000,
    });
  }
  if (isRunnableScript(record["test"])) {
    checks.push({
      id: "test",
      label: "npm test",
      argv: ["npm", "test"],
      timeoutMs: 60000,
    });
  }
  if (isRunnableScript(record["build"])) {
    checks.push({
      id: "build",
      label: "npm run build",
      argv: ["npm", "run", "build"],
      timeoutMs: 90000,
    });
  }

  return checks;
}

const SECRET_LEAK_PATTERNS: readonly { name: string; regex: RegExp }[] = [
  { name: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{24,}\b/ },
  { name: "OpenAI/Anthropic API key", regex: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}\b/ },
  { name: "Private key block", regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

export function scanAddedLinesForSecretLeaks(diffStdout: string): string[] {
  const findings: string[] = [];
  for (const line of diffStdout.split(/\r?\n/)) {
    if (!line.startsWith("+") || line.startsWith("+++")) {
      continue;
    }
    for (const pattern of SECRET_LEAK_PATTERNS) {
      if (pattern.regex.test(line)) {
        findings.push(`Potential secret leak in added diff line (${pattern.name})`);
      }
    }
  }
  return [...new Set(findings)];
}

export function formatStage0ChecksReceipt(results: readonly Stage0CheckExecutionSummary[]): string {
  if (results.length === 0) {
    return "Project checks: none detected in package.json.";
  }
  const tokens = results.map((item) =>
    item.passed
      ? `${item.label} ✓`
      : item.timedOut
        ? `${item.label} TIMEOUT`
        : `${item.label} FAIL (exit ${String(item.exitCode)})`,
  );
  return "Project checks: " + tokens.join(" · ");
}
