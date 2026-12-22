import { randomUUID } from "node:crypto";
import type { z } from "zod";
import {
  PAGES_CHANGED,
  PAGE_WRITE_ATTEMPTS,
  abcOptionIdSchema,
  approveDiscoveryBriefInputSchema,
  discoveryBriefDraftInputSchema,
  pmApproveDiscoveryBriefInputSchema,
  pmGetProjectPassportInputSchema,
  pmGetWorldModelInputSchema,
  pmGroundProjectInputSchema,
  pmOnboardProjectInputSchema,
  pmRequestAbcChoiceInputSchema,
  pmSaveIdeaOrMilestoneInputSchema,
  type ApproveDiscoveryBriefOutput,
  type DiscoveryBriefCore,
  type DiscoveryBriefDraftInput,
  type DiscoveryBriefRecord,
  type DiscoveryBriefStatus,
  type GroundingReport,
  type GroundingTier,
  type InspectRepoGroundingHostOutput,
  type PmGetProjectPassportOutput,
  type PmOnboardProjectOutput,
  type PmPlanningArtifactFileInput,
  type PmRequestAbcChoiceOutput,
  type PmSaveIdeaOrMilestoneOutput,
  type WorldModelSnapshot,
} from "@/src/contracts/pm-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import type { DagRunService } from "@/src/modules/dag-engine/server";
import type { MemoryHubService } from "@/src/modules/memory-hub/server";
import {
  ONBOARDING_WIKI_PATHS,
  describeAgentsFile,
  analyzeBrownfieldGrounding,
  appendIdeaMarkdown,
  appendRoadmapMilestoneMarkdown,
  buildDagRunHandoffFromBrief,
  buildDefaultProjectRulesMarkdown,
  buildGreenfieldWorldModelSeed,
  buildProjectPassport,
  classifyProjectMode,
  computeDiscoveryBriefSha,
  decisionRecordCount,
  evaluateDiscoveryGateG1,
  generateOnboardingArtifacts,
  isWritten,
  parseAdrSummary,
  parseIdeasList,
  parseInFlightMarkdown,
  parseProductMapMarkdown,
  parseRoadmapMilestones,
  recommendProjectLocalSkills,
  renderDiscoveryBriefMarkdown,
  renderHtmlScreenSketch,
  renderInFlightMarkdown,
  stripBriefAuthorityFields,
  type InFlightWorkEntry,
} from "@/src/modules/pm-room";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { CodeIntelRepo } from "../repositories/code-intel-repo";
import type { PmHostCaller } from "../repositories/pm-host-client-repo";
import type { PmSqliteRepo } from "../repositories/pm-sqlite-repo";
import type { SettingsService } from "./settings-service";

const RULES_PAGE = ".orchestrator/wiki/RULES.md";

class PagesChangedError extends Error {}

/** Reads, makes and writes the pages anew when somebody changed one of them in between. */
async function untilPagesAreWritten<T>(attempt: () => Promise<T>): Promise<T> {
  for (let left = PAGE_WRITE_ATTEMPTS - 1; ; left -= 1) {
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof PagesChangedError) || left === 0) {
        throw error;
      }
    }
  }
}

/** Names for each page the text it was made from, so that the host does not replace a newer one. */
function madeFrom(
  inspection: InspectRepoGroundingHostOutput,
  files: readonly { relPath: string; content: string }[],
): PmPlanningArtifactFileInput[] {
  const seen = new Map<string, string | null>([
    [ONBOARDING_WIKI_PATHS.productMap, inspection.productMapMarkdown ?? null],
    [ONBOARDING_WIKI_PATHS.architecture, inspection.architectureMarkdown ?? null],
    [ONBOARDING_WIKI_PATHS.roadmap, inspection.roadmapMarkdown ?? null],
    [ONBOARDING_WIKI_PATHS.ideas, inspection.ideasMarkdown ?? null],
    [ONBOARDING_WIKI_PATHS.inFlight, inspection.inFlightMarkdown ?? null],
    [RULES_PAGE, inspection.rulesMarkdown ?? null],
  ]);
  return files.map(({ relPath, content }) => {
    // Setup writes a decision record only where none is.
    const basedOn = relPath.startsWith(ONBOARDING_WIKI_PATHS.decisionsDir + "/") ? null : seen.get(relPath);
    return basedOn === undefined ? { relPath, content } : { relPath, content, basedOn };
  });
}

export type PmGetWorldModelServiceInput = z.input<typeof pmGetWorldModelInputSchema> & {
  signal?: AbortSignal;
};

export type PmGetProjectPassportServiceInput = z.input<typeof pmGetProjectPassportInputSchema> & {
  signal?: AbortSignal;
};

export type PmOnboardProjectServiceInput = z.input<typeof pmOnboardProjectInputSchema> & {
  signal?: AbortSignal;
};

export type PmSaveIdeaOrMilestoneServiceInput = z.input<typeof pmSaveIdeaOrMilestoneInputSchema> & {
  signal?: AbortSignal;
};

export type PmGroundProjectServiceInput = z.input<typeof pmGroundProjectInputSchema> & {
  signal?: AbortSignal;
};

export type PmRequestAbcChoiceServiceInput = z.input<typeof pmRequestAbcChoiceInputSchema> & {
  signal?: AbortSignal;
};

export type PmApproveDiscoveryBriefServiceInput = z.input<typeof pmApproveDiscoveryBriefInputSchema> & {
  signal?: AbortSignal;
};

export interface PmRoomServiceOptions {
  pmSqliteRepo: PmSqliteRepo;
  settingsService: SettingsService;
  codeIntelRepo: CodeIntelRepo;
  memoryHubService: MemoryHubService;
  dagRunService: DagRunService;
  coreBridgeService: CoreBridgeService;
  callHost: PmHostCaller;
  /** Files of runs at work outside the DAG engine, for the collision warning. */
  listLiveRunFiles?: (projectId: string) => readonly { runId: string; nodeId: string; ownsPaths: readonly string[] }[];
  logger?: StructuredLogger;
  nowFn?: () => number;
}

export interface PmRoomService {
  getWorldModel(input: PmGetWorldModelServiceInput): Promise<WorldModelSnapshot>;
  getProjectPassport(input: PmGetProjectPassportServiceInput): Promise<PmGetProjectPassportOutput>;
  onboardProject(input: PmOnboardProjectServiceInput): Promise<PmOnboardProjectOutput>;
  saveIdeaOrMilestone(input: PmSaveIdeaOrMilestoneServiceInput): Promise<PmSaveIdeaOrMilestoneOutput>;
  groundProject(input: PmGroundProjectServiceInput): Promise<GroundingReport>;
  saveDiscoveryDraft(
    rawInput: Record<string, unknown> | DiscoveryBriefDraftInput,
    opts?: { signal?: AbortSignal },
  ): Promise<DiscoveryBriefRecord>;
  requestAbcChoice(input: PmRequestAbcChoiceServiceInput): Promise<PmRequestAbcChoiceOutput>;
  approveDiscoveryBrief(input: PmApproveDiscoveryBriefServiceInput): Promise<ApproveDiscoveryBriefOutput>;
  listDiscoveryBriefs(filter?: { projectId?: string; status?: DiscoveryBriefStatus }): DiscoveryBriefRecord[];
  countPendingDecisions(): number;
}

