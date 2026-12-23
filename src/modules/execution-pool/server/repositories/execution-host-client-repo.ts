import type { CheckArchitectureHostInput, CheckArchitectureHostOutput } from "@/src/contracts/architecture-schemas";
import { checkArchitectureOnHost } from "./architecture-host-repo";
import type { BbPluginApi, ExperimentalHostClient } from "@get-bb/plugin-sdk";
import { hostContract } from "@/src/contracts/host";
import {
  scanAddedSecretsInputSchema,
  type ProbeWorkerProcessHostCallInput,
  type ProbeWorkerProcessHostOutput,
  type RunZeroLeakWorkerHostCallInput,
  type RunZeroLeakWorkerHostOutput,
  type ScanAddedSecretsCallInput,
  type ScanAddedSecretsResult,
  type SecretLeakFinding,
} from "@/src/contracts/execution-schemas";
import type {
  CreateRunWorkspaceHostInput,
  CreateRunWorkspaceHostOutput,
  InspectRunSourceHostInput,
  InspectRunSourceHostOutput,
  RemoveRunWorkspaceHostInput,
  RemoveRunWorkspaceHostOutput,
  RestoreReviewedFilesHostInput,
  RestoreReviewedFilesHostOutput,
  WriteReviewChangeHostInput,
  WriteReviewChangeHostOutput,
  AddRunPassportHostInput,
  AddRunPassportHostOutput,
  FindRevertedRunsHostInput,
  FindRevertedRunsHostOutput,
  LivePageAnswer,
  ReadLivePageHostInput,
  SplitCommitByCardsHostInput,
  SplitCommitByCardsHostOutput,
  TakeOutTaskFilesHostInput,
  TakeOutTaskFilesHostOutput,
  OpenReadingCopyHostInput,
  OpenReadingCopyHostOutput,
  WriteRunPlanHostInput,
  WriteRunPlanHostOutput,
} from "@/src/contracts/run-workspace-schemas";
import type { InspectCarefulPathsHostInput, InspectCarefulPathsHostOutput } from "@/src/contracts/careful-places-schemas";
import type { InspectProjectChecksHostInput, InspectProjectChecksHostOutput } from "@/src/contracts/project-checks-schemas";
import { SECRET_SCAN_DIFF_ARGS, unpushedSecretScanArgs } from "../../models/stage0-checks";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import {
  probeWorkerProcessOnHost,
  runZeroLeakWorkerOnHost,
} from "./execution-host-repo";
import {
  addRunPassportOnHost,
  splitCommitByCardsOnHost,
  takeOutTaskFilesOnHost,
  createRunWorkspaceOnHost,
  inspectRunSourceOnHost,
  removeRunWorkspaceOnHost,
  restoreReviewedFilesOnHost,
  writeReviewChangeOnHost,
  openReadingCopyOnHost,
  writeRunPlanOnHost,
  type RunWorkspaceHostOptions,
} from "./run-workspace-host-repo";
import { inspectCarefulPathsOnHost, inspectProjectChecksOnHost } from "./project-checks-host-repo";
import { findRevertedRunsOnHost } from "./run-reverts-host-repo";
import { readLivePageOnHost } from "./live-page-host-repo";

