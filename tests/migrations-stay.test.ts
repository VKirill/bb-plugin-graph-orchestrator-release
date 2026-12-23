import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { ALL_MIGRATION_STATEMENTS } from "@/server";

/** BB stores a fingerprint of every statement and refuses to start a plugin whose earlier ones have changed. */
it("the first 112 statements stay as they are, in number, order and wording", () => {
  const shipped = ALL_MIGRATION_STATEMENTS.slice(0, 112);
  expect(createHash("sha256").update(shipped.join("\u0000")).digest("hex")).toBe("7cea95f960ff77624fbcce57935263b04789e2a7f85a7de8e5f79d26eb867cf2");
});
