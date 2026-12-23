import { createHash } from "node:crypto";

/** The same for the same content, whatever order the fields have. Stored numbers of approvals rest on it: never change it. */
function canonicalJsonStringify(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (value === undefined) {
    return "null";
  }
  const kind = typeof value;
  if (kind === "string") {
    const text = value as string;
    return JSON.stringify(text) ?? '""';
  }
  if (kind === "number" || kind === "boolean") {
    const rendered = JSON.stringify(value);
    return rendered ?? "null";
  }
  if (Array.isArray(value)) {
    const items = (value as readonly unknown[]).map(item => canonicalJsonStringify(item));
    return "[" + items.join(",") + "]";
  }
  if (kind === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter(key => record[key] !== undefined && typeof record[key] !== "function")
      .sort();
    const parts = keys.map(key => {
      const encodedKey = JSON.stringify(key) ?? '"' + key + '"';
      return encodedKey + ":" + canonicalJsonStringify(record[key]);
    });
    return "{" + parts.join(",") + "}";
  }
  return "null";
}

export function shaOfContent(payload: unknown): string {
  return createHash("sha256").update(canonicalJsonStringify(payload), "utf8").digest("hex");
}