export interface ExecutionHostCallOptions {
  hostId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ExecutionHostCaller {
  runZeroLeakWorker(
    input: RunZeroLeakWorkerHostCallInput,
    options: ExecutionHostCallOptions,
  ): Promise<RunZeroLeakWorkerHostOutput>;
  scanAddedSecrets(
    input: ScanAddedSecretsCallInput,
    options: ExecutionHostCallOptions,
  ): Promise<ScanAddedSecretsResult>;
  probeWorkerProcess(
    input: ProbeWorkerProcessHostCallInput,
    options: ExecutionHostCallOptions,
  ): Promise<ProbeWorkerProcessHostOutput>;
  inspectRunSource(
    input: InspectRunSourceHostInput,
    options: ExecutionHostCallOptions,
  ): Promise<InspectRunSourceHostOutput>;
  createRunWorkspace(
    input: CreateRunWorkspaceHostInput,
    options: ExecutionHostCallOptions,
  ): Promise<CreateRunWorkspaceHostOutput>;
  removeRunWorkspace(
    input: RemoveRunWorkspaceHostInput,
    options: ExecutionHostCallOptions,
  ): Promise<RemoveRunWorkspaceHostOutput>;
  restoreReviewedFiles(
    input: RestoreReviewedFilesHostInput,
    options: ExecutionHostCallOptions,
  ): Promise<RestoreReviewedFilesHostOutput>;
  writeReviewChange(
    input: WriteReviewChangeHostInput,
    options: ExecutionHostCallOptions,
  ): Promise<WriteReviewChangeHostOutput>;
  checkArchitecture(input: CheckArchitectureHostInput, options: ExecutionHostCallOptions): Promise<CheckArchitectureHostOutput>;
  inspectProjectChecks(
    input: InspectProjectChecksHostInput,
    options: ExecutionHostCallOptions,
  ): Promise<InspectProjectChecksHostOutput>;
  inspectCarefulPaths(input: InspectCarefulPathsHostInput, options: ExecutionHostCallOptions): Promise<InspectCarefulPathsHostOutput>;
  openReadingCopy(
    input: OpenReadingCopyHostInput,
    options: ExecutionHostCallOptions,
  ): Promise<OpenReadingCopyHostOutput>;
  writeRunPlan(
    input: WriteRunPlanHostInput,
    options: ExecutionHostCallOptions,
  ): Promise<WriteRunPlanHostOutput>;
  addRunPassport(
    input: AddRunPassportHostInput,
    options: ExecutionHostCallOptions,
  ): Promise<AddRunPassportHostOutput>;
  findRevertedRuns(
    input: FindRevertedRunsHostInput,
    options: ExecutionHostCallOptions,
  ): Promise<FindRevertedRunsHostOutput>;
  readLivePage(
    input: ReadLivePageHostInput,
    options: ExecutionHostCallOptions,
  ): Promise<LivePageAnswer>;
  splitCommitByCards(
    input: SplitCommitByCardsHostInput,
    options: ExecutionHostCallOptions,
  ): Promise<SplitCommitByCardsHostOutput>;
  takeOutTaskFiles(
    input: TakeOutTaskFilesHostInput,
    options: ExecutionHostCallOptions,
  ): Promise<TakeOutTaskFilesHostOutput>;
}

export interface ExecutionHostClientRepoOptions {
  /** Where a local (same process) call creates working copies; hosts use their own default. */
  localWorktreesRoot?: string;
  logger?: StructuredLogger;
  defaultTimeoutMs?: number;
  allowLocalHostFallback?: boolean;
}

function parseAllowLocalHostEnv(rawValue: string | undefined): boolean | undefined {
  const value = rawValue?.trim().toLowerCase();
  if (value === "1" || value === "true") {
    return true;
  }
  if (value === "0" || value === "false") {
    return false;
  }
  return undefined;
}

function resolveAllowLocalHostFallback(explicit?: boolean): boolean {
  if (explicit !== undefined) {
    return explicit;
  }
  const primary = parseAllowLocalHostEnv(process.env["GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST"]);
  if (primary !== undefined) {
    return primary;
  }
  const fallback = parseAllowLocalHostEnv(process.env["GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST_FALLBACK"]);
  if (fallback !== undefined) {
    return fallback;
  }
  if (process.env["NODE_ENV"] === "production") {
    return false;
  }
  return process.env["NODE_ENV"] === "test" || Boolean(process.env["VITEST"]);
}

function appendCapped<T>(target: T[], values: readonly T[], limit: number): boolean {
  let truncated = false;
  for (const value of values) {
    if (target.length < limit) {
      target.push(value);
    } else {
      truncated = true;
    }
  }
  return truncated;
}

export function createExecutionHostClientRepo(
  bb: BbPluginApi,
  options?: ExecutionHostClientRepoOptions,
): ExecutionHostCaller {
  const logger = options?.logger ?? createLogger("ExecutionHostClientRepo");
  const client: ExperimentalHostClient<typeof hostContract> = bb.hosts.experimental_client({
    contract: hostContract,
  });
  const allowLocalHostFallback = resolveAllowLocalHostFallback(options?.allowLocalHostFallback);

  function resolveTimeoutMs(callOptions: ExecutionHostCallOptions): number | undefined {
    return callOptions.timeoutMs ?? options?.defaultTimeoutMs;
  }

  function ensureLocalHostAllowed(method: string): Error | null {
    if (allowLocalHostFallback) {
      logger.debug("call", "Local execution host fallback allowed", { method, hostId: "local" });
      return null;
    }
    logger.warn("call", "Local execution host fallback rejected because it is disabled", {
      method,
      hostId: "local",
    });
    return new Error(
      "Local host fallback is disabled; pass an enrolled BB hostId or set GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST=1",
    );
  }

  async function withCallLogging<T>(method: string, hostId: string, fn: () => Promise<T>): Promise<T> {
    const startedAt = Date.now();
    try {
      const result = await fn();
      logger.debug("call", "Execution host call succeeded", {
        method,
        hostId,
        durationMs: Date.now() - startedAt,
      });
      return result;
    } catch (error) {
      logger.error("call", "Execution host call failed", {
        method,
        hostId,
        durationMs: Date.now() - startedAt,
        code: error instanceof Error ? error.name : "unknown",
      });
      throw error;
    }
  }

  async function invokeRunZeroLeakWorker(
    input: RunZeroLeakWorkerHostCallInput,
    callOptions: ExecutionHostCallOptions,
  ): Promise<RunZeroLeakWorkerHostOutput> {
    if (callOptions.hostId === "local") {
      const denied = ensureLocalHostAllowed("runZeroLeakWorker");
      if (denied !== null) {
        return Promise.reject(denied);
      }
      callOptions.signal?.throwIfAborted();
      return runZeroLeakWorkerOnHost(input, { logger, signal: callOptions.signal });
    }
    const timeoutMs = resolveTimeoutMs(callOptions);
    return withCallLogging("runZeroLeakWorker", callOptions.hostId, () =>
      client.call("runZeroLeakWorker", input, {
        hostId: callOptions.hostId,
        signal: callOptions.signal,
        timeoutMs,
      }),
    );
  }

  /** One host method whose local fallback runs the same function in this process. */
  function hostMethod<Input, Output>(
    method: string,
    local: (input: Input, options: RunWorkspaceHostOptions) => Promise<Output>,
    remote: (
      input: Input,
      options: { hostId: string; signal?: AbortSignal; timeoutMs?: number },
    ) => Promise<Output>,
  ): (input: Input, callOptions: ExecutionHostCallOptions) => Promise<Output> {
    return (input, callOptions) => {
      if (callOptions.hostId === "local") {
        const denied = ensureLocalHostAllowed(method);
        if (denied !== null) return Promise.reject(denied);
        return local(input, {
          logger,
          signal: callOptions.signal,
          ...(options?.localWorktreesRoot === undefined ? {} : { worktreesRoot: options.localWorktreesRoot }),
        });
      }
      return withCallLogging(method, callOptions.hostId, () => remote(input, {
        hostId: callOptions.hostId,
        signal: callOptions.signal,
        timeoutMs: resolveTimeoutMs(callOptions),
      }));
    };
  }

  async function scanAddedSecrets(
    rawInput: ScanAddedSecretsCallInput,
    callOptions: ExecutionHostCallOptions,
  ): Promise<ScanAddedSecretsResult> {
    const input = scanAddedSecretsInputSchema.parse(rawInput);
    if (input.target === "commit-range" && input.commitRange === undefined) {
      throw new Error("scanAddedSecrets commit-range target requires commitRange");
    }
    if (input.target === "unpushed-commits" && input.commit === undefined) {
      throw new Error("scanAddedSecrets unpushed-commits target requires commit");
    }
    const startedAt = Date.now();
    const deadline = startedAt + input.timeoutMs;
    const diffCommands: { argv: string[]; fallback?: string[] }[] = [];
    if (input.target === "commit-range") {
      diffCommands.push({ argv: [...SECRET_SCAN_DIFF_ARGS, input.commitRange!] });
    } else if (input.target === "unpushed-commits") {
      diffCommands.push({
        argv: unpushedSecretScanArgs(input.commit!, input.excludeCommits),
        fallback: unpushedSecretScanArgs(input.commit!, input.excludeCommits, "combined"),
      });
    } else {
      // --cached also covers content that is staged but no longer in the working copy.
      diffCommands.push({ argv: [...SECRET_SCAN_DIFF_ARGS, ...(input.hasHead ? ["HEAD"] : [])] });
      if (input.includeIndex) {
        diffCommands.push({ argv: [...SECRET_SCAN_DIFF_ARGS, "--cached"] });
      }
    }

    const findings: SecretLeakFinding[] = [];
    const seenFindings = new Set<string>();
    const scanErrors: string[] = [];
    let findingCount = 0;
    let findingsTruncated = false;
    let scanErrorCount = 0;
    let scanErrorsTruncated = false;
    let scannedUntrackedFiles = 0;

    const absorb = (scan: RunZeroLeakWorkerHostOutput["secretScan"]): void => {
      if (scan === undefined) {
        scanErrorCount += 1;
        scanErrorsTruncated = appendCapped(
          scanErrors,
          ["host did not return secret scan evidence"],
          20,
        ) || scanErrorsTruncated;
        return;
      }
      scannedUntrackedFiles += scan.scannedUntrackedFiles;
      for (const finding of scan.findings) {
        const key = finding.file + ":" + String(finding.line) + ":" + finding.rule + ":" + (finding.commit ?? "");
        if (seenFindings.has(key)) {
          continue;
        }
        seenFindings.add(key);
        findingCount += 1;
        if (findings.length < 200) {
          findings.push(finding);
        } else {
          findingsTruncated = true;
        }
      }
      findingCount += Math.max(0, scan.findingCount - scan.findings.length);
      findingsTruncated = findingsTruncated || scan.findingsTruncated;
      scanErrorCount += scan.scanErrorCount;
      scanErrorsTruncated = appendCapped(scanErrors, scan.scanErrors, 20) || scanErrorsTruncated;
      scanErrorsTruncated = scanErrorsTruncated || scan.scanErrorsTruncated;
    };

    // `git add -A` stages the whole repository, while `git ls-files --others` (and `git diff`
    // under diff.relative) only cover the current folder. Every scan command starts at the top.
    let scanRoot = input.workspaceRoot;
    const topLevel = await invokeRunZeroLeakWorker(
      {
        workspaceRoot: input.workspaceRoot,
        argv: ["git", "rev-parse", "--show-toplevel"],
        timeoutMs: Math.min(input.timeoutMs, 10000),
      },
      {
        hostId: callOptions.hostId,
        ...(callOptions.signal === undefined ? {} : { signal: callOptions.signal }),
        timeoutMs: Math.min(input.timeoutMs, 10000) + 5000,
      },
    );
    const topLevelPath = topLevel.stdoutSnippet.replace(/[\r\n]+$/, "");
    if (topLevel.exitCode === 0 && topLevel.stdoutTruncated !== true) {
      scanRoot = topLevelPath || input.workspaceRoot;
    } else {
      scanErrorCount += 1;
      scanErrorsTruncated = appendCapped(
        scanErrors,
        ["git rev-parse --show-toplevel failed; the secret scan is incomplete"],
        20,
      ) || scanErrorsTruncated;
    }

    for (const command of diffCommands) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        scanErrorCount += 1;
        scanErrorsTruncated = appendCapped(
          scanErrors,
          ["secret scan timed out before all diff commands could run"],
          20,
        ) || scanErrorsTruncated;
        break;
      }
      const scanDiff = (diffArgv: string[], budgetMs: number): Promise<RunZeroLeakWorkerHostOutput> =>
        invokeRunZeroLeakWorker(
          {
            workspaceRoot: scanRoot,
            argv: ["git", ...diffArgv],
            timeoutMs: Math.max(100, Math.min(input.timeoutMs, budgetMs)),
            secretScanMode: "added-diff-lines",
          },
          {
            hostId: callOptions.hostId,
            ...(callOptions.signal === undefined ? {} : { signal: callOptions.signal }),
            timeoutMs: Math.max(1000, budgetMs + 5000),
          },
        );
      let result = await scanDiff(command.argv, remainingMs);
      const retryMs = deadline - Date.now();
      if (
        command.fallback !== undefined && result.launched && !result.timedOut && result.exitCode !== 0 &&
        (result.secretScan?.findingCount ?? 0) === 0 && retryMs > 0
      ) {
        // An older git stops at an option it does not know, before it prints any commit.
        result = await scanDiff(command.fallback, retryMs);
      }
      absorb(result.secretScan);
    }

