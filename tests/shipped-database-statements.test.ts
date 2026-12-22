import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ALL_MIGRATION_STATEMENTS } from "@/server";

/**
 * BB numbers database statements by position and never runs a number twice.
 * One statement edited, moved or added in the middle breaks every installed copy.
 * After a release with new statements at the end, raise both values together.
 */
const SHIPPED_COUNT = 108;
const SHIPPED_FINGERPRINT = "0764c495b64a8f402823759a7c1fc3b4a8c68ab9fd27030f07c224bcb3662d59";

describe("shipped database statements", () => {
  it("stay as they were released; new ones come after them", () => {
    const shipped = ALL_MIGRATION_STATEMENTS.slice(0, SHIPPED_COUNT);
    expect(shipped).toHaveLength(SHIPPED_COUNT);
    expect(createHash("sha256").update(shipped.join("\n;\n")).digest("hex")).toBe(SHIPPED_FINGERPRINT);
  });
});
