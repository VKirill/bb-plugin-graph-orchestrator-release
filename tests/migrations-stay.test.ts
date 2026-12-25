import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ALL_MIGRATION_STATEMENTS } from "@/server";
import { EARLIER_MIGRATION_STATEMENTS, V2_MIGRATION_STATEMENTS } from "@/src/shared/earlier-tables";

const fingerprint = (statements: readonly string[]): string => createHash("sha256").update(statements.join("\u0000")).digest("hex");

/** BB stores a fingerprint of every statement and refuses to start a plugin whose earlier ones have changed. */
describe("statements that have shipped", () => {
  it("the first 112 statements stay as they are, in number, order and wording", () => {
    expect(fingerprint(ALL_MIGRATION_STATEMENTS.slice(0, 112))).toBe("7cea95f960ff77624fbcce57935263b04789e2a7f85a7de8e5f79d26eb867cf2");
  });

  it("all 121 statements of v1.24.1 stay as they are, and the new ones come after them", () => {
    expect(EARLIER_MIGRATION_STATEMENTS).toHaveLength(121);
    expect(fingerprint(EARLIER_MIGRATION_STATEMENTS)).toBe("ee4daab60bd6f1feca9b4bd13780bd28172e13c214500baf0cb519654505ac39");
    expect(ALL_MIGRATION_STATEMENTS).toEqual([...EARLIER_MIGRATION_STATEMENTS, ...V2_MIGRATION_STATEMENTS]);
  });
});