    if (input.target === "worktree") {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        scanErrorCount += 1;
        scanErrorsTruncated = appendCapped(
          scanErrors,
          ["secret scan timed out before untracked files could be scanned"],
          20,
        ) || scanErrorsTruncated;
      } else {
        const result = await invokeRunZeroLeakWorker(
          {
            workspaceRoot: scanRoot,
            argv: ["git", "ls-files", "--others", "--exclude-standard", "-z"],
            timeoutMs: Math.max(100, Math.min(input.timeoutMs, remainingMs)),
            secretScanMode: "untracked-files",
          },
          {
            hostId: callOptions.hostId,
            ...(callOptions.signal === undefined ? {} : { signal: callOptions.signal }),
            timeoutMs: Math.max(1000, remainingMs + 5000),
          },
        );
        absorb(result.secretScan);
      }
    }

    return {
      findings,
      findingCount,
      findingsTruncated,
      scanErrors,
      scanErrorCount,
      scanErrorsTruncated,
      scannedUntrackedFiles,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }

  return {
    runZeroLeakWorker: invokeRunZeroLeakWorker,
    scanAddedSecrets,
    inspectRunSource: hostMethod("inspectRunSource", inspectRunSourceOnHost,
      (input, call) => client.call("inspectRunSource", input, call)),
    createRunWorkspace: hostMethod("createRunWorkspace", createRunWorkspaceOnHost,
      (input, call) => client.call("createRunWorkspace", input, call)),
    removeRunWorkspace: hostMethod("removeRunWorkspace", removeRunWorkspaceOnHost,
      (input, call) => client.call("removeRunWorkspace", input, call)),
    restoreReviewedFiles: hostMethod("restoreReviewedFiles", restoreReviewedFilesOnHost,
      (input, call) => client.call("restoreReviewedFiles", input, call)),
    writeReviewChange: hostMethod("writeReviewChange", writeReviewChangeOnHost,
      (input, call) => client.call("writeReviewChange", input, call)),
    checkArchitecture: hostMethod("checkArchitecture", checkArchitectureOnHost,
      (input, call) => client.call("checkArchitecture", input, call)),
    inspectProjectChecks: hostMethod("inspectProjectChecks", inspectProjectChecksOnHost,
      (input, call) => client.call("inspectProjectChecks", input, call)),
    inspectCarefulPaths: hostMethod("inspectCarefulPaths", inspectCarefulPathsOnHost,
      (input, call) => client.call("inspectCarefulPaths", input, call)),
    openReadingCopy: hostMethod("openReadingCopy", openReadingCopyOnHost,
      (input, call) => client.call("openReadingCopy", input, call)),
    writeRunPlan: hostMethod("writeRunPlan", writeRunPlanOnHost,
      (input, call) => client.call("writeRunPlan", input, call)),
    addRunPassport: hostMethod("addRunPassport", addRunPassportOnHost,
      (input, call) => client.call("addRunPassport", input, call)),
    findRevertedRuns: hostMethod("findRevertedRuns", findRevertedRunsOnHost,
      (input, call) => client.call("findRevertedRuns", input, call)),
    readLivePage: hostMethod("readLivePage", readLivePageOnHost,
      (input, call) => client.call("readLivePage", input, call)),
    splitCommitByCards: hostMethod("splitCommitByCards", splitCommitByCardsOnHost,
      (input, call) => client.call("splitCommitByCards", input, call)),
    takeOutTaskFiles: hostMethod("takeOutTaskFiles", takeOutTaskFilesOnHost,
      (input, call) => client.call("takeOutTaskFiles", input, call)),
    probeWorkerProcess(
      input: ProbeWorkerProcessHostCallInput,
      callOptions: ExecutionHostCallOptions,
    ): Promise<ProbeWorkerProcessHostOutput> {
      if (callOptions.hostId === "local") {
        const denied = ensureLocalHostAllowed("probeWorkerProcess");
        if (denied !== null) {
          return Promise.reject(denied);
        }
        callOptions.signal?.throwIfAborted();
        return Promise.resolve(probeWorkerProcessOnHost(input, { logger }));
      }
      const timeoutMs = resolveTimeoutMs(callOptions);
      return withCallLogging("probeWorkerProcess", callOptions.hostId, () =>
        client.call("probeWorkerProcess", input, {
          hostId: callOptions.hostId,
          signal: callOptions.signal,
          timeoutMs,
        }),
      );
    },
  };
}

