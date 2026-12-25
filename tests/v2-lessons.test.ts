import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { LESSONS_FILE, v2RunRecordSchema } from "@/src/contracts/v2-schemas";
import { appendProjectLessonOnHost, readProjectLessonsOnHost } from "@/src/modules/execution-pool/server/host";
import { createV2LessonsService, createV2LessonsSqliteRepo } from "@/src/modules/execution-pool/server";
import { ALL_MIGRATION_STATEMENTS } from "@/src/shared/earlier-tables";
import { driverWithAgents, RECEIPT } from "./fixtures/driver";

function makeInMemoryBb(): { db: Database.Database; bb: BbPluginApi } {
  const db = new Database(":memory:");
  for (const sql of ALL_MIGRATION_STATEMENTS) db.exec(sql);
  const bb = {
    storage: {
      database: () => db,
      migrate: (target: Database.Database, statements: readonly string[]) => {
        for (const s of statements) target.exec(s);
      },
    },
  } as unknown as BbPluginApi;
  return { db, bb };
}

describe("v2 lessons persistence, host mirror, deduplication, and redaction", () => {
  const defect = "src/sum.ts:3 TS2322: sum returns a string instead of a number.";
  it.each([
    { outcome: "new", expected: defect },
    { outcome: "refused", expected: null },
    { outcome: "duplicate", expected: "Keep sum numeric." },
  ])("reports only the stored Stage-0 repair lesson after one delivery: $outcome", async ({ outcome, expected }) => {
    const deliverAndCleanup = vi.fn(async () => RECEIPT);
    let checks = 0;
    const env = driverWithAgents({
      delivery: { deliverAndCleanup },
      checks: {
        execute: async () => ++checks === 1
          ? { ok: false, summary: "Typecheck failed.", blockers: ["[environment] Disk full.", defect] }
          : { ok: true, summary: "Checks passed." },
      },
    });
    try {
      await env.start();
      await env.handIn("plan:", {
        status: "pass", summary: "One slice.",
        slices: [{ id: "core", title: "Core", task: "Fix sum", ownsPaths: ["src/sum.ts"], dependsOn: [], doneWhen: ["ok"] }],
      });
      await env.handIn("code:s-core", { status: "pass", summary: "Implemented sum." });
      await env.handIn("build_fix:", { status: "pass", summary: "Fixed the return type." });
      const { runId, projectId, sectionKey } = env.run();
      expect(env.lessons.listForCoders(projectId, sectionKey)).toEqual([]);
      const record = vi.spyOn(env.lessons, "record");
      if (outcome === "refused") record.mockResolvedValue(null);
      if (outcome === "duplicate" && expected !== null) {
        createV2LessonsSqliteRepo(env.bb, { db: env.db }).addLesson({ runId, projectId, sectionKey, lesson: expected });
      }

      await env.handIn("review:r0", { status: "pass", summary: "Approved." });
      await env.driver.reconcileRunningRuns();
      await env.driver.settled();
      expect(deliverAndCleanup).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledTimes(1);
      expect(env.run().status).toBe("completed");
      expect(env.lessons.listForCoders(projectId, sectionKey)).toEqual(expected === null ? [] : [expected]);
      expect(env.run().data.repairedDefects).toEqual([defect]);
      expect(env.run().data.lesson).toBe(expected);
      expect(env.notices).toHaveLength(1);
      const body = env.notices[0]?.body;
      expect(body).toContain(RECEIPT.summary);
      if (expected !== defect) expect(body).not.toContain(defect);
      if (expected === null) {
        expect(body).not.toContain("Урок прогона:");
        expect(body).not.toContain("hindsight_retain");
      } else {
        expect(body).toContain(expected);
        expect(body).toContain("hindsight_retain");
      }
    } finally {
      env.close();
    }
  });

  it("deduplicates by runId in SQLite and .orchestrator/lessons.md and redacts secrets", async () => {
    const { db, bb } = makeInMemoryBb();
    const projectDir = mkdtempSync(join(tmpdir(), "go-lessons-"));
    try {
      const repo = createV2LessonsSqliteRepo(bb, { db, nowFn: () => 1_700_000_000_000 });
      const service = createV2LessonsService({
        lessons: repo,
        mirror: {
          appendProjectLesson: async (input) => appendProjectLessonOnHost(input),
        },
      });

      const run = v2RunRecordSchema.parse({
        runId: "run-lesson-1",
        projectId: "proj-1",
        sectionKey: "sec-a",
        hostId: "host-1",
        workspaceRoot: projectDir,
        runWorkspace: { mode: "own", sourcePath: projectDir, baseCommit: "a".repeat(40), startBranch: "main" },
        title: "Fix auth",
        goal: "Fix token check",
        status: "completed",
        stage: "deliver_run",
        delivery: {
          ok: true,
          skipped: false,
          branchName: "feat/auth",
          baseBranch: "main",
          commitSha: "b".repeat(40),
          pushed: true,
          prUrl: null,
          prCommented: false,
          mergedToBase: false,
          branchDeleted: false,
          worktreeCleaned: true,
          summary: "Delivered",
        },
        createdAt: 1000,
        updatedAt: 2000,
        completedAt: 2000,
      });

      const secretLesson = "Never hardcode sk-1234567890abcdef1234567890abcdef in config loaders.";
      const first = await service.record({ run, lesson: secretLesson });
      expect(first).not.toBeNull();
      expect(first).not.toContain("sk-1234567890abcdef1234567890abcdef");

      // Second call for the same runId deduplicates cleanly
      await service.record({ run, lesson: secretLesson });
      expect(service.list({ projectId: "proj-1", limit: 10 })).toHaveLength(1);

      const fileContent = readFileSync(join(projectDir, LESSONS_FILE), "utf8");
      expect(fileContent.match(/<!-- run:run-lesson-1 -->/g)).toHaveLength(1);
      expect(fileContent).not.toContain("sk-1234567890abcdef1234567890abcdef");

      const hostRead = await readProjectLessonsOnHost({ sourcePath: projectDir, limit: 5 });
      expect(hostRead.ok).toBe(true);
      expect(hostRead.lessons).toHaveLength(1);
      expect(hostRead.lessons[0]?.runId).toBe("run-lesson-1");
    } finally {
      db.close();
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("never throws when host mirror fails, keeping SQLite lesson and never rolling back delivery", async () => {
    const { db, bb } = makeInMemoryBb();
    try {
      const repo = createV2LessonsSqliteRepo(bb, { db, nowFn: () => 1_700_000_000_000 });
      const service = createV2LessonsService({
        lessons: repo,
        mirror: {
          appendProjectLesson: async () => {
            throw new Error("host offline");
          },
        },
      });

      const run = v2RunRecordSchema.parse({
        runId: "run-mirror-fail",
        projectId: "proj-1",
        hostId: "host-1",
        workspaceRoot: "/work/offline",
        title: "Offline mirror",
        goal: "Check offline resilience",
        status: "completed",
        stage: "deliver_run",
        delivery: {
          ok: true,
          skipped: false,
          branchName: "feat/x",
          baseBranch: "main",
          commitSha: "b".repeat(40),
          pushed: true,
          prUrl: null,
          prCommented: false,
          mergedToBase: false,
          branchDeleted: false,
          worktreeCleaned: true,
          summary: "Delivered",
        },
        createdAt: 1000,
        updatedAt: 2000,
        completedAt: 2000,
      });

      const recorded = await service.record({ run, lesson: "Always validate SQLite migrations." });
      expect(recorded).toContain("Always validate SQLite migrations.");
      expect(service.list({ projectId: "proj-1", limit: 10 })).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
