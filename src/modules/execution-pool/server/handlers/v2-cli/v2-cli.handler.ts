import { cliCommand, defineCli, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { MOST_LESSONS_LISTED, type V2StageRecord } from "@/src/contracts/v2-schemas";
import { extractVkCaller, standingOfCaller } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { RunWorkspaceService } from "../../services/run-workspace-service";
import type { V2Driver } from "../../services/v2-driver/v2-driver.dto";
import type { V2LessonsService } from "../../services/v2-lessons/v2-lessons.dto";

export interface V2CliDeps {
  driver: V2Driver;
  lessons: V2LessonsService;
  coreBridgeService: CoreBridgeService;
  getStatusSnapshot: (signal: AbortSignal) => Promise<{
    pluginVersion: string;
    runtimeMode: string;
    connectedHosts: number;
    activeRunCount: number;
  }>;
  getConfiguredModelCount: () => Promise<number>;
  runWorkspaces?: Pick<RunWorkspaceService, "releaseFinished">;
  logger?: StructuredLogger;
}

const MOST_LISTED = 200;
const CONTINUE_LOG = "[FIX:verify-v2-cli-owner-confirmation-bypass] CLI continue";

function formatStageLine(stage: V2StageRecord): string {
  const modelText = [stage.providerId, stage.model].filter((part): part is string => part !== null && part !== "").join("/") || "default";
  const verdictText = stage.verdict === null ? "" : " verdict=" + stage.verdict;
  const wallText = stage.wallMs === null ? "" : " " + String(Math.round(stage.wallMs / 1000)) + "s";
  return "  - " + stage.stageKey + " [" + stage.role + " · " + modelText + "] " + stage.status + verdictText + wallText;
}

export function registerV2Cli(bb: BbPluginApi, deps: V2CliDeps): void {
  if (typeof bb.cli?.register !== "function") {
    return;
  }
  const logger = deps.logger ?? createLogger("V2Cli");
  const { driver, lessons, coreBridgeService } = deps;

  bb.cli.register(
    defineCli({
      name: "graph-orchestrator",
      summary: "Inspect and control Graph Orchestrator v2 coding runs",
      description: "Query live Graph Orchestrator status, list or inspect v2 runs, pause/resume/continue/close runs, list lessons, or clean up finished worktrees.",
      commands: {
        status: cliCommand({
          summary: "Show plugin version, BB runtime mode, hosts, active runs, and configured models",
          options: {
            json: { type: "boolean", description: "Output JSON" },
          },
          async run({ options }, ctx) {
            const startedAt = Date.now();
            const endOp = coreBridgeService.beginOperation("cli.graph-orchestrator.status");
            try {
              const signal = ctx.signal ?? new AbortController().signal;
              const [snapshot, configuredModels] = await Promise.all([
                deps.getStatusSnapshot(signal),
                deps.getConfiguredModelCount(),
              ]);
              const payload = {
                pluginVersion: snapshot.pluginVersion,
                runtimeMode: snapshot.runtimeMode,
                connectedHosts: snapshot.connectedHosts,
                configuredGlobalModels: configuredModels,
                activeRuns: snapshot.activeRunCount,
              };
              logger.debug("status", "CLI status answered", { durationMs: Date.now() - startedAt, activeRuns: snapshot.activeRunCount });
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify(payload, null, 2) + "\n" };
              }
              const lines = [
                "graph-orchestrator@" + snapshot.pluginVersion + " (" + snapshot.runtimeMode + ")",
                "hosts: " + String(snapshot.connectedHosts) +
                  " | global models: " + String(configuredModels) +
                  " | active runs: " + String(snapshot.activeRunCount),
              ];
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        list: cliCommand({
          summary: "List recent v2 coding runs",
          options: {
            project: { type: "string", description: "Filter by BB project ID" },
            status: {
              type: "enum",
              values: ["running", "awaiting_human", "paused", "completed", "failed", "closed"] as const,
              description: "Filter by run status",
            },
            limit: { type: "integer", min: 1, max: MOST_LISTED, default: 20, description: "Maximum number of runs to show (1-200)" },
            json: { type: "boolean", description: "Output JSON" },
          },
          run({ options }) {
            const startedAt = Date.now();
            const endOp = coreBridgeService.beginOperation("cli.graph-orchestrator.list");
            try {
              const limit = options.limit ?? 20;
              const found = driver.listRuns({
                ...(options.project === undefined ? {} : { projectId: options.project }),
                ...(options.status === undefined ? {} : { status: options.status }),
                limit: Math.min(MOST_LISTED, limit + 1),
              });
              const runs = found.slice(0, limit);
              const isCut = found.length > limit || found.length === MOST_LISTED;
              logger.debug("list", "CLI list answered", { count: runs.length, durationMs: Date.now() - startedAt });
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify({ runs, isCut }, null, 2) + "\n" };
              }
              if (runs.length === 0) {
                return { exitCode: 0, stdout: "No v2 runs found.\n" };
              }
              const lines = runs.map((run) =>
                run.runId + " | " + run.status + " | " + run.stage +
                " | slices=" + String(run.slices.length) +
                " | reviewRound=" + String(run.reviewRound) +
                " | " + run.title,
              );
              if (isCut) {
                lines.push("Only the newest " + String(limit) + " are shown. --limit shows up to " + String(MOST_LISTED) + ", --project and --status narrow the list.");
              }
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        inspect: cliCommand({
          summary: "Inspect a single v2 run and its stages",
          options: {
            json: { type: "boolean", description: "Output JSON" },
          },
          positionals: [{ name: "runId", description: "v2 run ID", required: true }] as const,
          run({ options, positionals }) {
            const startedAt = Date.now();
            const endOp = coreBridgeService.beginOperation("cli.graph-orchestrator.inspect");
            try {
              const runId = positionals.runId;
              const detail = driver.getRun(runId);
              if (detail.kind === "legacy_v1") {
                throw new PluginCliError("Run not found in v2 tables (or archived v1 run): " + runId, {
                  code: "run_not_found",
                  hint: "Run `bb graph-orchestrator list` to see available v2 run IDs.",
                });
              }
              logger.debug("inspect", "CLI inspect answered", { runId, stageCount: detail.stages.length, durationMs: Date.now() - startedAt });
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify(detail, null, 2) + "\n" };
              }
              const { run, stages } = detail;
              const lines = [
                run.title + " (" + run.runId + ")",
                "status=" + run.status + " stage=" + run.stage +
                  " slices=" + String(run.currentSliceIndex) + "/" + String(run.slices.length) +
                  " buildFix=" + String(run.buildFixCount) +
                  " reviewRound=" + String(run.reviewRound) +
                  (run.stopReason === null ? "" : " stopReason=" + run.stopReason),
                "directive: ::graph-orch{run=" + JSON.stringify(run.runId) + "}",
                ...(run.error === null ? [] : ["error: " + run.error]),
                ...stages.map(formatStageLine),
              ];
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        pause: cliCommand({
          summary: "Pause a running v2 run",
          positionals: [{ name: "runId", description: "v2 run ID", required: true }] as const,
          async run({ positionals }) {
            const startedAt = Date.now();
            const endOp = coreBridgeService.beginOperation("cli.graph-orchestrator.pause");
            try {
              const runId = positionals.runId;
              const result = await driver.controlRun({ runId, action: "pause" }, "cli");
              if (!result.ok) {
                logger.warn("pause", "CLI pause refused", { runId, reasonCode: result.reasonCode, durationMs: Date.now() - startedAt });
                throw new PluginCliError(result.message ?? ("Could not pause run: " + result.reasonCode), { code: result.reasonCode });
              }
              logger.debug("pause", "CLI pause succeeded", { runId, durationMs: Date.now() - startedAt });
              return { exitCode: 0, stdout: "Paused " + runId + " (" + result.reasonCode + ")\n" };
            } finally {
              endOp();
            }
          },
        }),

        resume: cliCommand({
          summary: "Resume a paused v2 run",
          positionals: [{ name: "runId", description: "v2 run ID", required: true }] as const,
          async run({ positionals }) {
            const startedAt = Date.now();
            const endOp = coreBridgeService.beginOperation("cli.graph-orchestrator.resume");
            try {
              const runId = positionals.runId;
              const result = await driver.controlRun({ runId, action: "resume" }, "cli");
              if (!result.ok) {
                logger.warn("resume", "CLI resume refused", { runId, reasonCode: result.reasonCode, durationMs: Date.now() - startedAt });
                throw new PluginCliError(result.message ?? ("Could not resume run: " + result.reasonCode), { code: result.reasonCode });
              }
              logger.debug("resume", "CLI resume succeeded", { runId, durationMs: Date.now() - startedAt });
              return { exitCode: 0, stdout: "Resumed " + runId + " (" + result.reasonCode + ")\n" };
            } finally {
              endOp();
            }
          },
        }),

        continue: cliCommand({
          summary: "Continue after a new owner message or a verified owner CLI confirmation",
          positionals: [{ name: "runId", description: "v2 run ID", required: true }] as const,
          options: {
            answer: { type: "string", description: "Owner answer in their own words" },
            "owner-confirmed": { type: "boolean", description: "Authorize one more round only if BB verifies the caller as owner-cli" },
          },
          async run({ positionals, options }, ctx) {
            const startedAt = Date.now();
            const endOp = coreBridgeService.beginOperation("cli.graph-orchestrator.continue");
            try {
              const runId = positionals.runId;
              const standing = standingOfCaller(extractVkCaller(ctx));
              const confirmed = options["owner-confirmed"] === true;
              const source = confirmed && standing === "owner-cli" ? "cli_owner_confirmed" : "cli";
              const details = { runId, standing, confirmed, source };
              logger.debug("continue", CONTINUE_LOG + " requested", details);
              const result = await driver.controlRun(
                { runId, action: "continue", ...(options.answer === undefined ? {} : { answer: options.answer }) },
                source,
              );
              if (!result.ok) {
                logger.warn("continue", CONTINUE_LOG + " refused", { ...details, reasonCode: result.reasonCode, durationMs: Date.now() - startedAt });
                throw new PluginCliError(result.message ?? ("Could not continue run: " + result.reasonCode), { code: result.reasonCode });
              }
              logger.debug("continue", CONTINUE_LOG + " succeeded", { ...details, durationMs: Date.now() - startedAt });
              return { exitCode: 0, stdout: "Continued " + runId + " (" + result.reasonCode + ")\n" };
            } finally {
              endOp();
            }
          },
        }),

        close: cliCommand({
          summary: "Close v2 runs nobody needs any more: nothing is delivered, their files stay",
          positionals: [{ name: "runId", description: "v2 run IDs", required: true, variadic: true }] as const,
          async run({ positionals }) {
            const startedAt = Date.now();
            const endOp = coreBridgeService.beginOperation("cli.graph-orchestrator.close");
            try {
              const lines: string[] = [];
              for (const runId of positionals.runId) {
                const { ok, reasonCode } = await driver.controlRun({ runId, action: "close" }, "cli");
                lines.push((ok ? "Closed " : "Not closed: ") + runId + " (" + reasonCode + ")");
              }
              logger.debug("close", "CLI close finished", { count: positionals.runId.length, durationMs: Date.now() - startedAt });
              return { exitCode: lines.some((line) => line.startsWith("Not")) ? 1 : 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        lessons: cliCommand({
          summary: "List saved 1-line project lessons from delivered v2 runs",
          options: {
            project: { type: "string", description: "BB project ID", required: true },
            section: { type: "string", description: "Optional section key filter" },
            limit: { type: "integer", min: 1, max: MOST_LESSONS_LISTED, default: 20, description: "Maximum number of lessons (1-50)" },
            json: { type: "boolean", description: "Output JSON" },
          },
          run({ options }) {
            const startedAt = Date.now();
            const endOp = coreBridgeService.beginOperation("cli.graph-orchestrator.lessons");
            try {
              const items = lessons.list({
                projectId: options.project,
                ...(options.section === undefined ? {} : { sectionKey: options.section }),
                limit: options.limit ?? 20,
              });
              logger.debug("lessons", "CLI lessons answered", { projectId: options.project, count: items.length, durationMs: Date.now() - startedAt });
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify({ lessons: items }, null, 2) + "\n" };
              }
              if (items.length === 0) {
                return { exitCode: 0, stdout: "No v2 lessons stored for this project.\n" };
              }
              const lines = items.map((item) => "- [" + item.runId + "] " + item.lesson);
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        "cleanup-worktrees": cliCommand({
          summary: "Remove the working copies of finished runs (keeps active runs and copies with uncommitted work)",
          options: {
            project: { type: "string", description: "Filter by project ID" },
            "dry-run": { type: "boolean", description: "Report working copies without deleting them" },
            json: { type: "boolean", description: "Output JSON" },
          },
          async run({ options }) {
            const startedAt = Date.now();
            const endOp = coreBridgeService.beginOperation("cli.graph-orchestrator.cleanup-worktrees");
            try {
              if (deps.runWorkspaces === undefined) {
                throw new PluginCliError("The working copy service is unavailable.", { code: "run_workspaces_unavailable" });
              }
              const result = await deps.runWorkspaces.releaseFinished({
                ...(options.project === undefined ? {} : { projectId: options.project }),
                dryRun: options["dry-run"] === true,
              });
              logger.debug("cleanupWorktrees", "CLI cleanup-worktrees answered", {
                scanned: result.scanned,
                cleaned: result.cleaned,
                durationMs: Date.now() - startedAt,
              });
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify(result, null, 2) + "\n" };
              }
              const lines = [
                (options["dry-run"] ? "[dry-run] " : "") +
                  "scanned: " + String(result.scanned) +
                  " | cleaned: " + String(result.cleaned) +
                  " | kept active: " + String(result.keptActive),
                ...result.cleanedEnvironmentIds.map((id) => "  - cleaned " + id),
                ...result.errors.map((err) => "  ! kept: " + err),
              ];
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),
      },
    }),
  );
}
