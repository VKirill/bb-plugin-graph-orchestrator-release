import { redactForLog } from "./redaction";
// Structured, zero-dependency logger shared by server, host, and UI contexts.

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
  level: LogLevel;
  scope: string;
  method: string;
  message: string;
  context?: unknown;
}

export type LogSink = (entry: LogEntry, line: string) => void;

export interface LoggerOptions {
  level?: LogLevel;
  sink?: LogSink;
  env?: Record<string, string | undefined>;
}

export interface StructuredLogger {
  readonly scope: string;
  readonly level: LogLevel;
  debug(method: string, message: string, context?: unknown): void;
  info(method: string, message: string, context?: unknown): void;
  warn(method: string, message: string, context?: unknown): void;
  error(method: string, message: string, context?: unknown): void;
}

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

const SENSITIVE_KEY_PATTERN = /token|key|secret|password|authorization/i;

const NON_SENSITIVE_KEY_NAMES = new Set<string>([
  "threadkey",
  "stagekey",
  "stagekeys",
  "collisionkey",
  "primarykey",
  "cachekey",
  "sortkey",
  "groupkey",
  "idempotencykey",
  "entitykey",
  "projectkey",
  "pagekey",
  "aliaskey",
  "settingkey",
  "composerkey",
]);

/** Counts of model tokens. Only a number or null under these names is shown; a text stays hidden. */
const TOKEN_COUNT_KEY_NAMES = new Set<string>([
  "totaltokens",
  "tokenstotal",
  "cachereadtokens",
  "outputtokens",
  "tokenusageevents",
]);

function isTokenCount(key: string, value: unknown): boolean {
  return TOKEN_COUNT_KEY_NAMES.has(key.toLowerCase()) && (value === null || typeof value === "number");
}

function isSensitiveKey(key: string): boolean {
  if (NON_SENSITIVE_KEY_NAMES.has(key.toLowerCase())) {
    return false;
  }
  return SENSITIVE_KEY_PATTERN.test(key);
}

export const REDACTED_VALUE = "[REDACTED]";

function readEnv(): Record<string, string | undefined> | undefined {
  if (typeof process !== "undefined" && process !== null && typeof process.env !== "undefined") {
    return process.env as Record<string, string | undefined>;
  }
  return undefined;
}

function normalizeLevel(raw: string | undefined): LogLevel | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const value = raw.trim().toLowerCase();
  if (value === "debug" || value === "info" || value === "warn" || value === "error") {
    return value;
  }
  return undefined;
}

export function resolveLogLevel(env?: Record<string, string | undefined>): LogLevel {
  const source = env ?? readEnv();
  const explicit = normalizeLevel(source?.GRAPH_ORCHESTRATOR_LOG_LEVEL) ?? normalizeLevel(source?.LOG_LEVEL);
  if (explicit !== undefined) {
    return explicit;
  }
  const nodeEnv = source?.NODE_ENV;
  if (typeof nodeEnv === "string" && nodeEnv.trim().toLowerCase() === "production") {
    return "info";
  }
  return "debug";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function toErrorObject(error: Error): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: error.name,
    message: error.message,
  };
  if (typeof error.stack === "string") {
    out.stack = error.stack;
  }
  const extra = error as unknown as Record<string, unknown>;
  for (const key of Object.keys(extra)) {
    if (key !== "name" && key !== "message" && key !== "stack") {
      out[key] = extra[key];
    }
  }
  return out;
}

function redactDeep(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === "string") {
    return redactForLog(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "undefined" || value === null) {
    return value;
  }
  if (typeof value === "bigint" || typeof value === "symbol" || typeof value === "function") {
    return String(value);
  }
  if (!isRecord(value)) {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    const list = (value as Array<unknown>).map((item) => redactDeep(item, seen));
    seen.delete(value);
    return list;
  }
  const source: Record<string, unknown> = value instanceof Error ? toErrorObject(value) : (value as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    if (isSensitiveKey(key) && !isTokenCount(key, source[key])) {
      out[key] = REDACTED_VALUE;
    } else {
      out[key] = redactDeep(source[key], seen);
    }
  }
  seen.delete(value);
  return out;
}

export function redactSensitiveValue(value: unknown): unknown {
  return redactDeep(value, new WeakSet<object>());
}

function stringifyContext(context: unknown): string | undefined {
  if (typeof context === "undefined") {
    return undefined;
  }
  try {
    return JSON.stringify(context);
  } catch {
    try {
      return String(context);
    } catch {
      return "[Unserializable]";
    }
  }
}

export function formatLogLine(scope: string, method: string, message: string, context?: unknown): string {
  const prefix = "[" + scope + "." + method + "] " + message;
  if (typeof context === "undefined") {
    return prefix;
  }
  const redacted = redactSensitiveValue(context);
  const rendered = stringifyContext(redacted);
  if (rendered === undefined) {
    return prefix;
  }
  return prefix + " " + rendered;
}

function defaultSink(entry: LogEntry, line: string): void {
  if (typeof console === "undefined") {
    return;
  }
  if (entry.level === "debug") {
    if (typeof console.debug === "function") {
      console.debug(line);
    } else {
      console.log(line);
    }
  } else if (entry.level === "info") {
    console.info(line);
  } else if (entry.level === "warn") {
    console.warn(line);
  } else {
    console.error(line);
  }
}

export function createLogger(scope: string, options?: LoggerOptions): StructuredLogger {
  const env = options?.env ?? readEnv();
  const level = options?.level ?? resolveLogLevel(env);
  const sink = options?.sink ?? defaultSink;
  const shouldEmit = (entryLevel: LogLevel): boolean => LEVEL_RANK[entryLevel] >= LEVEL_RANK[level];
  const emit = (entryLevel: LogLevel, method: string, text: string, context: unknown): void => {
    if (!shouldEmit(entryLevel)) {
      return;
    }
    const message = redactForLog(text);
    const redacted = typeof context === "undefined" ? undefined : redactSensitiveValue(context);
    const entry: LogEntry = {
      level: entryLevel,
      scope,
      method,
      message,
    };
    if (typeof redacted !== "undefined") {
      entry.context = redacted;
    }
    sink(entry, formatLogLine(scope, method, message, redacted));
  };
  return {
    scope,
    level,
    debug(method: string, message: string, context?: unknown): void {
      emit("debug", method, message, context);
    },
    info(method: string, message: string, context?: unknown): void {
      emit("info", method, message, context);
    },
    warn(method: string, message: string, context?: unknown): void {
      emit("warn", method, message, context);
    },
    error(method: string, message: string, context?: unknown): void {
      emit("error", method, message, context);
    },
  };
}
