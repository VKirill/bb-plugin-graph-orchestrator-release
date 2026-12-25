import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LESSONS_FILE } from "@/src/contracts/v2-schemas";
import { appendProjectLessonOnHost } from "@/src/modules/execution-pool/server/host";
import { redactForProject } from "@/src/shared/redaction";
import { redactSensitiveValue } from "@/src/shared/logger";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("one sanitizer for all that is stored or sent to a model", () => {
  it("redacts API keys, bearer tokens, and private keys in text and structured log objects", () => {
    const token = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
    const redactedText = redactForProject("Export token " + token + " before running.");
    expect(redactedText).not.toContain(token);
    expect(redactedText.toLowerCase()).toContain("[redacted]");

    const logged = redactSensitiveValue({ apiKey: "secret-123", threadKey: "go2:run:plan", nested: { token: "abc" } }) as Record<string, unknown>;
    expect(logged["apiKey"]).toBe("[REDACTED]");
    expect(logged["threadKey"]).toBe("go2:run:plan");
    expect((logged["nested"] as Record<string, unknown>)["token"]).toBe("[REDACTED]");
  });

  it("redacts secrets before mirroring a v2 lesson to .orchestrator/lessons.md", async () => {
    const dir = mkdtempSync(join(tmpdir(), "go-sec-"));
    dirs.push(dir);
    const leaked = "sk-" + "proj-1234567890abcdefghijklmnop";
    const res = await appendProjectLessonOnHost({
      sourcePath: dir,
      runId: "run-sec-1",
      lesson: "Never commit " + leaked + " into config files.",
    });
    expect(res.ok).toBe(true);
    const content = readFileSync(join(dir, LESSONS_FILE), "utf8");
    expect(content).not.toContain(leaked);
    expect(content.toLowerCase()).toContain("[redacted]");
  });
});
