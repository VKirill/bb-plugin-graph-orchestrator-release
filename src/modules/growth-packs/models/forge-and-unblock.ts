import type {
  CapabilityResolveCallInput,
  CapabilityResolveOutput,
  ForgeProposeCallInput,
} from "@/src/contracts/m9-growth-packs-schemas";

const SECRET_GITLEAKS_PATTERNS: readonly RegExp[] = [
  /\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\b(?:api[_-]?key|secret|password|token)\s*[:=]\s*["'][A-Za-z0-9_/-]{12,}["']/i,
];

const DANGEROUS_BYPASS_PATTERNS: readonly RegExp[] = [
  /\bbypass[_\s-]*(?:captcha|turnstile|recaptcha|hcaptcha|antibot)\b/i,
  /\bsolve[_\s-]*captcha\b/i,
  /\brm\s+-rf\s+\/\b/,
];

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-zа-яё0-9]+/gi, " ")
      .trim()
      .split(/\s+/)
      .filter((tok) => tok.length >= 3),
  );
}

function bestTokenMatch(needTokens: ReadonlySet<string>, candidates: readonly string[]): string | null {
  let best: string | null = null;
  let bestScore = 0;
  for (const candidate of candidates) {
    const cTokens = tokenize(candidate);
    let overlap = 0;
    for (const token of needTokens) {
      if (cTokens.has(token) || candidate.toLowerCase().includes(token)) {
        overlap += 1;
      }
    }
    if (overlap > bestScore) {
      bestScore = overlap;
      best = candidate;
    }
  }
  return bestScore > 0 ? best : null;
}

export function resolveCapabilityAcrossStack(input: CapabilityResolveCallInput): CapabilityResolveOutput {
  const needTokens = tokenize(input.need + " " + (input.domain ?? ""));

  const mcpMatch = bestTokenMatch(needTokens, input.availableMcpTools ?? []);
  if (mcpMatch !== null) {
    return {
      resolved: true,
      source: "mcphub",
      matchedTarget: mcpMatch,
      recommendedForgeKind: null,
      reason: "Resolved via existing MCPHub tool: " + mcpMatch,
    };
  }

  const browserMatch = bestTokenMatch(needTokens, input.browserAutomationLoggedIn ?? []);
  if (browserMatch !== null) {
    return {
      resolved: true,
      source: "browser_automation",
      matchedTarget: browserMatch,
      recommendedForgeKind: null,
      reason: "Resolved via logged-in browser automation session: " + browserMatch,
    };
  }

  const playbookMatch = bestTokenMatch(needTokens, input.playbookSlugs ?? []);
  if (playbookMatch !== null) {
    return {
      resolved: true,
      source: "playbook",
      matchedTarget: playbookMatch,
      recommendedForgeKind: null,
      reason: "Resolved via registered workflow playbook: " + playbookMatch,
    };
  }

  const lower = input.need.toLowerCase();
  const needsExecutableApi = /\b(api|webhook|oauth|sql|crm|sync|database|ads|metrics)\b/.test(lower);
  return {
    resolved: false,
    source: "missing",
    matchedTarget: null,
    recommendedForgeKind: needsExecutableApi ? "mcp" : "skill",
    reason: needsExecutableApi
      ? "No existing MCP/browser/playbook match; propose a sandboxed MCP via 2-step Forge."
      : "No existing match; propose a reusable Skill via 2-step Forge.",
  };
}

export function evaluateSandboxedForgeProposal(input: ForgeProposeCallInput): {
  status: "sandbox_passed" | "sandbox_failed";
  gitleaksClean: boolean;
  testsPassed: boolean;
  failureReasons: string[];
} {
  const failureReasons: string[] = [];
  const gitleaksClean = !SECRET_GITLEAKS_PATTERNS.some((pattern) => pattern.test(input.sourceCode));
  if (!gitleaksClean) {
    failureReasons.push("Static secret/gitleaks scanner detected a hardcoded credential or private key.");
  }
  if (DANGEROUS_BYPASS_PATTERNS.some((pattern) => pattern.test(input.sourceCode))) {
    failureReasons.push("Forbidden anti-bot/CAPTCHA bypass or destructive shell pattern detected; use a Human Unblock Card instead.");
  }
  const testsPassed = input.testResults.passedCount > 0 && input.testResults.failedCount === 0;
  if (!testsPassed) {
    failureReasons.push(
      "Sandbox tests did not pass (passed=" +
        String(input.testResults.passedCount) +
        ", failed=" +
        String(input.testResults.failedCount) +
        ").",
    );
  }
  if (input.kind === "spend_policy" && (input.maxSpendCapUsd === null || input.maxSpendCapUsd === undefined)) {
    failureReasons.push("Spend policy artifact requires an explicit maxSpendCapUsd.");
  }

  return {
    status: failureReasons.length === 0 ? "sandbox_passed" : "sandbox_failed",
    gitleaksClean,
    testsPassed,
    failureReasons,
  };
}
