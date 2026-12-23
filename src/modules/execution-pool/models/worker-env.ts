/** The environment a command of a run gets: only what is on this list, so no key of the machine reaches it. */
export const ZERO_LEAK_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TZ",
  "TMPDIR",
  "TERM",
  "NODE_ENV",
  "CI",
  "GIT_TERMINAL_PROMPT",
] as const;

export const ORCH_WORKER_GATEWAY_ENV_PREFIX = "ORCH_WORKER_GATEWAY_";

const ZERO_LEAK_ENV_ALLOWLIST_KEYS = new Set<string>(ZERO_LEAK_ENV_ALLOWLIST);

export interface ZeroLeakEnvProjectionResult {
  env: Record<string, string>;
  strippedKeys: string[];
  exposedKeys: string[];
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

function isValidExplicitEnvKey(key: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !key.includes("=") && !key.includes("\0");
}

function isAllowedExplicitEnvKey(key: string): boolean {
  return isValidExplicitEnvKey(key) && key.startsWith(ORCH_WORKER_GATEWAY_ENV_PREFIX);
}

export function projectZeroLeakEnv(
  sourceEnv: Readonly<Record<string, string | undefined>>,
  explicitExtras?: Readonly<Record<string, string>>,
): ZeroLeakEnvProjectionResult {
  const env: Record<string, string> = {};
  const stripped = new Set<string>();

  for (const key of Object.keys(sourceEnv)) {
    const value = sourceEnv[key];
    if (ZERO_LEAK_ENV_ALLOWLIST_KEYS.has(key) && typeof value === "string") {
      env[key] = value;
    } else {
      stripped.add(key);
    }
  }

  if (explicitExtras !== undefined) {
    for (const [key, value] of Object.entries(explicitExtras)) {
      if (isAllowedExplicitEnvKey(key)) {
        env[key] = value;
      } else {
        stripped.add(key);
      }
    }
  }

  return {
    env,
    strippedKeys: sortedUnique(stripped),
    exposedKeys: Object.keys(env).sort(),
  };
}