interface ResolvedWorkspaceTarget {
  workspaceRoot: string | null;
  hostId: string | null;
}

function nonEmptyString(value: string | null | undefined): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function directiveText(runId: string, briefId: string): string {
  return "::graph-orch{run=\"" + runId + "\" brief=\"" + briefId + "\"}";
}

function approvalFailure(
  reasonCode: string,
  blockingReasons: readonly string[],
  brief: DiscoveryBriefRecord | null,
): ApproveDiscoveryBriefOutput {
  return {
    ok: false,
    reasonCode,
    blockingReasons: [...blockingReasons],
    brief,
    handoffRun: null,
    directiveText: null,
  };
}

function approvalSuccess(
  brief: DiscoveryBriefRecord,
  handoffRun: ApproveDiscoveryBriefOutput["handoffRun"],
  runId: string,
): ApproveDiscoveryBriefOutput {
  return {
    ok: true,
    reasonCode: null,
    blockingReasons: [],
    brief,
    handoffRun,
    directiveText: directiveText(runId, brief.briefId),
  };
}

function snapshotFromInspection(params: {
  projectId: string;
  hostId: string | null;
  inspection: InspectRepoGroundingHostOutput;
  slopFreeZonePatterns: readonly string[];
  nowMs: number;
}): WorldModelSnapshot {
  const productMapMarkdown = params.inspection.productMapMarkdown ?? "";
  const parsedProductMap = parseProductMapMarkdown(productMapMarkdown);
  return {
    projectId: params.projectId,
    workspaceRoot: params.inspection.canonicalWorkspaceRoot,
    hostId: params.hostId,
    initialized: params.inspection.productMapMarkdown !== null,
    productMapMarkdown,
    architectureMarkdown: params.inspection.architectureMarkdown ?? "",
    inFlightMarkdown: params.inspection.inFlightMarkdown ?? "",
    adrSummaries: params.inspection.adrFiles.map((file) => parseAdrSummary(file.content, file.relPath)),
    featureIds: parsedProductMap.featureIds,
    noGos: parsedProductMap.noGos,
    slopFreeZonePatterns: [...params.slopFreeZonePatterns],
    syncedAt: params.nowMs,
  };
}

function briefCore(record: DiscoveryBriefCore): DiscoveryBriefCore {
  return {
    title: record.title,
    problemStatement: record.problemStatement,
    mode: record.mode,
    routeKind: record.routeKind,
    appetite: record.appetite,
    noGos: [...record.noGos],
    options: record.options.map((option) => ({ ...option, touchedPaths: [...option.touchedPaths], tradeOffs: [...option.tradeOffs] })),
    selectedOptionId: record.selectedOptionId,
    rollbackStrategy: record.rollbackStrategy,
    touchesUi: record.touchesUi,
    sketchRelPath: record.sketchRelPath,
    walkingSkeletonRequired: record.walkingSkeletonRequired,
    targetPaths: [...record.targetPaths],
  };
}

