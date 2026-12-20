import { createLogger, type StructuredLogger } from "@/src/shared/logger";

export interface CodeIntelProbeResult {
  repowiseAvailable: boolean;
  gitnexusAvailable: boolean;
  symbols: string[];
  summaryHints: string[];
  skippedReason?: string;
}

export interface CodeIntelProbeParams {
  repowiseUrl: string;
  gitnexusUrl: string;
  query: string;
  bearerTokenEnvName?: string;
  bearerToken?: string;
  signal?: AbortSignal;
}

export interface CodeIntelRepoOptions {
  fetchFn?: typeof fetch;
  enableNetworkInTest?: boolean;
  timeoutMs?: number;
  logger?: StructuredLogger;
}

export interface CodeIntelRepo {
  probeAndQueryCodeIntel(params: CodeIntelProbeParams): Promise<CodeIntelProbeResult>;
}

interface EndpointProbeResult {
  available: boolean;
  symbols: string[];
  summaryHints: string[];
}

const DEFAULT_TIMEOUT_MS = 1500;
const MAX_HINTS_PER_ENDPOINT = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pushHint(list: string[], value: unknown): void {
  if (typeof value !== "string") {
    return;
  }
  const trimmed = value.trim();
  if (trimmed === "" || list.includes(trimmed) || list.length >= MAX_HINTS_PER_ENDPOINT) {
    return;
  }
  list.push(trimmed);
}

function collectNamedEntry(
  entry: unknown,
  symbols: string[],
  summaryHints: string[],
): void {
  if (typeof entry === "string") {
    pushHint(symbols, entry);
    return;
  }
  if (!isRecord(entry)) {
    return;
  }
  pushHint(symbols, entry["symbol"]);
  pushHint(symbols, entry["name"]);
  pushHint(summaryHints, entry["summary"]);
  pushHint(summaryHints, entry["description"]);
}

function collectEndpointHints(payload: unknown): { valid: boolean; symbols: string[]; summaryHints: string[] } {
  const symbols: string[] = [];
  const summaryHints: string[] = [];
  if (!isRecord(payload) || !("result" in payload) || "error" in payload) {
    return { valid: false, symbols, summaryHints };
  }
  const result = payload["result"];
  if (!isRecord(result) && !Array.isArray(result)) {
    return { valid: false, symbols, summaryHints };
  }

  const toolEntries = isRecord(result) && Array.isArray(result["tools"])
    ? result["tools"]
    : Array.isArray(result)
      ? result
      : [];
  for (const tool of toolEntries) {
    if (typeof tool === "string") {
      pushHint(summaryHints, tool);
      continue;
    }
    if (!isRecord(tool)) {
      continue;
    }
    const toolName = tool["name"];
    if (typeof toolName === "string" && toolName.trim() !== "") {
      pushHint(summaryHints, toolName);
    }
    pushHint(summaryHints, tool["description"]);
    pushHint(summaryHints, tool["summary"]);
  }

  if (isRecord(result)) {
    const serverInfo = isRecord(result["serverInfo"]) ? result["serverInfo"] : null;
    if (serverInfo !== null) {
      pushHint(summaryHints, serverInfo["name"]);
    }
    for (const key of ["symbols", "matches", "nodes", "results"] as const) {
      const entries = result[key];
      if (!Array.isArray(entries)) {
        continue;
      }
      for (const entry of entries) {
        collectNamedEntry(entry, symbols, summaryHints);
      }
    }
    pushHint(summaryHints, result["summary"]);
    pushHint(summaryHints, result["answer"]);
  }

  return { valid: true, symbols, summaryHints };
}

function mergeDeduped(left: readonly string[], right: readonly string[]): string[] {
  const out: string[] = [];
  for (const value of [...left, ...right]) {
    if (!out.includes(value)) {
      out.push(value);
    }
  }
  return out;
}

function redactSecretValues(values: readonly string[], secret: string | null): string[] {
  if (secret === null) {
    return [...values];
  }
  return values.map((value) => value.split(secret).join("[REDACTED]"));
}

function resolveTimeoutMs(timeoutMs: number | undefined): number {
  if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return Math.floor(timeoutMs);
  }
  return DEFAULT_TIMEOUT_MS;
}

function networkDisabledInTest(options: CodeIntelRepoOptions | undefined): boolean {
  const underTest = typeof process.env["VITEST"] === "string" || process.env["NODE_ENV"] === "test";
  if (!underTest) {
    return false;
  }
  return options?.enableNetworkInTest !== true && typeof options?.fetchFn !== "function";
}

function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (response: T | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(response);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref();
    promise.then(
      (response) => finish(response),
      () => finish(null),
    );
  });
}

