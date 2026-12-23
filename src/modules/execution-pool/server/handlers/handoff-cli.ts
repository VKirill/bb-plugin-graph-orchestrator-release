import { cliCommand, defineCli, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import type { BigPlan } from "@/src/contracts/big-plan-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import type { NightReviewerService } from "@/src/modules/night-reviewer/server";
import type { ShadowDecisionsService } from "../services/shadow-decisions-service";
import { describeRunTimes } from "../../models/run-times";
import type { RunWorkspaceService } from "../services/run-workspace-service";
import type { AutonomyLedgerSqliteRepo } from "../repositories/autonomy-ledger-sqlite-repo";
import type { HandoffDriverService } from "../services/handoff-driver-service";

export interface HandoffCliDeps {
  handoffDriverService: HandoffDriverService;
  listOpenPlans: (projectId: string) => readonly BigPlan[];
  autonomyLedgerRepo: Pick<AutonomyLedgerSqliteRepo, "listAcceptedFindings" | "forgetAcceptedFinding">;
  coreBridgeService: CoreBridgeService;
  getStatusSnapshot: (signal: AbortSignal) => Promise<{
    pluginVersion: string;
    runtimeMode: string;
    connectedHosts: number;
  }>;
  getConfiguredModelCount: () => Promise<number>;
  playbookDreamer?: {
    listPlaybooks(): readonly { slug: string; title: string; domain: string; routeKind: string; baseWorkType: string; status: string }[];
    runNocturnalDream(input?: { trigger?: "nightly_cron" | "manual"; lookbackHours?: number }): Promise<{
      run: { dreamRunId: string; scannedThreadCount: number; pushbackCount: number; goldenCount: number; proposalsCreated: number; summary: string };
      newProposals: readonly { proposalId: string; kind: string; title: string; summary: string }[];
    }>;
    getMorningDigest(input?: { limit?: number }): {
      latestRun: { dreamRunId: string; summary: string; completedAt: number } | null;
      pendingCount: number;
      proposals: readonly { proposalId: string; kind: string; status: string; title: string; summary: string }[];
      tasteCounts: { approved: number; rejected: number };
    };
  };
  nightReviewer?: NightReviewerService;
  shadowDecisions?: Pick<ShadowDecisionsService, "report">;
  runWorkspaces?: Pick<RunWorkspaceService, "releaseFinished">;
}

/** The most one call of the list returns. */
const MOST_LISTED = 200;

function formatStageLine(stage: {
  stageKey: string;
  role: string;
  providerId: string | null;
  model: string | null;
  status: string;
  verdict: string | null;
  blockers: readonly string[];
}): string {
  const modelText = [stage.providerId, stage.model].filter((part): part is string => part !== null && part !== "").join("/") || "default";
  const verdictText = stage.verdict === null ? "" : " verdict=" + stage.verdict;
  const blockerText = stage.blockers.length > 0 ? " blockers=" + String(stage.blockers.length) : "";
  return "  - " + stage.stageKey + " [" + stage.role + " · " + modelText + "] " + stage.status + verdictText + blockerText;
}

export function registerHandoffCli(bb: BbPluginApi, deps: HandoffCliDeps): void {
  if (typeof bb.cli?.register !== "function") {
    return;
  }

  bb.cli.register(
    defineCli({
      name: "graph-orchestrator",
      summary: "Inspect and control Graph Orchestrator autonomous handoff pipelines",
      description: "Query live Graph Orchestrator runtime status, list pipelines, inspect stage threads, or pause/resume an active handoff.",
      commands: {
        status: cliCommand({
          summary: "Show plugin version, BB runtime mode, hosts, active pipelines, and configured models",
          options: {
            json: { type: "boolean", description: "Output JSON" },
          },
          async run({ options }, ctx) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.status");
            try {
              const signal = ctx.signal ?? new AbortController().signal;
              const [snapshot, configuredModels] = await Promise.all([
                deps.getStatusSnapshot(signal),
                deps.getConfiguredModelCount(),
              ]);
              const active = (["running", "awaiting_human", "paused"] as const).flatMap((status) =>
                deps.handoffDriverService.listPipelines({ status, limit: 200 }));
              const payload = {
                pluginVersion: snapshot.pluginVersion,
                runtimeMode: snapshot.runtimeMode,
                connectedHosts: snapshot.connectedHosts,
                configuredGlobalModels: configuredModels,
                activePipelines: active.length,
              };
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify(payload, null, 2) + "\n" };
              }
              const lines = [
                "graph-orchestrator@" + snapshot.pluginVersion + " (" + snapshot.runtimeMode + ")",
                "hosts: " + String(snapshot.connectedHosts) +
                  " | global models: " + String(configuredModels) +
                  " | active pipelines: " + String(active.length),
              ];
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        list: cliCommand({
          summary: "List recent autonomous handoff pipelines",
          options: {
            project: { type: "string", description: "Filter by BB project ID" },
            status: {
              type: "enum",
              values: ["running", "awaiting_human", "paused", "completed", "failed", "closed"] as const,
              description: "Filter by pipeline status",
            },
            limit: { type: "integer", min: 1, max: MOST_LISTED, default: 20, description: "Maximum number of pipelines to show (1-200)" },
            json: { type: "boolean", description: "Output JSON" },
          },
          run({ options }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.list");
            try {
              const limit = options.limit ?? 20;
              // One more than asked for tells whether there are more. The most one call returns is asked for as it is.
              const found = deps.handoffDriverService.listPipelines({
                ...(options.project === undefined ? {} : { projectId: options.project }),
                ...(options.status === undefined ? {} : { status: options.status }),
                limit: Math.min(MOST_LISTED, limit + 1),
              });
              const pipelines = found.slice(0, limit);
              const isCut = found.length > limit || found.length === MOST_LISTED;
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify({ pipelines, isCut }, null, 2) + "\n" };
              }
              if (pipelines.length === 0) {
                return { exitCode: 0, stdout: "No handoff pipelines found.\n" };
              }
              const lines = pipelines.map((pipeline) =>
                pipeline.runId + " | " + pipeline.status + " | " + pipeline.stage +
                " | " + pipeline.routeKind + "/" + (pipeline.workType ?? "backend") +
                " | " + pipeline.title,
              );
              if (isCut) lines.push("Only the newest " + String(limit) + " are shown. --limit shows up to " + String(MOST_LISTED) + ", --project and --status ask for fewer.");
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        claims: cliCommand({
          summary: "List what claims a step of a project's plan: runs not finished, not released yet or made for a milestone, and open big plans with the parts still ahead",
          options: {
            project: { type: "string", description: "BB project ID", required: true },
          },
          run({ options }) {
            // While a plan waits for work around the code or for a person, none of its runs may exist that would lead to it.
            const ahead = deps.listOpenPlans(options.project).flatMap(({ planId, status, title, workspaceRoot, parts }) => [
              ["plan " + planId, status, title, workspaceRoot].join(" | "),
              ...parts.filter((part) => part.status !== "done" && part.status !== "dropped")
                .map((part) => "  " + [part.partId, part.status, part.title].join(" | ")),
            ]);
            const runs = deps.handoffDriverService.listClaims(options.project).map((run) => [
              run.runId,
              run.status + (run.status === "completed" && run.pullRequest?.releasedAt === null ? ", waits for the release by the owner" : ""),
              run.title,
              ...(run.milestone ? ["milestone " + JSON.stringify(run.milestone)] : []),
              run.runWorkspace?.sourcePath ?? run.workspaceRoot ?? "folder unknown",
            ].join(" | "));
            return { exitCode: 0, stdout: ([...ahead, ...runs].join("\n") || "Nothing claims a step of the plan.") + "\n" };
          },
        }),

        inspect: cliCommand({
          summary: "Inspect a single handoff pipeline and its stage threads",
          options: {
            json: { type: "boolean", description: "Output JSON" },
          },
          positionals: [{ name: "runId", description: "Handoff run ID", required: true }] as const,
          run({ options, positionals }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.inspect");
            try {
              const runId = positionals.runId;
              const detail = deps.handoffDriverService.getStatus({ runId });
              if (detail.pipeline === null) {
                throw new PluginCliError("Pipeline not found: " + runId, {
                  code: "pipeline_not_found",
                  hint: "Run `bb graph-orchestrator list` to see available run IDs.",
                });
              }
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify(detail, null, 2) + "\n" };
              }
              const pipeline = detail.pipeline;
              const times = describeRunTimes(pipeline, detail.stageThreads, Date.now());
              const lines = [
                pipeline.title + " (" + pipeline.runId + ")",
                "status=" + pipeline.status + " stage=" + pipeline.stage +
                  " route=" + pipeline.routeKind + "/" + (pipeline.workType ?? "backend") +
                  " fixRound=" + String(pipeline.fixRound) + "/" + String(pipeline.maxFixRounds),
                ...(detail.previewDirective === undefined ? [] : ["directive: " + detail.previewDirective]),
                ...detail.stageThreads.map((stage, index) => formatStageLine(stage) + " " + times.stageTimes[index]),
                times.totalLine,
              ];
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        noted: cliCommand({
          summary: "List what reviewers noted in earlier finished runs without holding them",
          options: {
            project: { type: "string", description: "Filter by BB project ID" },
            limit: { type: "integer", min: 1, max: 200, default: 20, description: "Number of latest finished runs to read (1-200)" },
            json: { type: "boolean", description: "Output JSON" },
          },
          run({ options }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.noted");
            try {
              const notes = deps.handoffDriverService.listRunNotes({
                ...(options.project === undefined ? {} : { projectId: options.project }),
                limit: options.limit ?? 20,
              });
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify({ notes }, null, 2) + "\n" };
              }
              if (notes.length === 0) {
                return { exitCode: 0, stdout: "No notes from earlier reviews.\n" };
              }
              const lines = notes.map((note) =>
                note.runId + " | " + (note.files.join(", ") || "no files named") + " | " + note.text.replace(/\s+/g, " "),
              );
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        accepted: cliCommand({
          summary: "List the open findings the owner took as they are, or let one hold runs again",
          options: {
            project: { type: "string", description: "BB project ID", required: true },
            forget: { type: "string", description: "Number of a finding that should hold runs again, for example A17" },
            json: { type: "boolean", description: "Output JSON" },
          },
          run({ options }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.accepted");
            try {
              if (options.forget !== undefined) {
                if (!deps.autonomyLedgerRepo.forgetAcceptedFinding(options.project, options.forget)) {
                  throw new PluginCliError("No accepted finding " + options.forget + " in this project.", { code: "finding_not_found" });
                }
                return { exitCode: 0, stdout: options.forget + " holds runs again.\n" };
              }
              const accepted = deps.autonomyLedgerRepo.listAcceptedFindings({ projectId: options.project, hostId: null, folder: null });
              if (options.json) return { exitCode: 0, stdout: JSON.stringify({ accepted }, null, 2) + "\n" };
              return {
                exitCode: 0,
                stdout: accepted.length === 0 ? "No accepted findings in this project.\n"
                  : accepted.map(({ number, text }) => number + " | " + text.replace(/\s+/g, " ")).join("\n") + "\n",
              };
            } finally {
              endOp();
            }
          },
        }),

        pause: cliCommand({
          summary: "Pause a running handoff pipeline",
          positionals: [{ name: "runId", description: "Handoff run ID", required: true }] as const,
          async run({ positionals }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.pause");
            try {
              const runId = positionals.runId;
              const result = await deps.handoffDriverService.pauseOrResume({
                runId,
                action: "pause",
              });
              if (!result.ok) {
                throw new PluginCliError("Could not pause pipeline: " + result.reasonCode, {
                  code: result.reasonCode,
                });
              }
              return { exitCode: 0, stdout: "Paused " + runId + " (" + result.reasonCode + ")\n" };
            } finally {
              endOp();
            }
          },
        }),

        resume: cliCommand({
          summary: "Resume a paused handoff pipeline",
          positionals: [{ name: "runId", description: "Handoff run ID", required: true }] as const,
          async run({ positionals }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.resume");
            try {
              const runId = positionals.runId;
              const result = await deps.handoffDriverService.pauseOrResume({
                runId,
                action: "resume",
              });
              if (!result.ok) {
                throw new PluginCliError("Could not resume pipeline: " + result.reasonCode, {
                  code: result.reasonCode,
                });
              }
              return { exitCode: 0, stdout: "Resumed " + runId + " (" + result.reasonCode + ")\n" };
            } finally {
              endOp();
            }
          },
        }),

        continue: cliCommand({
          summary: "Continue an awaiting-human handoff pipeline with one autonomous closing round",
          positionals: [{ name: "runId", description: "Handoff run ID", required: true }] as const,
          options: {
            answer: { type: "string", description: "What the owner answers to the question of the run, in their own words" },
          },
          async run({ positionals, options }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.continue");
            try {
              const runId = positionals.runId;
              const result = await deps.handoffDriverService.pauseOrResume({ runId, action: "continue", ...(options.answer === undefined ? {} : { answer: options.answer }) });
              if (!result.ok) {
                throw new PluginCliError("Could not continue pipeline: " + result.reasonCode, {
                  code: result.reasonCode,
                });
              }
              return { exitCode: 0, stdout: "Continued " + runId + " with a closing round (" + result.reasonCode + ")\n" };
            } finally {
              endOp();
            }
          },
        }),

        close: cliCommand({
          summary: "Close runs nobody needs any more: nothing is delivered, their files stay",
          positionals: [{ name: "runId", description: "Handoff run IDs", required: true, variadic: true }] as const,
          async run({ positionals }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.close");
            try {
              const lines: string[] = [];
              for (const runId of positionals.runId) {
                const { ok, reasonCode } = await deps.handoffDriverService.pauseOrResume({ runId, action: "close" });
                lines.push((ok ? "Closed " : "Not closed: ") + runId + " (" + reasonCode + ")");
              }
              return { exitCode: lines.some((line) => line.startsWith("Not")) ? 1 : 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        playbooks: cliCommand({
          summary: "List active workflow playbooks",
          options: {
            json: { type: "boolean", description: "Output JSON" },
          },
          run({ options }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.playbooks");
            try {
              const items = deps.playbookDreamer?.listPlaybooks() ?? [];
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify({ playbooks: items }, null, 2) + "\n" };
              }
              if (items.length === 0) {
                return { exitCode: 0, stdout: "No playbooks configured.\n" };
              }
              const lines = items.map((pb) =>
                pb.slug + " | " + pb.domain + " | " + pb.routeKind + "/" + pb.baseWorkType + " | " + pb.status + " | " + pb.title,
              );
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        dream: cliCommand({
          summary: "Run Nocturnal Dreamer scan over recent BB threads now",
          options: {
            hours: { type: "integer", min: 1, max: 168, default: 48, description: "Lookback window in hours (1-168)" },
            json: { type: "boolean", description: "Output JSON" },
          },
          async run({ options }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.dream");
            try {
              if (deps.playbookDreamer === undefined) {
                throw new PluginCliError("Nocturnal Dreamer is unavailable.", { code: "dreamer_unavailable" });
              }
              const result = await deps.playbookDreamer.runNocturnalDream({
                trigger: "manual",
                lookbackHours: options.hours ?? 48,
              });
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify(result, null, 2) + "\n" };
              }
              const lines = [
                result.run.summary,
                "new proposals: " + String(result.newProposals.length),
                ...result.newProposals.map((prop) => "  - [" + prop.kind + "] " + prop.title + " (" + prop.proposalId + ")"),
              ];
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        digest: cliCommand({
          summary: "Show Nocturnal Dreamer morning digest and taste counts",
          options: {
            json: { type: "boolean", description: "Output JSON" },
          },
          run({ options }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.digest");
            try {
              if (deps.playbookDreamer === undefined) {
                throw new PluginCliError("Nocturnal Dreamer is unavailable.", { code: "dreamer_unavailable" });
              }
              const digest = deps.playbookDreamer.getMorningDigest({ limit: 20 });
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify(digest, null, 2) + "\n" };
              }
              const lines = [
                "pending proposals: " + String(digest.pendingCount) +
                  " | taste window: +" + String(digest.tasteCounts.approved) + "/-" + String(digest.tasteCounts.rejected),
                ...(digest.latestRun === null ? ["no dream runs yet"] : ["latest run: " + digest.latestRun.summary]),
                ...digest.proposals.map((prop) => "  - [" + prop.status + " · " + prop.kind + "] " + prop.title + " (" + prop.proposalId + ")"),
              ];
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        lessons: cliCommand({
          summary: "List night-review lessons with the latest night first",
          options: {
            target: {
              type: "enum",
              values: ["agent", "orchestrator"] as const,
              description: "Filter by lesson target",
            },
            limit: { type: "integer", min: 1, max: 500, default: 100, description: "Maximum number of lessons" },
            "include-hidden": { type: "boolean", description: "Include lessons rejected by the owner" },
            json: { type: "boolean", description: "Output JSON" },
          },
          run({ options }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.lessons");
            try {
              if (deps.nightReviewer === undefined) {
                throw new PluginCliError("Night reviewer is unavailable.", { code: "night_reviewer_unavailable" });
              }
              const output = deps.nightReviewer.listLessons({
                ...(options.target === undefined ? {} : { target: options.target }),
                includeHidden: options["include-hidden"] === true,
                limit: options.limit ?? 100,
              });
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify(output, null, 2) + "\n" };
              }
              const lines: string[] = [];
              if (output.latestNight !== null) {
                lines.push(
                  "last night: " + output.latestNight.status +
                    " | runs read: " + String(output.latestNight.runsRead) +
                    " | new lessons: " + String(output.latestNight.newLessons) +
                    " | repeats: " + String(output.latestNight.repeats) +
                    " | skipped: " + String(output.latestNight.skipped) +
                    (output.latestNight.skipReason === null ? "" : " | reason: " + output.latestNight.skipReason),
                );
              } else {
                lines.push("last night: none");
              }
              if (output.lessons.length === 0) {
                lines.push("No night-review lessons stored.");
              }
              for (const lesson of output.lessons) {
                const firstRun = lesson.runIds[0] ?? "unknown-run";
                lines.push(
                  "- [" + lesson.target + "/" + lesson.scope + " · seen " + String(lesson.runCount) + "x] " +
                    lesson.ownerRu.replace(/\s+/g, " ") +
                    " (" + lesson.lessonId + ", run " + firstRun + ")" +
                    (lesson.relatedTo === null ? "" : " relatedTo " + lesson.relatedTo) +
                    (lesson.hidden ? " [hidden]" : ""),
                );
                lines.push("  rule: " + lesson.rule.replace(/\s+/g, " "));
              }
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
            } finally {
              endOp();
            }
          },
        }),

        shadow: cliCommand({
          summary: "Compare the stored answers of the fast model with what the rules decided",
          options: {
            limit: { type: "integer", min: 1, max: 5000, default: 1000, description: "How many of the latest answers to read" },
            json: { type: "boolean", description: "Output JSON" },
          },
          run({ options }) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.shadow");
            try {
              const { summary, different } = deps.shadowDecisions?.report(options.limit ?? 1000) ?? { summary: [], different: [] };
              if (options.json) return { exitCode: 0, stdout: JSON.stringify({ summary, different }, null, 2) + "\n" };
              if (summary.length === 0) return { exitCode: 0, stdout: "No answers stored. The setting is off, or no run has started since.\n" };
              return {
                exitCode: 0,
                stdout: [
                  ...summary.map((line) =>
                    `${line.kind}: asked ${String(line.asked)}, answered ${String(line.answered)}, same ${String(line.same)}, slowest ${String(line.slowestMs)} ms` +
                      (line.kind === "finding_effect" ? `, would let go ${String(line.released)}, would hold ${String(line.held)}` : "")),
                  ...different.slice(0, 40).map((entry) =>
                    `- ${entry.runId} ${entry.kind} ${entry.subject}: ${entry.today} -> ${String(entry.proposed)} (${String(entry.answer)}, ${(entry.confidence ?? 0).toFixed(2)})`),
                ].join("\n") + "\n",
              };
            } finally {
              endOp();
            }
          },
        }),

        "night-review": cliCommand({
          summary: "Start the night reviewer now, optionally for one run, backfill, or dry-run",
          options: {
            run: { type: "string", description: "Review only this handoff run ID" },
            backfill: { type: "boolean", description: "Read all past runs and ignore the new-lesson limit" },
            "dry-run": { type: "boolean", description: "Print the result without storing lessons or evidence hashes" },
            json: { type: "boolean", description: "Output JSON" },
          },
          async run({ options }, ctx) {
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.night-review");
            try {
              if (deps.nightReviewer === undefined) {
                throw new PluginCliError("Night reviewer is unavailable.", { code: "night_reviewer_unavailable" });
              }
              const result = await deps.nightReviewer.runNight({
                ...(options.run === undefined ? {} : { runId: options.run }),
                backfill: options.backfill === true,
                dryRun: options["dry-run"] === true,
              }, { signal: ctx.signal });
              if (result.reasonCode === "already_running") {
                throw new PluginCliError("Night review is already running; wait for it to finish before starting another one.", {
                  code: "already_running",
                });
              }
              if (!result.ok) {
                throw new PluginCliError("Night review did not complete: " + result.reasonCode, {
                  code: result.reasonCode,
                });
              }
              if (options.json) {
                return { exitCode: 0, stdout: JSON.stringify(result, null, 2) + "\n" };
              }
              const lines = ["night review: " + result.reasonCode];
              if (result.night !== null) {
                lines.push(
                  "runs read: " + String(result.night.runsRead) +
                    " | new lessons: " + String(result.night.newLessons) +
                    " | repeats: " + String(result.night.repeats) +
                    " | skipped: " + String(result.night.skipped),
                );
                if (result.night.skipReason !== null) {
                  lines.push("skip reason: " + result.night.skipReason);
                }
                for (const skipped of result.night.skippedRuns.slice(0, 10)) {
                  lines.push("  ! " + skipped.runId + ": " + skipped.reason);
                }
                if (result.night.skippedRuns.length > 10) {
                  lines.push("  ! … " + String(result.night.skippedRuns.length - 10) + " more skipped runs");
                }
                if (result.night.dryRun) {
                  const proposed = result.proposedLessons ?? [];
                  lines.push("proposed lessons: " + String(proposed.length));
                  for (const lesson of proposed.slice(0, 20)) {
                    const marker = lesson.decision === "repeat" ? "=" : "+";
                    lines.push("  " + marker + " " + lesson.title.replace(/\s+/g, " "));
                    lines.push("    rule: " + lesson.rule.replace(/\s+/g, " "));
                    lines.push("    owner: " + lesson.ownerRu.replace(/\s+/g, " "));
                    if (lesson.repeatOf !== null) {
                      lines.push("    repeat of: " + lesson.repeatOf);
                    } else if (lesson.relatedTo !== null) {
                      lines.push("    related to: " + lesson.relatedTo);
                    }
                  }
                  if (proposed.length > 20) {
                    lines.push("  … " + String(proposed.length - 20) + " more proposed lessons");
                  }
                  lines.push("dry-run: nothing was stored");
                }
              } else {
                lines.push("no candidate runs were reviewed");
              }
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
            const endOp = deps.coreBridgeService.beginOperation("cli.graph-orchestrator.cleanup-worktrees");
            try {
              if (deps.runWorkspaces === undefined) {
                throw new PluginCliError("The working copy service is unavailable.", { code: "run_workspaces_unavailable" });
              }
              const result = await deps.runWorkspaces.releaseFinished({
                ...(options.project === undefined ? {} : { projectId: options.project }),
                dryRun: options["dry-run"] === true,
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