export function createPmRoomService(options: PmRoomServiceOptions): PmRoomService {
  const logger = options.logger ?? createLogger("PmRoomService");
  const nowFn = options.nowFn ?? (() => Date.now());
  const pmSqliteRepo = options.pmSqliteRepo;
  const settingsService = options.settingsService;
  const codeIntelRepo = options.codeIntelRepo;
  const memoryHubService = options.memoryHubService;
  const dagRunService = options.dagRunService;
  const coreBridgeService = options.coreBridgeService;
  const callHost = options.callHost;

  async function resolveWorkspaceTarget(input: {
    projectId?: string;
    threadId?: string;
    environmentId?: string;
    sectionFolderId?: string;
    workspaceRoot?: string;
    hostId?: string;
    signal?: AbortSignal;
  }): Promise<ResolvedWorkspaceTarget> {
    let workspaceRoot = nonEmptyString(input.workspaceRoot);
    let hostId = nonEmptyString(input.hostId);
    const requestedEnvId = nonEmptyString(input.environmentId);
    const requestedSectionId = nonEmptyString(input.sectionFolderId);

    if (
      requestedEnvId !== null &&
      (workspaceRoot === null || hostId === null) &&
      typeof coreBridgeService.resolveEnvironmentWorkspace === "function"
    ) {
      try {
        const envWs = await coreBridgeService.resolveEnvironmentWorkspace({
          environmentId: requestedEnvId,
          signal: input.signal,
        });
        workspaceRoot = workspaceRoot ?? nonEmptyString(envWs.workspacePath);
        hostId = hostId ?? nonEmptyString(envWs.hostId);
      } catch {
        // Environment workspace resolution is best-effort.
      }
    }

    if (
      requestedSectionId !== null &&
      input.projectId !== undefined &&
      (workspaceRoot === null || hostId === null) &&
      typeof coreBridgeService.resolveProjectWorkspace === "function"
    ) {
      try {
        const sectionWs = await coreBridgeService.resolveProjectWorkspace({
          projectId: input.projectId,
          sectionFolderId: requestedSectionId,
          ...(hostId === null ? {} : { hostId }),
          signal: input.signal,
        });
        workspaceRoot = workspaceRoot ?? nonEmptyString(sectionWs.workspacePath);
        hostId = hostId ?? nonEmptyString(sectionWs.hostId);
      } catch {
        // Section workspace resolution is best-effort.
      }
      // If a specific section folder was explicitly requested and couldn't be mapped,
      // do not fall back to a different section's cached workspace.
      if (workspaceRoot === null) {
        return { workspaceRoot: null, hostId: null };
      }
    }

    if (input.threadId !== undefined && (workspaceRoot === null || hostId === null)) {
      const resolved = await coreBridgeService.resolveThreadWorkspace({
        threadId: input.threadId,
        signal: input.signal,
      });
      workspaceRoot = workspaceRoot ?? nonEmptyString(resolved.workspacePath);
      hostId = hostId ?? nonEmptyString(resolved.hostId);
    }
    if (
      input.projectId !== undefined &&
      requestedEnvId === null &&
      requestedSectionId === null &&
      (workspaceRoot === null || hostId === null)
    ) {
      try {
        const cached = await coreBridgeService.kvGet<{ workspaceRoot?: string; hostId?: string }>(
          "pm_onboarded_workspace:" + input.projectId,
        );
        workspaceRoot = workspaceRoot ?? nonEmptyString(cached?.workspaceRoot);
        hostId = hostId ?? nonEmptyString(cached?.hostId);
      } catch {
        // KV cache lookup is best-effort.
      }
    }
    if (
      input.projectId !== undefined &&
      requestedSectionId === null &&
      (workspaceRoot === null || hostId === null) &&
      typeof coreBridgeService.resolveProjectWorkspace === "function"
    ) {
      try {
        const projectWs = await coreBridgeService.resolveProjectWorkspace({
          projectId: input.projectId,
          ...(hostId === null ? {} : { hostId }),
          signal: input.signal,
        });
        workspaceRoot = workspaceRoot ?? nonEmptyString(projectWs.workspacePath);
        hostId = hostId ?? nonEmptyString(projectWs.hostId);
      } catch {
        // Project workspace resolution is best-effort.
      }
    }
    if (workspaceRoot === null) {
      return { workspaceRoot: null, hostId: null };
    }
    return { workspaceRoot, hostId: hostId ?? "local" };
  }

  async function inspectWorldModel(params: {
    projectId: string;
    target: ResolvedWorkspaceTarget;
    signal?: AbortSignal;
  }): Promise<WorldModelSnapshot> {
    const settings = await settingsService.getSettings();
    if (params.target.workspaceRoot === null) {
      return {
        projectId: params.projectId,
        workspaceRoot: null,
        hostId: null,
        initialized: false,
        productMapMarkdown: "",
        architectureMarkdown: "",
        inFlightMarkdown: "",
        adrSummaries: [],
        featureIds: [],
        noGos: [],
        slopFreeZonePatterns: [...settings.slopFreeZones],
        syncedAt: nowFn(),
      };
    }
    const hostId = params.target.hostId ?? "local";
    const inspection = await callHost.inspectRepoGrounding({
      workspaceRoot: params.target.workspaceRoot,
      maxFiles: 500,
      astGrepCandidates: [],
      disableAstGrep: true,
    }, { hostId, signal: params.signal });
    return snapshotFromInspection({
      projectId: params.projectId,
      hostId,
      inspection,
      slopFreeZonePatterns: settings.slopFreeZones,
      nowMs: nowFn(),
    });
  }

  async function getWorldModel(input: PmGetWorldModelServiceInput): Promise<WorldModelSnapshot> {
    const target = await resolveWorkspaceTarget(input);
    return inspectWorldModel({
      projectId: input.projectId,
      target,
      signal: input.signal,
    });
  }

  function disconnectedProjectPassport(projectId: string): PmGetProjectPassportOutput {
    return buildProjectPassport({
      projectId,
      connected: false,
      mode: "unknown",
      workspaceRoot: null,
      hostId: null,
    });
  }

  function passportModeFromInspection(inspection: InspectRepoGroundingHostOutput): "greenfield" | "brownfield" {
    const declared = inspection.architectureMarkdown?.match(/^-\s*Mode:\s*(greenfield|brownfield)\s*$/im)?.[1];
    if (declared === "greenfield" || declared === "brownfield") {
      return declared;
    }
    return classifyProjectMode({
      hasSourceFiles: inspection.hasSourceFiles,
      hasPackageOrBuildManifest: inspection.hasPackageOrBuildManifest,
      productMapExists: inspection.productMapMarkdown !== null,
    });
  }

  async function inspectPassportTarget(params: {
    projectId: string;
    target: ResolvedWorkspaceTarget;
    signal?: AbortSignal;
  }): Promise<PmGetProjectPassportOutput> {
    if (params.target.workspaceRoot === null || params.target.hostId === null) {
      return disconnectedProjectPassport(params.projectId);
    }
    const hostId = params.target.hostId;
    let inspection: InspectRepoGroundingHostOutput;
    try {
      inspection = await callHost.inspectRepoGrounding({
        workspaceRoot: params.target.workspaceRoot,
        maxFiles: 500,
        astGrepCandidates: [],
        disableAstGrep: true,
      }, { hostId, signal: params.signal });
    } catch (error) {
      logger.warn("getProjectPassport", "Project passport grounding failed gracefully", {
        projectId: params.projectId,
        code: errorCode(error),
      });
      return disconnectedProjectPassport(params.projectId);
    }
    const mode = passportModeFromInspection(inspection);
    return buildProjectPassport({
      projectId: params.projectId,
      connected: true,
      mode,
      workspaceRoot: inspection.canonicalWorkspaceRoot,
      hostId,
      inspection,
    });
  }

  async function getProjectPassport(input: PmGetProjectPassportServiceInput): Promise<PmGetProjectPassportOutput> {
    const { signal, ...schemaPayload } = input;
    const parsed = pmGetProjectPassportInputSchema.parse(schemaPayload);
    const target = await resolveWorkspaceTarget({ ...parsed, signal });
    return inspectPassportTarget({
      projectId: parsed.projectId,
      target,
      ...(signal === undefined ? {} : { signal }),
    });
  }

  async function syncOnboardedWikiBestEffort(params: {
    projectId: string;
    workspaceRoot: string;
    hostId: string;
    signal?: AbortSignal;
  }): Promise<void> {
    try {
      await memoryHubService.syncProjectWiki({
        projectId: params.projectId,
        workspaceRoot: params.workspaceRoot,
        hostId: params.hostId,
        ...(params.signal === undefined ? {} : { signal: params.signal }),
      });
    } catch (error) {
      logger.warn("onboardProject", "Project wiki memory synchronization failed best-effort", {
        projectId: params.projectId,
        code: errorCode(error),
      });
    }
  }

  function writeProblem(what: string, reasonCode: string | null): Error {
    return reasonCode === PAGES_CHANGED
      ? new PagesChangedError("Failed to write " + what + ": a page changed meanwhile or cannot be read. Nothing was replaced; try again.")
      : new Error("Failed to write " + what + ": " + (reasonCode ?? "unknown"));
  }

  function onboardProject(input: PmOnboardProjectServiceInput): Promise<PmOnboardProjectOutput> {
    return untilPagesAreWritten(() => onboardOnce(input));
  }

  async function onboardOnce(input: PmOnboardProjectServiceInput): Promise<PmOnboardProjectOutput> {
    const { signal, ...schemaPayload } = input;
    const parsed = pmOnboardProjectInputSchema.parse(schemaPayload);
    const target = await resolveWorkspaceTarget({ ...parsed, signal });
    if (target.workspaceRoot === null || target.hostId === null) {
      throw new Error("Cannot onboard project because no workspace is bound to the project or thread.");
    }
    const hostId = target.hostId;
    const inspection = await callHost.inspectRepoGrounding({
      workspaceRoot: target.workspaceRoot,
      maxFiles: 500,
      astGrepCandidates: [],
      disableAstGrep: true,
    }, { hostId, signal });
    const mode = classifyProjectMode({
      hasSourceFiles: inspection.hasSourceFiles,
      hasPackageOrBuildManifest: inspection.hasPackageOrBuildManifest,
      productMapExists: inspection.productMapMarkdown !== null,
    });
    const requestedArchitecture = (parsed.targetArchitecture ?? "keep-existing") === "keep-existing" ? null : parsed.targetArchitecture!;
    const artifacts = generateOnboardingArtifacts({
      projectId: parsed.projectId,
      ...(parsed.productTitle === undefined ? {} : { productTitle: parsed.productTitle }),
      primaryGoal: parsed.primaryGoal,
      mode,
      detectedStacks: inspection.detectedStacks,
      entryPoints: inspection.entryPoints,
      targetArchitecture: parsed.targetArchitecture ?? null,
      ...(parsed.stranglerRules === undefined ? {} : { stranglerRules: parsed.stranglerRules }),
      ...(parsed.noGos === undefined ? {} : { noGos: parsed.noGos }),
      importAiFactory: parsed.importAiFactory,
      ...(parsed.initialMilestones === undefined ? {} : { initialMilestones: parsed.initialMilestones }),
      inspection,
      structureDescribedByAiFactory: parsed.importAiFactory && isWritten(inspection.aiFactoryArchitectureMarkdown) &&
        requestedArchitecture === null && parsed.stranglerRules === undefined,
      nowMs: nowFn(),
    });
    const localSkillFiles = recommendProjectLocalSkills(
      inspection.detectedStacks,
      inspection.projectLocalSkills ?? [],
      4,
    ).map((skill) => ({
      relPath: skill.relPath,
      content: skill.content,
    }));
    const rulesFile =
      isWritten(inspection.rulesMarkdown)
        ? []
        : [{
            relPath: RULES_PAGE,
            content: buildDefaultProjectRulesMarkdown({
              productTitle: parsed.productTitle ?? parsed.projectId,
              detectedStacks: inspection.detectedStacks,
              noGos: parsed.noGos ?? [],
              targetArchitecture: parsed.targetArchitecture ?? null,
            }),
          }];
    const onboardingAdrRelPath = ONBOARDING_WIKI_PATHS.decisionsDir + "/ADR-0001-architecture.md";
    // A second setup must not undo what people and agents corrected since the first one.
    const kept = new Set([
      ...(isWritten(inspection.productMapMarkdown) ? [ONBOARDING_WIKI_PATHS.productMap as string] : []),
      ...(isWritten(inspection.architectureMarkdown) ? [ONBOARDING_WIKI_PATHS.architecture] : []),
      ...(artifacts.roadmapKept ? [ONBOARDING_WIKI_PATHS.roadmap] : []),
      ...(isWritten(inspection.ideasMarkdown) ? [ONBOARDING_WIKI_PATHS.ideas] : []),
      ...(inspection.adrFiles.some((file) => file.relPath === onboardingAdrRelPath) ? [onboardingAdrRelPath] : []),
    ]);
    const keptProductMap = kept.has(ONBOARDING_WIKI_PATHS.productMap) ? inspection.productMapMarkdown : null;
    const keptStructure = [
      kept.has(ONBOARDING_WIKI_PATHS.architecture) ? inspection.architectureMarkdown : null,
      ...inspection.adrFiles.filter((file) => file.relPath === onboardingAdrRelPath).map((file) => file.content),
    ].filter(isWritten).join("\n");
    const notApplied = [
      ...(keptProductMap === null ? [] : [["primaryGoal", parsed.primaryGoal], ...(parsed.noGos ?? []).map((noGo) => ["noGo", noGo])]
        .filter(([, value]) => !keptProductMap.includes(value!))),
      ...(keptStructure === "" ? [] : [
        ...(requestedArchitecture === null ? [] : [["targetArchitecture", requestedArchitecture]]),
        ...(parsed.stranglerRules ?? []).map((rule) => ["stranglerRule", rule]),
      ].filter(([, value]) => !keptStructure.includes(value!))),
      ...artifacts.unlistedMilestones.map((title) => ["initialMilestone", title]),
    ].map(([name, value]) => name + ": " + value);
    const agentsFile = describeAgentsFile(
      await callHost.inspectProjectRules({ workspaceRoot: target.workspaceRoot }, { hostId, signal }).catch((error: unknown) => {
        logger.warn("onboardProject", "AGENTS.md could not be inspected", {
          projectId: parsed.projectId, error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }),
    );
    const writeResult = await callHost.writePmPlanningArtifacts({
      workspaceRoot: target.workspaceRoot,
      files: madeFrom(inspection, [...artifacts.files.filter((file) => !kept.has(file.relPath)), ...rulesFile, ...localSkillFiles]),
    }, { hostId, signal });
    if (!writeResult.ok) {
      throw writeProblem("onboarding wiki artifacts", writeResult.reasonCode);
    }
    const canonicalWorkspaceRoot = writeResult.canonicalWorkspaceRoot ?? inspection.canonicalWorkspaceRoot;
    try {
      await coreBridgeService.kvSet("pm_onboarded_workspace:" + parsed.projectId, {
        workspaceRoot: canonicalWorkspaceRoot,
        hostId,
        onboardedAt: nowFn(),
      });
    } catch {
      // KV cache persistence is best-effort.
    }
    await syncOnboardedWikiBestEffort({
      projectId: parsed.projectId,
      workspaceRoot: canonicalWorkspaceRoot,
      hostId,
      ...(signal === undefined ? {} : { signal }),
    });
    coreBridgeService.publishRealtime("graph-orchestrator", {
      kind: "project-onboarded",
      projectId: parsed.projectId,
      workspaceRoot: canonicalWorkspaceRoot,
      hostId,
    });
    const starterWritten = writeResult.writtenFiles.some((file) => file.relPath === onboardingAdrRelPath);
    const passport = buildProjectPassport({
      projectId: parsed.projectId,
      connected: true,
      mode,
      workspaceRoot: canonicalWorkspaceRoot,
      hostId,
      detectedStacks: inspection.detectedStacks,
      entryPoints: inspection.entryPoints,
      productMapMarkdown: kept.has(ONBOARDING_WIKI_PATHS.productMap) ? inspection.productMapMarkdown : artifacts.productMapMarkdown,
      architectureMarkdown: kept.has(ONBOARDING_WIKI_PATHS.architecture) ? inspection.architectureMarkdown : artifacts.architectureMarkdown,
      roadmapMarkdown: artifacts.roadmapMarkdown,
      ideasMarkdown: artifacts.ideasMarkdown,
      aiFactoryDescriptionMarkdown: inspection.aiFactoryDescriptionMarkdown,
      aiFactoryArchitectureMarkdown: inspection.aiFactoryArchitectureMarkdown,
      aiFactoryRoadmapMarkdown: inspection.aiFactoryRoadmapMarkdown,
      adrCount: decisionRecordCount(inspection) + (starterWritten ? 1 : 0),
    });
    logger.info("onboardProject", "Project onboarding artifacts written", {
      projectId: parsed.projectId,
      mode,
      importedFromAiFactory: artifacts.importedFromAiFactory,
      writtenFileCount: writeResult.writtenFiles.length,
    });
    return {
      ok: true,
      mode,
      importedFromAiFactory: artifacts.importedFromAiFactory,
      workspaceRoot: canonicalWorkspaceRoot,
      hostId,
      writtenFiles: writeResult.writtenFiles.map((file) => file.relPath),
      keptFiles: [...kept],
      notApplied,
      agentsFile,
      passport,
    };
  }

  function ideaStatusFromInput(status: PmSaveIdeaOrMilestoneServiceInput["status"]): "backlog" | "promoted" | "archived" {
    if (status === "done") {
      return "promoted";
    }
    return "backlog";
  }

  function milestoneStatusFromInput(status: PmSaveIdeaOrMilestoneServiceInput["status"]): "pending" | "in_progress" | "done" {
    if (status === "in_progress" || status === "done") {
      return status;
    }
    return "pending";
  }

  function saveIdeaOrMilestone(input: PmSaveIdeaOrMilestoneServiceInput): Promise<PmSaveIdeaOrMilestoneOutput> {
    return untilPagesAreWritten(() => saveIdeaOrMilestoneOnce(input));
  }

  async function saveIdeaOrMilestoneOnce(input: PmSaveIdeaOrMilestoneServiceInput): Promise<PmSaveIdeaOrMilestoneOutput> {
    const { signal, ...schemaPayload } = input;
    const parsed = pmSaveIdeaOrMilestoneInputSchema.parse(schemaPayload);
    const target = await resolveWorkspaceTarget({ ...parsed, signal });
    if (target.workspaceRoot === null || target.hostId === null) {
      throw new Error("Cannot save an idea or milestone because no workspace is bound to the project or thread.");
    }
    const hostId = target.hostId;
    const inspection = await callHost.inspectRepoGrounding({
      workspaceRoot: target.workspaceRoot,
      maxFiles: 500,
      astGrepCandidates: [],
      disableAstGrep: true,
    }, { hostId, signal });
    const nowMs = nowFn();
    const relPath = parsed.kind === "idea" ? ONBOARDING_WIKI_PATHS.ideas : ONBOARDING_WIKI_PATHS.roadmap;
    const content = parsed.kind === "idea"
      ? appendIdeaMarkdown(inspection.ideasMarkdown, {
        title: parsed.title,
        ...(parsed.summary === undefined ? {} : { summary: parsed.summary }),
        status: ideaStatusFromInput(parsed.status),
        projectId: parsed.projectId,
        nowMs,
      })
      : appendRoadmapMilestoneMarkdown(inspection.roadmapMarkdown, {
        aiFactoryRoadmapMarkdown: inspection.aiFactoryRoadmapMarkdown,
        title: parsed.title,
        ...(parsed.summary === undefined ? {} : { summary: parsed.summary }),
        status: milestoneStatusFromInput(parsed.status),
        projectId: parsed.projectId,
        nowMs,
      });
    const writeResult = await callHost.writePmPlanningArtifacts({
      workspaceRoot: target.workspaceRoot,
      files: madeFrom(inspection, [{ relPath, content }]),
    }, { hostId, signal });
    if (!writeResult.ok) {
      throw writeProblem(parsed.kind + " artifact", writeResult.reasonCode);
    }
    const totalCount = parsed.kind === "idea"
      ? parseIdeasList(content).length
      : parseRoadmapMilestones(content).length;
    logger.info("saveIdeaOrMilestone", "Planning inbox artifact appended", {
      projectId: parsed.projectId,
      kind: parsed.kind,
      relPath,
      totalCount,
    });
    return {
      ok: true,
      kind: parsed.kind,
      relPath,
      totalCount,
    };
  }

  function collectActiveDagNodes(projectId: string): { runId: string; nodeId: string; ownsPaths: readonly string[] }[] {
    const activeNodes: { runId: string; nodeId: string; ownsPaths: readonly string[] }[] = [];
    for (const run of dagRunService.listRuns({ projectId, status: "active" })) {
      const detail = dagRunService.getRun(run.runId);
      if (detail === null) {
        continue;
      }
      for (const node of detail.nodes) {
        if (node.status !== "file_closed") {
          activeNodes.push({ runId: run.runId, nodeId: node.nodeId, ownsPaths: [...node.ownsPaths] });
        }
      }
    }
    for (const lock of pmSqliteRepo.listActiveInFlightLocks(projectId)) {
      // Nothing clears a lock when its run ends, so the run decides whether it still counts.
      if (dagRunService.getRun(lock.runId)?.summary.status !== "active") {
        continue;
      }
      activeNodes.push({ runId: lock.runId, nodeId: lock.lockId, ownsPaths: [...lock.claimedPaths] });
    }
    activeNodes.push(...(options.listLiveRunFiles?.(projectId) ?? []));
    return activeNodes;
  }

  async function groundProject(input: PmGroundProjectServiceInput): Promise<GroundingReport> {
    const { signal, ...schemaPayload } = input;
    const parsed = pmGroundProjectInputSchema.parse(schemaPayload);
    const target = await resolveWorkspaceTarget({ ...parsed, signal });
    if (target.workspaceRoot === null) {
      return {
        projectId: parsed.projectId,
        mode: "greenfield",
        groundingTier: "no-workspace",
        degraded: true,
        repowiseAvailable: false,
        gitnexusAvailable: false,
        astGrepAvailable: false,
        detectedStacks: [],
        entryPoints: [],
        overlappingFeatures: [],
        inFlightCollisions: [],
        slopFreeHits: [],
        walkingSkeletonRequired: true,
        inspectedFileCount: 0,
      };
    }

    const hostId = target.hostId ?? "local";
    const settings = await settingsService.getSettings();
    const query = [parsed.candidateTitle, ...parsed.candidateKeywords].join(" ").trim();
    const bearerTokenEnvName = settings.envCatalogBindings.includes("MCP_MESH_TOKEN")
      ? "MCP_MESH_TOKEN"
      : undefined;
    const resolvedBearerToken = bearerTokenEnvName === undefined
      ? null
      : await coreBridgeService.getEnvCatalogSecret(bearerTokenEnvName, signal);
    const [codeIntel, inspection] = await Promise.all([
      codeIntelRepo.probeAndQueryCodeIntel({
        repowiseUrl: settings.repowiseUrl,
        gitnexusUrl: settings.gitnexusUrl,
        query,
        ...(bearerTokenEnvName === undefined ? {} : { bearerTokenEnvName }),
        ...(resolvedBearerToken === null ? {} : { bearerToken: resolvedBearerToken }),
        signal,
      }),
      callHost.inspectRepoGrounding({
        workspaceRoot: target.workspaceRoot,
        maxFiles: 500,
        astGrepCandidates: [],
        disableAstGrep: false,
      }, { hostId, signal }),
    ]);

    const worldModel = snapshotFromInspection({
      projectId: parsed.projectId,
      hostId,
      inspection,
      slopFreeZonePatterns: settings.slopFreeZones,
      nowMs: nowFn(),
    });
    const mode = classifyProjectMode({
      hasSourceFiles: inspection.hasSourceFiles,
      hasPackageOrBuildManifest: inspection.hasPackageOrBuildManifest,
      productMapExists: inspection.productMapMarkdown !== null,
    });
    const analysis = analyzeBrownfieldGrounding({
      candidateTitle: parsed.candidateTitle,
      candidateKeywords: parsed.candidateKeywords,
      candidatePaths: parsed.candidatePaths,
      worldModel,
      activeDagNodes: collectActiveDagNodes(parsed.projectId),
      slopFreeZones: settings.slopFreeZones,
    });

    let groundingTier: GroundingTier;
    let degraded: boolean;
    if (codeIntel.repowiseAvailable || codeIntel.gitnexusAvailable) {
      groundingTier = "code-intel-mcp";
      degraded = false;
    } else if (inspection.astGrepAvailable) {
      groundingTier = "ast-grep-outline";
      degraded = false;
    } else {
      groundingTier = "filesystem-fallback";
      degraded = true;
    }

    if (mode === "greenfield" && parsed.seedWorldModel === true) {
      const seed = buildGreenfieldWorldModelSeed({
        projectId: parsed.projectId,
        productTitle: parsed.candidateTitle,
        primaryGoal: parsed.candidateTitle,
        stackTags: inspection.detectedStacks,
        noGos: worldModel.noGos,
        nowMs: nowFn(),
      });
      // Only the product map is known to be missing here; what a person wrote on the other pages stays.
      const existing = new Set([
        ...(isWritten(inspection.architectureMarkdown) ? [ONBOARDING_WIKI_PATHS.architecture as string] : []),
        ...(isWritten(inspection.inFlightMarkdown) ? [ONBOARDING_WIKI_PATHS.inFlight] : []),
        ...inspection.adrFiles.map((file) => file.relPath),
      ]);
      const seedFiles = seed.files.filter((file) => !existing.has(file.relPath));
      const writeResult = await callHost.writePmPlanningArtifacts({
        workspaceRoot: target.workspaceRoot,
        files: madeFrom(inspection, seedFiles),
      }, { hostId, signal });
      if (!writeResult.ok) {
        throw writeProblem("greenfield world-model seed", writeResult.reasonCode);
      }
      await memoryHubService.syncProjectWiki({
        projectId: parsed.projectId,
        workspaceRoot: writeResult.canonicalWorkspaceRoot ?? target.workspaceRoot,
        hostId,
        signal,
      });
    }

    return {
      projectId: parsed.projectId,
      mode,
      groundingTier,
      degraded,
      repowiseAvailable: codeIntel.repowiseAvailable,
      gitnexusAvailable: codeIntel.gitnexusAvailable,
      astGrepAvailable: inspection.astGrepAvailable,
      detectedStacks: [...inspection.detectedStacks],
      entryPoints: [...inspection.entryPoints],
      overlappingFeatures: analysis.overlappingFeatures,
      inFlightCollisions: analysis.inFlightCollisions,
      slopFreeHits: analysis.slopFreeHits,
      walkingSkeletonRequired: mode === "greenfield",
      inspectedFileCount: inspection.inspectedFileCount,
    };
  }

  async function writeDraftArtifacts(
    record: DiscoveryBriefRecord,
    evaluation: ReturnType<typeof evaluateDiscoveryGateG1>,
    signal?: AbortSignal,
  ): Promise<void> {
    if (record.workspaceRoot === null) {
      return;
    }
    const files = [{
      relPath: record.briefRelPath ?? ".orchestrator/discovery/" + record.briefId + "/01-discovery-brief.md",
      content: renderDiscoveryBriefMarkdown(record, evaluation),
    }];
    if (record.touchesUi && record.sketchRelPath !== null) {
      files.push({
        relPath: record.sketchRelPath,
        content: renderHtmlScreenSketch({
          briefId: record.briefId,
          title: record.title,
          selectedOptionId: record.selectedOptionId,
          routeKind: record.routeKind,
          screens: record.screens,
          noGos: record.noGos,
        }),
      });
    }
    const writeResult = await callHost.writePmPlanningArtifacts({
      workspaceRoot: record.workspaceRoot,
      files,
    }, { hostId: record.hostId ?? "local", signal });
    if (!writeResult.ok) {
      throw new Error("Failed to write discovery planning artifacts: " + (writeResult.reasonCode ?? "unknown"));
    }
  }

  async function saveDiscoveryDraft(
    rawInput: Record<string, unknown> | DiscoveryBriefDraftInput,
    opts?: { signal?: AbortSignal },
  ): Promise<DiscoveryBriefRecord> {
    const stripped = stripBriefAuthorityFields(rawInput);
    if (stripped.strippedKeys.length > 0) {
      logger.warn("saveDiscoveryDraft", "Stripped hostile discovery brief authority fields", {
        strippedKeys: stripped.strippedKeys,
      });
    }
    const parsed = discoveryBriefDraftInputSchema.parse(stripped.sanitized);
    const briefId = parsed.briefId ?? "brief_" + randomUUID();
    const briefRelPath = ".orchestrator/discovery/" + briefId + "/01-discovery-brief.md";
    const sketchRelPath = parsed.touchesUi
      ? (parsed.sketchRelPath ?? ".orchestrator/discovery/" + briefId + "/sketch.html")
      : null;
    const core = briefCore({
      title: parsed.title,
      problemStatement: parsed.problemStatement,
      mode: parsed.mode,
      routeKind: parsed.routeKind,
      appetite: parsed.appetite,
      noGos: parsed.noGos,
      options: parsed.options,
      selectedOptionId: parsed.selectedOptionId,
      rollbackStrategy: parsed.rollbackStrategy,
      touchesUi: parsed.touchesUi,
      sketchRelPath,
      walkingSkeletonRequired: parsed.walkingSkeletonRequired,
      targetPaths: parsed.targetPaths,
    });
    const briefSha = computeDiscoveryBriefSha(core);
    const evaluation = evaluateDiscoveryGateG1({
      brief: core,
      sketchExistsOnDisk: parsed.touchesUi,
      ownerApproval: null,
      strippedAuthorityKeys: stripped.strippedKeys,
    });
    const nowMs = nowFn();
    const record: DiscoveryBriefRecord = {
      ...core,
      screens: parsed.screens,
      briefId,
      projectId: parsed.projectId,
      threadId: parsed.threadId ?? null,
      status: "awaiting_approval",
      briefSha,
      approvedBriefSha: null,
      handoffRunId: null,
      workspaceRoot: parsed.workspaceRoot ?? null,
      hostId: parsed.hostId ?? null,
      briefRelPath,
      createdAt: nowMs,
      updatedAt: nowMs,
    };

    await writeDraftArtifacts(record, evaluation, opts?.signal);
    const saved = pmSqliteRepo.saveBriefDraft(record);
    coreBridgeService.publishRealtime("graph-orchestrator", {
      kind: "brief-updated",
      briefId: saved.briefId,
      projectId: saved.projectId,
    });
    logger.info("saveDiscoveryDraft", "Discovery brief draft saved", {
      briefId: saved.briefId,
      briefSha: saved.briefSha,
      touchesUi: saved.touchesUi,
    });
    return saved;
  }

  async function persistSelectedOptionDraft(
    brief: DiscoveryBriefRecord,
    selectedOptionId: DiscoveryBriefRecord["selectedOptionId"],
    signal?: AbortSignal,
  ): Promise<DiscoveryBriefRecord> {
    if (selectedOptionId === brief.selectedOptionId || brief.status !== "awaiting_approval") {
      return brief;
    }
    const core = briefCore({ ...brief, selectedOptionId });
    const evaluation = evaluateDiscoveryGateG1({
      brief: core,
      sketchExistsOnDisk: brief.touchesUi,
      ownerApproval: null,
    });
    const updated: DiscoveryBriefRecord = {
      ...brief,
      ...core,
      status: "awaiting_approval",
      briefSha: evaluation.briefSha,
      approvedBriefSha: null,
      handoffRunId: null,
      updatedAt: nowFn(),
    };
    await writeDraftArtifacts(updated, evaluation, signal);
    return pmSqliteRepo.saveBriefDraft(updated);
  }

  async function requestAbcChoice(input: PmRequestAbcChoiceServiceInput): Promise<PmRequestAbcChoiceOutput> {
    const brief = pmSqliteRepo.getBrief(input.briefId);
    if (brief === null) {
      return {
        outcome: "not_found",
        selectedOptionId: null,
        brief: null,
        approval: null,
        cancelReason: null,
      };
    }

    const response = await coreBridgeService.requestUserInput({
      threadId: input.threadId,
      rendererId: "pm-discovery-choice",
      title: brief.title,
      payload: {
        briefId: brief.briefId,
        briefSha: brief.briefSha,
        appetite: brief.appetite,
        noGos: brief.noGos,
        options: brief.options,
        recommendedOptionId: brief.options.find((option) => option.recommended)?.id ?? brief.options[0]?.id ?? null,
      },
    }, { signal: input.signal });
    logger.info("requestAbcChoice", "A/B/C discovery choice settled", {
      briefId: brief.briefId,
      outcome: response.outcome,
    });

    if (response.outcome === "cancelled") {
      return {
        outcome: "cancelled",
        selectedOptionId: null,
        brief,
        approval: null,
        cancelReason: response.reason,
      };
    }

    const value = typeof response.value === "object" && response.value !== null
      ? response.value as Record<string, unknown>
      : {};
    const selectedParse = abcOptionIdSchema.safeParse(value["selectedOptionId"]);
    if (!selectedParse.success) {
      throw new Error("A/B/C discovery submission did not include a valid selectedOptionId.");
    }
    const selectedOptionId = selectedParse.data;
    if (value["approveG1"] === true) {
      const approvedBriefSha = typeof value["approvedBriefSha"] === "string"
        ? value["approvedBriefSha"] as string
        : brief.briefSha;
      const approval = await approveDiscoveryBrief({
        briefId: brief.briefId,
        selectedOptionId,
        approvedBriefSha,
        ...(brief.workspaceRoot === null ? {} : { workspaceRoot: brief.workspaceRoot }),
        ...(brief.hostId === null ? {} : { hostId: brief.hostId }),
        signal: input.signal,
      });
      return {
        outcome: "submitted",
        selectedOptionId,
        brief: approval.brief ?? brief,
        approval,
        cancelReason: null,
      };
    }

    const updatedBrief = await persistSelectedOptionDraft(brief, selectedOptionId, input.signal);
    return {
      outcome: "submitted",
      selectedOptionId,
      brief: updatedBrief,
      approval: null,
      cancelReason: null,
    };
  }

  async function inspectSketchExists(
    brief: DiscoveryBriefRecord,
    workspaceRoot: string | null,
    hostId: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!brief.touchesUi || brief.sketchRelPath === null || workspaceRoot === null) {
      return false;
    }
    try {
      return await callHost.checkArtifactExistsOnHost({
        workspaceRoot,
        relPath: brief.sketchRelPath,
      }, { hostId, signal });
    } catch (error) {
      logger.warn("approveDiscoveryBrief", "UI sketch existence check failed closed", {
        briefId: brief.briefId,
        code: errorCode(error),
      });
      return false;
    }
  }

  interface ApprovedArtifactsParams {
    brief: DiscoveryBriefRecord;
    evaluation: ReturnType<typeof evaluateDiscoveryGateG1>;
    workspaceRoot: string;
    hostId: string;
    runId: string;
    signal?: AbortSignal;
  }

  function writeApprovedArtifacts(params: ApprovedArtifactsParams): Promise<void> {
    return untilPagesAreWritten(() => writeApprovedArtifactsOnce(params));
  }

  async function writeApprovedArtifactsOnce(params: ApprovedArtifactsParams): Promise<void> {
    const inspection = await callHost.inspectRepoGrounding({
      workspaceRoot: params.workspaceRoot,
      maxFiles: 500,
      astGrepCandidates: [],
      disableAstGrep: true,
    }, { hostId: params.hostId, signal: params.signal });
    const existingEntries = parseInFlightMarkdown(inspection.inFlightMarkdown ?? "");
    const nextEntry: InFlightWorkEntry = {
      runId: params.runId,
      briefId: params.brief.briefId,
      title: params.brief.title,
      routeKind: params.brief.routeKind,
      claimedPaths: [...params.brief.targetPaths],
      updatedAt: nowFn(),
    };
    const inFlightEntries = [
      ...existingEntries.filter((entry) => entry.runId !== params.runId),
      nextEntry,
    ];
    const approvedBriefMarkdown = renderDiscoveryBriefMarkdown(params.brief, params.evaluation)
      .replace(/^gate_status: (?:passed|blocked)$/m, "gate_status: approved");
    const files = [{
      relPath: params.brief.briefRelPath ?? ".orchestrator/discovery/" + params.brief.briefId + "/01-discovery-brief.md",
      content: approvedBriefMarkdown,
    }, {
      relPath: ".orchestrator/wiki/IN-FLIGHT.md",
      content: renderInFlightMarkdown(inFlightEntries, {
        projectId: params.brief.projectId,
        nowMs: nowFn(),
      }),
    }];
    const writeResult = await callHost.writePmPlanningArtifacts({
      workspaceRoot: params.workspaceRoot,
      files: madeFrom(inspection, files),
    }, { hostId: params.hostId, signal: params.signal });
    if (!writeResult.ok) {
      throw writeProblem("approved discovery artifacts", writeResult.reasonCode);
    }
  }

  function tryIdempotentApproval(
    record: DiscoveryBriefRecord,
    approvedBriefSha: string,
  ): ApproveDiscoveryBriefOutput | null {
    if (
      record.status === "approved" &&
      record.handoffRunId !== null &&
      (record.approvedBriefSha === approvedBriefSha || record.briefSha === approvedBriefSha)
    ) {
      const detail = dagRunService.getRun(record.handoffRunId);
      return approvalSuccess(record, detail?.summary ?? null, record.handoffRunId);
    }
    return null;
  }

  async function approveDiscoveryBrief(input: PmApproveDiscoveryBriefServiceInput): Promise<ApproveDiscoveryBriefOutput> {
    const { signal, ...schemaPayload } = input;
    const parsed = approveDiscoveryBriefInputSchema.parse(schemaPayload);
    logger.debug("approveDiscoveryBrief", "Evaluating G1 discovery brief approval", {
      briefId: parsed.briefId,
      hasSelectedOption: parsed.selectedOptionId !== undefined,
    });
    const brief = pmSqliteRepo.getBrief(parsed.briefId);
    if (brief === null) {
      logger.warn("approveDiscoveryBrief", "Discovery brief not found", {
        briefId: parsed.briefId,
      });
      return approvalFailure("brief_not_found", ["brief_not_found"], null);
    }

    const preAwaitReplay = tryIdempotentApproval(brief, parsed.approvedBriefSha);
    if (preAwaitReplay !== null) {
      logger.info("approveDiscoveryBrief", "Returning idempotent G1 approval replay", {
        briefId: brief.briefId,
        handoffRunId: brief.handoffRunId,
      });
      return preAwaitReplay;
    }

    if (
      (brief.workspaceRoot !== null && parsed.workspaceRoot !== undefined && parsed.workspaceRoot !== brief.workspaceRoot) ||
      (brief.hostId !== null && parsed.hostId !== undefined && parsed.hostId !== brief.hostId)
    ) {
      logger.warn("approveDiscoveryBrief", "Discovery brief workspace binding mismatch", {
        briefId: brief.briefId,
      });
      return approvalFailure("workspace_binding_mismatch", ["workspace_binding_mismatch"], brief);
    }

    const effectiveWorkspaceRoot = brief.workspaceRoot ?? parsed.workspaceRoot ?? null;
    const effectiveHostId = brief.hostId ?? parsed.hostId ?? "local";
    const sketchExistsOnDisk = await inspectSketchExists(brief, effectiveWorkspaceRoot, effectiveHostId, signal);

    // Re-read synchronously after awaiting host I/O so concurrent approvals cannot create orphan DAG runs.
    const latestBrief = pmSqliteRepo.getBrief(parsed.briefId);
    if (latestBrief === null) {
      logger.warn("approveDiscoveryBrief", "Discovery brief removed during sketch check", {
        briefId: parsed.briefId,
      });
      return approvalFailure("brief_not_found", ["brief_not_found"], null);
    }
    const postAwaitReplay = tryIdempotentApproval(latestBrief, parsed.approvedBriefSha);
    if (postAwaitReplay !== null) {
      logger.info("approveDiscoveryBrief", "Concurrent G1 approval resolved via idempotent replay before run creation", {
        briefId: latestBrief.briefId,
        handoffRunId: latestBrief.handoffRunId,
      });
      return postAwaitReplay;
    }
    if (latestBrief.status === "approved" || latestBrief.briefSha !== brief.briefSha) {
      logger.warn("approveDiscoveryBrief", "Discovery brief changed concurrently before G1 handoff", {
        briefId: latestBrief.briefId,
        status: latestBrief.status,
      });
      return approvalFailure(
        "stale_or_mismatched_brief_sha",
        ["stale_or_mismatched_brief_sha"],
        latestBrief,
      );
    }

    let effectiveBrief = latestBrief;
    let ownerApprovalSha = parsed.approvedBriefSha;
    if (parsed.selectedOptionId !== undefined && parsed.selectedOptionId !== latestBrief.selectedOptionId) {
      if (parsed.approvedBriefSha !== latestBrief.briefSha) {
        return approvalFailure(
          "stale_or_mismatched_brief_sha",
          ["stale_or_mismatched_brief_sha"],
          latestBrief,
        );
      }
      effectiveBrief = { ...latestBrief, selectedOptionId: parsed.selectedOptionId };
      ownerApprovalSha = computeDiscoveryBriefSha(briefCore(effectiveBrief));
    }

    const evaluation = evaluateDiscoveryGateG1({
      brief: briefCore(effectiveBrief),
      sketchExistsOnDisk,
      ownerApproval: {
        approvedByOwner: true,
        approvedBriefSha: ownerApprovalSha,
      },
    });
    if (!evaluation.passed) {
      logger.info("approveDiscoveryBrief", "Discovery brief G1 gate blocked", {
        briefId: latestBrief.briefId,
        ok: false,
        handoffRunId: null,
        blockingReasons: evaluation.blockingReasons,
      });
      return approvalFailure("g1_gate_blocked", evaluation.blockingReasons, latestBrief);
    }

    const handoffRun = dagRunService.createRun(buildDagRunHandoffFromBrief(effectiveBrief));
    const updatedBrief: DiscoveryBriefRecord = {
      ...effectiveBrief,
      status: "approved",
      briefSha: evaluation.briefSha,
      approvedBriefSha: parsed.approvedBriefSha,
      handoffRunId: handoffRun.runId,
      updatedAt: nowFn(),
    };
    const handoffPersisted = pmSqliteRepo.recordApprovedBriefHandoff({
      briefId: latestBrief.briefId,
      expectedBriefSha: latestBrief.briefSha,
      handoffRunId: handoffRun.runId,
      claimedPaths: effectiveBrief.targetPaths,
      updatedBrief,
    });

    if (handoffPersisted.idempotentReplay) {
      const replayedBrief = handoffPersisted.brief ?? latestBrief;
      const replayedRunId = replayedBrief.handoffRunId;
      const replayedRun = replayedRunId === null ? null : dagRunService.getRun(replayedRunId)?.summary ?? null;
      return approvalSuccess(replayedBrief, replayedRun, replayedRunId ?? handoffRun.runId);
    }
    if (!handoffPersisted.applied || handoffPersisted.brief === null) {
      const reasonCode = handoffPersisted.reasonCode ?? "handoff_persistence_failed";
      return approvalFailure(reasonCode, [reasonCode], handoffPersisted.brief ?? latestBrief);
    }

    const persistedBrief = handoffPersisted.brief;
    if (effectiveWorkspaceRoot !== null) {
      await writeApprovedArtifacts({
        brief: persistedBrief,
        evaluation,
        workspaceRoot: effectiveWorkspaceRoot,
        hostId: effectiveHostId,
        runId: handoffRun.runId,
        signal,
      });
    }

    coreBridgeService.publishRealtime("graph-orchestrator", {
      kind: "g1-approved",
      briefId: latestBrief.briefId,
      runId: handoffRun.runId,
      projectId: latestBrief.projectId,
    });
    logger.info("approveDiscoveryBrief", "Discovery brief G1 approval evaluated", {
      briefId: latestBrief.briefId,
      ok: true,
      handoffRunId: handoffRun.runId,
      blockingReasons: [],
    });
    return approvalSuccess(persistedBrief, handoffRun, handoffRun.runId);
  }

  function listDiscoveryBriefs(filter?: { projectId?: string; status?: DiscoveryBriefStatus }): DiscoveryBriefRecord[] {
    return pmSqliteRepo.listBriefs(filter);
  }

  function countPendingDecisions(): number {
    return pmSqliteRepo.countPendingDecisions();
  }

  return {
    getWorldModel,
    getProjectPassport,
    onboardProject,
    saveIdeaOrMilestone,
    groundProject,
    saveDiscoveryDraft,
    requestAbcChoice,
    approveDiscoveryBrief,
    listDiscoveryBriefs,
    countPendingDecisions,
  };
}