export function createCodeIntelRepo(options?: CodeIntelRepoOptions): CodeIntelRepo {
  const logger = options?.logger ?? createLogger("CodeIntelRepo");
  const timeoutMs = resolveTimeoutMs(options?.timeoutMs);
  const fetchFn = options?.fetchFn ?? fetch;

  async function parseMcpResponsePayload(response: Response, timeoutMsBudget: number): Promise<unknown> {
    const contentType = typeof response.headers?.get === "function"
      ? (response.headers.get("content-type") ?? "").toLowerCase()
      : "";
    if (contentType.includes("text/event-stream") && typeof response.text === "function") {
      const rawText = await raceWithTimeout(Promise.resolve().then(() => response.text()), timeoutMsBudget);
      if (typeof rawText !== "string") {
        return null;
      }
      for (const line of rawText.split(/\r?\n/)) {
        if (!line.startsWith("data:")) {
          continue;
        }
        const jsonPart = line.slice(5).trim();
        if (jsonPart === "") {
          continue;
        }
        try {
          return JSON.parse(jsonPart) as unknown;
        } catch {
          continue;
        }
      }
      return null;
    }
    if (typeof response.json === "function") {
      const parsed = await raceWithTimeout(Promise.resolve().then(() => response.json()), timeoutMsBudget);
      if (parsed !== null) {
        return parsed;
      }
    }
    if (typeof response.text === "function") {
      const rawText = await raceWithTimeout(Promise.resolve().then(() => response.text()), timeoutMsBudget);
      if (typeof rawText === "string") {
        for (const line of rawText.split(/\r?\n/)) {
          if (line.startsWith("data:")) {
            try {
              return JSON.parse(line.slice(5).trim()) as unknown;
            } catch {
              continue;
            }
          }
        }
      }
    }
    return null;
  }

  async function probeEndpoint(
    url: string,
    authorizationHeader: string | null,
    bearerToken: string | null,
    outerSignal: AbortSignal | undefined,
  ): Promise<EndpointProbeResult> {
    const signal = AbortSignal.any([
      AbortSignal.timeout(timeoutMs),
      ...(outerSignal !== undefined ? [outerSignal] : []),
    ]);
    const headers: Record<string, string> = {
      "accept": "application/json, text/event-stream",
      "content-type": "application/json",
    };
    if (authorizationHeader !== null) {
      headers["authorization"] = authorizationHeader;
    }
    const rpcPayloads = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "bb-plugin-graph-orchestrator", version: "0.2.0" },
        },
      },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    ];
    for (const rpcBody of rpcPayloads) {
      try {
        const fetchPromise = Promise.resolve().then(() => fetchFn(url, {
          method: "POST",
          headers,
          body: JSON.stringify(rpcBody),
          signal,
        }));
        const response = await raceWithTimeout(fetchPromise, timeoutMs);
        if (response === null) {
          continue;
        }
        const responseOk = typeof response.ok === "boolean"
          ? response.ok
          : response.status >= 200 && response.status < 300;
        if (!responseOk) {
          continue;
        }
        const payload = await parseMcpResponsePayload(response, timeoutMs);
        if (payload === null) {
          continue;
        }
        const hints = collectEndpointHints(payload);
        if (hints.valid) {
          return {
            available: true,
            symbols: redactSecretValues(hints.symbols, bearerToken),
            summaryHints: redactSecretValues(hints.summaryHints, bearerToken),
          };
        }
      } catch {
        continue;
      }
    }
    return { available: false, symbols: [], summaryHints: [] };
  }

  return {
    async probeAndQueryCodeIntel(params: CodeIntelProbeParams): Promise<CodeIntelProbeResult> {
      if (networkDisabledInTest(options)) {
        return {
          repowiseAvailable: false,
          gitnexusAvailable: false,
          symbols: [],
          summaryHints: [],
          skippedReason: "test_network_disabled",
        };
      }

      const startedAt = Date.now();
      const envToken = typeof params.bearerTokenEnvName === "string" && params.bearerTokenEnvName !== ""
        ? process.env[params.bearerTokenEnvName]
        : undefined;
      const resolvedToken = typeof params.bearerToken === "string" && params.bearerToken !== ""
        ? params.bearerToken
        : envToken;
      const secretToRedact = typeof resolvedToken === "string" && resolvedToken !== "" ? resolvedToken : null;
      const authorizationHeader = secretToRedact === null ? null : "Bearer " + secretToRedact;
      const [repowise, gitnexus] = await Promise.all([
        probeEndpoint(params.repowiseUrl, authorizationHeader, secretToRedact, params.signal),
        probeEndpoint(params.gitnexusUrl, authorizationHeader, secretToRedact, params.signal),
      ]);
      const result: CodeIntelProbeResult = {
        repowiseAvailable: repowise.available,
        gitnexusAvailable: gitnexus.available,
        symbols: mergeDeduped(repowise.symbols, gitnexus.symbols),
        summaryHints: mergeDeduped(repowise.summaryHints, gitnexus.summaryHints),
      };
      logger.debug("probeAndQueryCodeIntel", "Code intelligence endpoints probed", {
        repowiseAvailable: result.repowiseAvailable,
        gitnexusAvailable: result.gitnexusAvailable,
        durationMs: Date.now() - startedAt,
      });
      return result;
    },
  };
}
