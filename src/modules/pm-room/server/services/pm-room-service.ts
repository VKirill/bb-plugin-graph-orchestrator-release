import type { InspectCarefulPathsHostInput, InspectCarefulPathsHostOutput } from "@/src/contracts/careful-places-schemas";
import { OWN_CHECKS_FILE } from "@/src/contracts/project-checks-schemas";
import { ARCHITECTURE_RULES_FILE, type ArchitectureDecision, type CheckArchitectureHostInput, type CheckArchitectureHostOutput } from "@/src/contracts/architecture-schemas";
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import {
  FOR_OWNER_FILE,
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
  pmNoteOnProjectCardInputSchema,
  pmPutSetupStepAsideInputSchema,
  pmRequestAbcChoiceInputSchema,
  pmSaveIdeaOrMilestoneInputSchema,
  setupStepIdSchema,
  type ApproveDiscoveryBriefInput,
  type ApproveDiscoveryBriefOutput,
  type DiscoveryBriefCore,
  type DiscoveryBriefDraftInput,
  type DiscoveryBriefRecord,
  type DiscoveryBriefStatus,
  type GroundingReport,
  type InspectRepoGroundingHostOutput,
  type PmGetProjectPassportOutput,
  type ProjectReadiness,
  type PmOnboardProjectInput,
  type PmOnboardProjectOutput,
  type PmPlanningArtifactFileInput,
  type ForOwner,
  type PmChangeProjectCardInput,
  type PmChangeProjectCardOutput,
  type PmNoteOnProjectCardOutput,
  type PmPutSetupStepAsideOutput,
  type PmRequestAbcChoiceOutput,
  type PmSaveIdeaOrMilestoneOutput,
  type SetupStepId,
  type WorldModelSnapshot,
} from "@/src/contracts/pm-schemas";
import { type ConnectedSection, MOST_FOLDERS_AT_ONCE, type Section, type SectionOrProject } from "@/src/contracts/section-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import type { MemoryHubService } from "@/src/modules/memory-hub/server";
import {
  ONBOARDING_WIKI_PATHS,
  addInFlightEntry,
  describeAgentsFile,
  analyzeBrownfieldGrounding,
  appendIdeaMarkdown,
  appendRoadmapMilestoneMarkdown,
  buildDefaultProjectRulesMarkdown,
  buildProjectPassport,
  isShelfOfProjects,
  computeDiscoveryBriefSha,
  coveredPlaces,
  decisionRecordCount,
  describeGrounding,
  evaluateDiscoveryGateG1,
  generateOnboardingArtifacts,
  isWritten,
  linksStructure,
  carefulPathsFromTop,
  languagesOf,
  ownCarefulPaths,
  parseAdrSummary,
  parseIdeasList,
  parseProductMapMarkdown,
  parseRoadmapMilestones,
  refuseDraftChange,
  renderDiscoveryBriefMarkdown,
  renderHtmlScreenSketch,
  compareWithKeptPage,
  noGosAsWritten,
  secretIn,
  resolveProjectMode,
  slipsIn,
  stripBriefAuthorityFields,
  type DiscoveryBriefSnapshot,
  type HeldInspection,
  type InFlightWorkEntry,
  notesOnlyAbove,
  notesThatHold,
  placesOfNotes,
  USUAL_PLACES,
} from "@/src/modules/pm-room";
import { redactForProject } from "@/src/shared/redaction";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { comparableWords } from "@/src/shared/comparable-words";
import { wordingsOfRule } from "@/src/shared/owner-rules";
import { comparableFolder, keyOfSection, sectionFrom, sectionsAround, topAbove } from "@/src/shared/sections";
import type { CodeIntelRepo } from "../repositories/code-intel-repo";
import type { PmHostCaller } from "../repositories/pm-host-client-repo";
import type { PmSqliteRepo } from "../repositories/pm-sqlite-repo";
import type { ProjectCard } from "@/src/contracts/project-card-schemas";
import type { CardPlace, FromChats, ProjectCardService } from "./project-card-service";
import { resolveProjectPlace, type FoundPlace, type NamedPlace, type ProjectPlace } from "./project-place";
import type { SettingsService } from "./settings-service";

const RULES_PAGE = ".orchestrator/wiki/RULES.md";
const NOT_DECIDED_YET: ArchitectureDecision = { choice: "-", because: "-", cost: "-", rejected: ["-"], reconsiderWhen: "-" };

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

/** A folder with no code yet has nothing a check could look at. */
function holdsCode(inspection: InspectRepoGroundingHostOutput): boolean {
  return inspection.hasSourceFiles && (inspection.detectedStacks.length > 0 || resolveProjectMode(inspection) === "brownfield");
}

/** Names for each page the text it was made from, so that the host does not replace a newer one. */
function madeFrom(
  inspection: InspectRepoGroundingHostOutput,
  files: readonly PmPlanningArtifactFileInput[],
): PmPlanningArtifactFileInput[] {
  const seen = new Map<string, string | null>([
    [ONBOARDING_WIKI_PATHS.productMap, inspection.productMapMarkdown ?? null],
    [ONBOARDING_WIKI_PATHS.architecture, inspection.architectureMarkdown ?? null],
    [ONBOARDING_WIKI_PATHS.roadmap, inspection.roadmapMarkdown ?? null],
    [ONBOARDING_WIKI_PATHS.ideas, inspection.ideasMarkdown ?? null],
    [ONBOARDING_WIKI_PATHS.inFlight, inspection.inFlightMarkdown ?? null],
    [RULES_PAGE, inspection.rulesMarkdown ?? null],
    [ARCHITECTURE_RULES_FILE, inspection.architectureRulesText],
  ]);
  return files.map((file) => {
    if (file.basedOn !== undefined) return file;
    // Setup writes a new decision record only where none is.
    const basedOn = file.relPath.startsWith(ONBOARDING_WIKI_PATHS.decisionsDir + "/") ? null : seen.get(file.relPath);
    return basedOn === undefined ? file : { ...file, basedOn };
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

export type PmPutSetupStepAsideServiceInput = z.input<typeof pmPutSetupStepAsideInputSchema> & {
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
  coreBridgeService: CoreBridgeService;
  projectCardService: ProjectCardService;
  callHost: PmHostCaller;
  /** Compares the code of a project with the rules of its architecture, on its machine. */
  checkArchitecture: (input: CheckArchitectureHostInput, options: { hostId: string; timeoutMs: number }) => Promise<CheckArchitectureHostOutput>;
  /** Says which files of a project a careful path covers, on its machine. */
  inspectCarefulPaths: (input: InspectCarefulPathsHostInput, options: { hostId: string; timeoutMs: number }) => Promise<InspectCarefulPathsHostOutput>;
  /**
   * Whether an approved brief was handed to an autonomous run. Its row in the DAG engine then never ends by itself; the
   * files of the run count, for as long as it is at work.
   */
  isAutonomousRun?: (runId: string) => boolean;
  /** A run is being prepared on the machine and not stored yet. */
  isRunStarting?: (runId: string) => boolean;
  /** Which checks run here by themselves. Without an answer the passport says nothing about them. */
  readReadiness?: (place: { workspaceRoot: string; hostId: string; signal?: AbortSignal | undefined }) => Promise<ProjectReadiness>;
  /** Files of runs at work outside the DAG engine, for the collision warning. */
  listLiveRunFiles?: (section: SectionOrProject) => readonly { runId: string; nodeId: string; ownsPaths: readonly string[] }[];
  logger?: StructuredLogger;
  nowFn?: () => number;
}

export interface PmRoomService {
  /** The section a chat, an environment or a folder belongs to. Throws while its machine is silent: nobody else knows. */
  findSection(input: NamedPlace & { projectId: string }): Promise<SectionOrProject>;
  /** The sections BB shows in a project that are set up. Those of a silent machine are missing: nobody can say it of them. */
  listConnectedSections(input: { projectId: string; signal?: AbortSignal }): Promise<ConnectedSection[]>;
  getWorldModel(input: PmGetWorldModelServiceInput): Promise<WorldModelSnapshot>;
  getProjectPassport(input: PmGetProjectPassportServiceInput): Promise<PmGetProjectPassportOutput>;
  onboardProject(input: PmOnboardProjectServiceInput): Promise<PmOnboardProjectOutput>;
  saveIdeaOrMilestone(input: PmSaveIdeaOrMilestoneServiceInput): Promise<PmSaveIdeaOrMilestoneOutput>;
  /** The owner corrects the card of the project on the screen. */
  changeProjectCard(input: PmChangeProjectCardInput & { signal?: AbortSignal }): Promise<PmChangeProjectCardOutput>;
  /**
   * An agent brings what it found or heard. What holds of it is decided by the words of the owner, which the program looks
   * up in `saidIn`, the chat of the agent itself, whichever place the call names.
   */
  noteOnProjectCard(input: z.input<typeof pmNoteOnProjectCardInputSchema> & { saidIn: string | undefined; signal?: AbortSignal }): Promise<PmNoteOnProjectCardOutput>;
  /** The card for what was said in a chat, and what names it among all cards. Null when nobody can say which project the chat is about. */
  cardOfChat(chat: { projectId: string; threadId: string; signal?: AbortSignal | undefined }): Promise<{ key: string; workspaceRoot: string; hostId: string; card: ProjectCard } | null>;
  /** What was read out of the chats of a project afterwards. Answers how much of it is new. */
  proposeForCard(input: { projectId: string; workspaceRoot: string; hostId: string; found: FromChats; signal?: AbortSignal }): Promise<number>;
  /** Notes that the owner does without a step of the setup in this project, or wants it again. */
  putSetupStepAside(input: PmPutSetupStepAsideServiceInput): Promise<PmPutSetupStepAsideOutput>;
  groundProject(input: PmGroundProjectServiceInput): Promise<GroundingReport>;
  saveDiscoveryDraft(
    rawInput: Record<string, unknown> | DiscoveryBriefDraftInput,
    /** `askedIn` is the chat of the agent. A draft that belongs to a chat already stays there. */
    opts?: { signal?: AbortSignal; askedIn?: string },
  ): Promise<DiscoveryBriefRecord>;
  requestAbcChoice(input: PmRequestAbcChoiceServiceInput): Promise<PmRequestAbcChoiceOutput>;
  approveDiscoveryBrief(input: PmApproveDiscoveryBriefServiceInput): Promise<ApproveDiscoveryBriefOutput>;
  listDiscoveryBriefs(filter?: { projectId?: string; status?: DiscoveryBriefStatus }): DiscoveryBriefRecord[];
  countPendingDecisions(): number;
}

/** A brief that was approved always has its run. */
type ApprovedBrief = DiscoveryBriefRecord & { handoffRunId: string };

type InspectedPlace =
  | (FoundPlace & { inspection: InspectRepoGroundingHostOutput })
  | { found: false; problem: string };

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

/** The files of a brief are named by its ID alone, so a draft cannot point one of them at a page of somebody else. */
function briefFiles(briefId: string): { brief: string; sketch: string } {
  const folder = ".orchestrator/discovery/" + briefId;
  return { brief: folder + "/01-discovery-brief.md", sketch: folder + "/sketch.html" };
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
    directiveText: null,
  };
}

function approvalSuccess(
  brief: DiscoveryBriefRecord,
  runId: string,
): ApproveDiscoveryBriefOutput {
  return {
    ok: true,
    reasonCode: null,
    blockingReasons: [],
    brief,
    directiveText: directiveText(runId, brief.briefId),
  };
}

function snapshotFromInspection(params: {
  projectId: string;
  hostId: string | null;
  inspection: HeldInspection;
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
    ...(record.ownerWords === undefined ? {} : { ownerWords: record.ownerWords }),
  };
}

function briefSnapshot(record: DiscoveryBriefSnapshot): DiscoveryBriefSnapshot {
  const { screens, projectId, workspaceRoot, hostId } = record;
  return { ...briefCore(record), screens, projectId, workspaceRoot, hostId };
}

export function createPmRoomService(options: PmRoomServiceOptions): PmRoomService {
  const logger = options.logger ?? createLogger("PmRoomService");
  const nowFn = options.nowFn ?? (() => Date.now());
  const pmSqliteRepo = options.pmSqliteRepo;
  const settingsService = options.settingsService;
  const codeIntelRepo = options.codeIntelRepo;
  const memoryHubService = options.memoryHubService;
  const coreBridgeService = options.coreBridgeService;
  const { callHost, checkArchitecture, inspectCarefulPaths, projectCardService } = options;
  const placeOf = (named: NamedPlace) => resolveProjectPlace(coreBridgeService, named);

  /** Looks at the project where it lives. A folder that cannot be read is no empty project. */
  async function inspectPlace(
    place: ProjectPlace,
    signal: AbortSignal | undefined,
    looks: { astGrep: boolean } = { astGrep: false },
  ): Promise<InspectedPlace> {
    if (!place.found) {
      return place;
    }
    const inspection = await callHost.inspectRepoGrounding({
      workspaceRoot: place.workspaceRoot,
      maxFiles: 500,
      astGrepCandidates: [],
      disableAstGrep: !looks.astGrep,
    }, { hostId: place.hostId, signal });
    return inspection.unavailable === undefined
      ? { ...place, inspection }
      : { found: false, problem: inspection.unavailable };
  }

  /** What is written for one project must not lie above several: there it would hold for all of them. */
  async function inspectToWrite(place: ProjectPlace, signal: AbortSignal | undefined): Promise<InspectedPlace> {
    const target = await inspectPlace(place, signal);
    if (!target.found) return target;
    const projects = target.inspection.repositoriesInside;
    return !isShelfOfProjects(projects) ? target : {
      found: false,
      problem: target.workspaceRoot + " is no project: it holds several repositories (" + projects.join(", ") + "). Nothing was written. " +
        "Each of them has a setup of its own. Work from a chat of its section, or name its folder and machine.",
    };
  }

  const sectionOf = (projectId: string, place: InspectedPlace): SectionOrProject =>
    place.found ? sectionFrom(projectId, place.hostId, place.inspection.section) : sectionFrom(projectId, null, null);

  async function findSection({ projectId, ...named }: NamedPlace & { projectId: string }): Promise<SectionOrProject> {
    const place = await placeOf({ projectId, ...named });
    if (!place.found) return sectionFrom(projectId, null, null);
    const { sections } = await callHost.locateSections(
      { folders: [place.workspaceRoot] }, { hostId: place.hostId, ...(named.signal === undefined ? {} : { signal: named.signal }) });
    return sectionFrom(projectId, place.hostId, sections[0] ?? null);
  }

  async function listConnectedSections({ projectId, signal }: { projectId: string; signal?: AbortSignal }): Promise<ConnectedSection[]> {
    const sections = await coreBridgeService.listSections({ projectId, ...(signal === undefined ? {} : { signal }) });
    const connected = await Promise.all([...new Set(sections.map(({ hostId }) => hostId))].map(async (hostId) => {
      const here = sections.filter((section) => section.hostId === hostId).slice(0, MOST_FOLDERS_AT_ONCE);
      try {
        const answer = await callHost.findConnected({ folders: here.map(({ folder }) => folder) }, { hostId, ...(signal === undefined ? {} : { signal }) });
        return here.filter(({ folder }) => answer.connected.includes(folder));
      } catch (error) {
        logger.warn("listConnectedSections", "A machine did not say which of its sections are set up", { projectId, hostId, error: errorCode(error) });
        return [];
      }
    }));
    return connected.flat().sort((left, right) => left.name.localeCompare(right.name, "ru"));
  }

  async function getWorldModel(input: PmGetWorldModelServiceInput): Promise<WorldModelSnapshot> {
    const { projectId, signal } = input;
    const place = await inspectPlace(await placeOf(input), signal);
    const settings = await settingsService.getSettings(sectionOf(projectId, place));
    if (!place.found) {
      logger.info("getWorldModel", "The project could not be read", { projectId, problem: place.problem });
      return {
        projectId,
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
    return snapshotFromInspection({
      projectId,
      hostId: place.hostId,
      inspection: notesThatHold(place.inspection),
      slopFreeZonePatterns: settings.slopFreeZones,
      nowMs: nowFn(),
    });
  }

  /**
   * New lines go where the goal of the project is written: for a folder inside a repository that may be the top of it. What
   * the folder itself has is read too, also after the repository around it was set up.
   */
  function cardPlaceOf(section: SectionOrProject, inspection: HeldInspection): CardPlace {
    const { productSummary, noGos, wikiPaths } = buildProjectPassport({ projectId: section.projectId, inspection });
    const kept = sectionsAround(section);
    return {
      keptAt: inspection.origin.goal === "" ? kept : [...kept].reverse(),
      notes: { forOwner: inspection.forOwnerBesideGoal, productSummary, noGos, file: wikiPaths.productMap },
    };
  }

  async function cardToChange(named: NamedPlace & { projectId: string }): Promise<{ ok: true; place: CardPlace } | { ok: false; message: string }> {
    const { threadId, workspaceRoot, environmentId, sectionFolderId, signal } = named;
    if (threadId && !workspaceRoot && !environmentId && !sectionFolderId) {
      const chat = await coreBridgeService.resolveThreadWorkspace({ threadId, ...(signal === undefined ? {} : { signal }) });
      // Elsewhere the folder that was set up last is taken then. What an owner said about one project must not land in another.
      if (chat.environmentId === null && chat.isUnanswered !== true) return { ok: false, message: "This chat works in no folder, so nobody can say which project is meant. Name workspaceRoot and hostId." };
    }
    const target = await inspectToWrite(await placeOf(named), named.signal);
    if (!target.found) return { ok: false, message: target.problem };
    const place = cardPlaceOf(sectionOf(named.projectId, target), notesThatHold(target.inspection));
    return place.keptAt.length > 0 ? { ok: true, place }
      : { ok: false, message: "The machine does not say which section this folder belongs to, so there is no card to write on." };
  }

  const cardChanged = (projectId: string): void => coreBridgeService.publishRealtime("graph-orchestrator", { kind: "project-card-changed", projectId });

  async function changeProjectCard({ change, ...named }: PmChangeProjectCardInput & { signal?: AbortSignal }): Promise<PmChangeProjectCardOutput> {
    const target = await cardToChange(named);
    if (!target.ok) return { ok: false, reasonCode: "no_folder", message: target.message };
    const result = projectCardService.change(target.place, change);
    if (result.ok) cardChanged(named.projectId);
    return result;
  }

  async function noteOnProjectCard({ signal, saidIn, ...input }: Parameters<PmRoomService["noteOnProjectCard"]>[0]): Promise<PmNoteOnProjectCardOutput> {
    const { about, links, rules, takeBack, ...named } = pmNoteOnProjectCardInputSchema.parse(input);
    const target = await cardToChange({ ...named, signal });
    if (!target.ok) return { noted: [], proposed: [], notNoted: [{ what: "everything", reasonCode: "no_folder", message: target.message }], card: null };
    const result = await projectCardService.note(target.place, { about, links, rules, takeBack }, { threadId: saidIn, signal });
    if (result.noted.length + result.proposed.length > 0) cardChanged(named.projectId);
    return result;
  }

  async function proposeForCard({ found, ...named }: Parameters<PmRoomService["proposeForCard"]>[0]): Promise<number> {
    const target = await cardToChange(named);
    const count = target.ok ? projectCardService.proposeFromChats(target.place, found) : 0;
    if (count > 0) cardChanged(named.projectId);
    return count;
  }

  async function cardOfChat({ projectId, threadId, signal }: Parameters<PmRoomService["cardOfChat"]>[0]): Promise<Awaited<ReturnType<PmRoomService["cardOfChat"]>>> {
    // Only the folder of the chat itself. The one that was set up last would be a guess, and nobody is there to notice it.
    const { workspacePath, hostId } = await coreBridgeService.resolveThreadWorkspace({ threadId, ...(signal === undefined ? {} : { signal }) });
    if (workspacePath === null || hostId === null) return null;
    const target = await inspectPlace({ found: true, workspaceRoot: workspacePath, hostId }, signal);
    if (!target.found || isShelfOfProjects(target.inspection.repositoriesInside)) return null;
    const inspection = notesThatHold(target.inspection);
    const place = cardPlaceOf(sectionOf(projectId, target), inspection);
    const [first] = place.keptAt;
    return first === undefined || inspection.productMapMarkdown === null ? null : { key: keyOfSection(first), workspaceRoot: workspacePath, hostId, card: projectCardService.read(place) };
  }

  const asideKey = (section: Section): string => "setup-aside:section:v1:" + keyOfSection(section);

  async function setupAsideOf(section: SectionOrProject): Promise<SetupStepId[]> {
    const stored = section.folder === null ? null : await coreBridgeService.kvGet<unknown>(asideKey(section));
    // One that a newer version knows must not cost the others.
    return (Array.isArray(stored) ? stored : []).flatMap((id) => { const step = setupStepIdSchema.safeParse(id); return step.success ? [step.data] : []; });
  }

  async function putSetupStepAside(input: PmPutSetupStepAsideServiceInput): Promise<PmPutSetupStepAsideOutput> {
    const { signal, ...schemaPayload } = input;
    const { step, isAside, ...named } = pmPutSetupStepAsideInputSchema.parse(schemaPayload);
    const target = await inspectToWrite(await placeOf({ ...named, signal }), signal);
    if (!target.found) throw new Error("Cannot change the steps of the setup. " + target.problem);
    const section = sectionOf(named.projectId, target);
    if (section.folder === null) throw new Error("Cannot change the steps of the setup: the machine does not say which section this folder belongs to.");
    if (step === "checks" && isAside && holdsCode(target.inspection)) {
      throw new Error("Cannot put the checks aside: this project holds code, and a run can only be relied on when a program checks every change. " +
        "Name a command in " + OWN_CHECKS_FILE + " or add a script for it to the project.");
    }
    const others = (await setupAsideOf(section)).filter((id) => id !== step);
    const setupAside = isAside ? [...others, step] : others;
    await coreBridgeService.kvSet(asideKey(section), setupAside);
    coreBridgeService.publishRealtime("graph-orchestrator", { kind: "setup-step-changed", projectId: named.projectId });
    return { setupAside };
  }

  /** What the settings say about this folder. Of the careful places marked at the top of its repository only those that have files here. */
  async function settingsForPassport(
    section: SectionOrProject, workspaceRoot: string, hostId: string,
  ): Promise<Pick<PmGetProjectPassportOutput, "carefulPaths" | "carefulAbove" | "languages">> {
    return { ...await carefulPathsOf(section, workspaceRoot, hostId), languages: languagesOf(await settingsService.getSettings(section)) };
  }

  async function carefulPathsOf(
    section: SectionOrProject, workspaceRoot: string, hostId: string,
  ): Promise<Pick<PmGetProjectPassportOutput, "carefulPaths" | "carefulAbove">> {
    const common = (await settingsService.getCommonSettings()).slopFreeZones;
    const carefulPaths = ownCarefulPaths(common, await settingsService.getProjectSettings(section));
    const above = topAbove(section);
    const fromTop = above === null ? [] : carefulPathsFromTop(above.way, common, await settingsService.getProjectSettings(above.top))
      .filter((path) => !carefulPaths.includes(path));
    if (above === null || fromTop.length === 0) return { carefulPaths, carefulAbove: null };
    const covered = await inspectCarefulPaths({ workspacePath: workspaceRoot, paths: fromTop }, { hostId, timeoutMs: 30_000 }).catch((error: unknown) => {
      logger.warn("carefulPaths", "Nobody could say which careful places of the repository lie in this folder", { workspaceRoot, error: errorCode(error) });
      return [];
    });
    const paths = covered.flatMap(({ path, fileCount }) => fileCount === 0 ? [] : [path]);
    return { carefulPaths, carefulAbove: paths.length === 0 ? null : { folder: above.top.folder, paths } };
  }

  /** Looks at the careful places of a setup. `keep` marks them in the section; before that nothing changes. */
  async function prepareCarefulPlaces(
    places: PmOnboardProjectInput["carefulPlaces"], section: SectionOrProject, workspaceRoot: string, hostId: string,
  ): Promise<{ covered: PmOnboardProjectOutput["carefulPlaces"]; notKept: string[]; keep: () => Promise<void> }> {
    if (places === undefined) return { covered: [], notKept: [], keep: async () => undefined };
    const paths = [...new Set(places.flatMap((place) => place.paths))];
    const covered = coveredPlaces(places, await inspectCarefulPaths({ workspacePath: workspaceRoot, paths }, { hostId, timeoutMs: 70_000 }));
    const slips = slipsIn(covered);
    if (slips !== null) throw new Error(slips);
    if (section.folder === null) return { covered, notKept: ["carefulPlaces: not kept, because the machine did not say whose folder this is"], keep: async () => undefined };
    return { covered, notKept: [], keep: async () => { await settingsService.updateProjectSettings({ section, carefulPaths: paths }); } };
  }

  async function readinessAt(workspaceRoot: string, hostId: string, signal: AbortSignal | undefined): Promise<ProjectReadiness | null> {
    return await options.readReadiness?.({ workspaceRoot, hostId, signal }).catch((error: unknown) => {
      logger.warn("readiness", "The checks of the project could not be read", { workspaceRoot, error: error instanceof Error ? error.message : String(error) });
      return null;
    }) ?? null;
  }

  function disconnectedProjectPassport(projectId: string, problem: string): PmGetProjectPassportOutput {
    return {
      ...buildProjectPassport({ projectId, connected: false, mode: "unknown", workspaceRoot: null, hostId: null }),
      problem,
    };
  }

  async function getProjectPassport(input: PmGetProjectPassportServiceInput): Promise<PmGetProjectPassportOutput> {
    const { signal, ...schemaPayload } = input;
    const { projectId, ...named } = pmGetProjectPassportInputSchema.parse(schemaPayload);
    const target = await placeOf({ projectId, ...named, signal });
    const place = await inspectPlace(target, signal).catch((error: unknown): InspectedPlace => ({
      found: false,
      problem: "The machine of the project did not answer: " + (error instanceof Error ? error.message : String(error)),
    }));
    if (!place.found) {
      logger.warn("getProjectPassport", "The project could not be read", { projectId, problem: place.problem });
      return disconnectedProjectPassport(projectId, place.problem);
    }
    const inspection = notesThatHold(place.inspection);
    const section = sectionOf(projectId, place);
    const [readiness, settings, setupAside] = await Promise.all([
      readinessAt(place.workspaceRoot, place.hostId, signal), settingsForPassport(section, place.workspaceRoot, place.hostId), setupAsideOf(section),
    ]);
    return buildProjectPassport({
      projectId,
      connected: true,
      mode: resolveProjectMode(inspection),
      workspaceRoot: inspection.canonicalWorkspaceRoot,
      hostId: place.hostId,
      inspection,
      readiness, ...settings, setupAside,
      card: isShelfOfProjects(inspection.repositoriesInside) ? null : projectCardService.read(cardPlaceOf(section, inspection)),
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
    const firstLook: { rulesText?: string | null } = {};
    return untilPagesAreWritten(() => onboardOnce(input, firstLook));
  }

  async function onboardOnce(input: PmOnboardProjectServiceInput, firstLook: { rulesText?: string | null }): Promise<PmOnboardProjectOutput> {
    const { signal, ...schemaPayload } = input;
    const parsed = pmOnboardProjectInputSchema.parse(schemaPayload);
    const target = await inspectToWrite(await placeOf({ ...parsed, signal }), signal);
    if (!target.found) {
      throw new Error("Cannot onboard the project. " + target.problem);
    }
    const { hostId, inspection } = target;
    const notesAbove = notesOnlyAbove(inspection);
    if (notesAbove !== null && !parsed.preview && parsed.ownNotes !== true) {
      throw new Error("The notes in " + notesAbove + " hold in " + target.workspaceRoot + " already: it lies inside that repository. Nothing was written. " +
        "Work on those notes with that folder as workspaceRoot, and name the paths of carefulPlaces from there: they count in this folder too. Only when the owner wants this folder to have a goal, rules and a layout of its own, call again with ownNotes: true.");
    }
    const mode = resolveProjectMode(inspection);
    const ownSection = sectionFrom(parsed.projectId, hostId, inspection.section);
    // An agent carries the No-Gos of the notes over with every step of a setup. Only the owner brings back what they took off.
    const nothingKnown = { forOwner: null, productSummary: "", noGos: [], file: ONBOARDING_WIKI_PATHS.productMap };
    const takenOff = projectCardService.takenOffBefore({ keptAt: sectionsAround(ownSection), notes: nothingKnown }, parsed.noGos ?? []);
    const noGos = parsed.noGos?.filter((noGo) => !takenOff.includes(noGo));
    const artifacts = generateOnboardingArtifacts({
      projectId: parsed.projectId,
      ...(parsed.productTitle === undefined ? {} : { productTitle: parsed.productTitle }),
      primaryGoal: parsed.primaryGoal,
      mode,
      detectedStacks: inspection.detectedStacks,
      entryPoints: inspection.entryPoints,
      // Only a preview may lack it, and it has to name the files the decision will bring.
      ...(parsed.architecture === undefined ? {} : { architectureDecision: parsed.architecture.decision ?? NOT_DECIDED_YET }),
      ...(noGos === undefined ? {} : { noGos: noGosAsWritten(noGos, inspection.productMapMarkdown) }),
      importAiFactory: parsed.importAiFactory,
      ...(parsed.initialMilestones === undefined ? {} : { initialMilestones: parsed.initialMilestones }),
      inspection,
      nowMs: nowFn(),
    });
    const rulesFile =
      isWritten(inspection.rulesMarkdown) || inspection.aiFactoryRules.length > 0
        ? []
        : [{
            relPath: RULES_PAGE,
            content: buildDefaultProjectRulesMarkdown({
              productTitle: parsed.productTitle ?? parsed.projectId,
              detectedStacks: inspection.detectedStacks,
            }),
          }];
    // A second setup must not undo what people and agents corrected since the first one.
    const kept = new Set([
      ...(isWritten(inspection.productMapMarkdown) ? [ONBOARDING_WIKI_PATHS.productMap as string] : []),
      ...(isWritten(inspection.architectureMarkdown) ? [ONBOARDING_WIKI_PATHS.architecture] : []),
      ...(artifacts.roadmapKept ? [ONBOARDING_WIKI_PATHS.roadmap] : []),
      ...(isWritten(inspection.ideasMarkdown) ? [ONBOARDING_WIKI_PATHS.ideas] : []),
    ]);
    // The pages are made anew from what lies there now. The rules come whole from the caller, who has not seen the new ones.
    if (firstLook.rulesText === undefined) firstLook.rulesText = inspection.architectureRulesText;
    if (parsed.architecture !== undefined && firstLook.rulesText !== inspection.architectureRulesText) {
      throw new Error(ARCHITECTURE_RULES_FILE + " changed during the setup, and nothing was written. Read it, put both together and call again.");
    }
    // The words for the owner are shown instead of the page agents read, so they may neither promise nor hide anything.
    const { notOnPage, noGosNotInRequest: othersOnPage } = compareWithKeptPage(
      { primaryGoal: parsed.primaryGoal, noGos: noGosAsWritten(noGos ?? [], inspection.productMapMarkdown) }, kept.has(ONBOARDING_WIKI_PATHS.productMap) ? inspection.productMapMarkdown : null);
    const offTheCard = new Set([...takenOff.map(({ text, forAgents }) => ({ text, detail: forAgents })), ...projectCardService.rulesKept(sectionsAround(ownSection)).takenBack].flatMap(wordingsOfRule));
    const noGosNotInRequest = othersOnPage.filter((noGo) => !offTheCard.has(comparableWords(noGo)));
    const isPageAsAsked = notOnPage.length === 0 && noGosNotInRequest.length === 0;
    const forOwner: ForOwner | undefined = isPageAsAsked && parsed.forOwner !== undefined ? { ...parsed.forOwner, noGos: noGos ?? [] } : undefined;
    const slip = secretIn([
      parsed.primaryGoal, ...(parsed.noGos ?? []).flatMap(({ text, forAgents }) => [text, forAgents]), ...Object.values(parsed.forOwner ?? {}),
      ...(parsed.checks?.checks ?? []).map(({ command }) => command.join(" ")),
    ]);
    if (slip !== null) throw new Error("Nothing was written: this text holds a password or a key. Name it instead of writing it: " + slip);
    const places = inspection.aiFactoryConfig?.paths ?? USUAL_PLACES;
    const notesForCard = {
      forOwner: forOwner ?? inspection.forOwner, productSummary: parsed.primaryGoal, file: ONBOARDING_WIKI_PATHS.productMap,
      noGos: parseProductMapMarkdown(kept.has(ONBOARDING_WIKI_PATHS.productMap) ? inspection.productMapMarkdown ?? "" : artifacts.productMapMarkdown).noGos,
    };
    if (ownSection.folder !== null && !projectCardService.hasRoomFor({ keptAt: [ownSection], notes: notesForCard }, noGos ?? [])) {
      throw new Error("Nothing was written: beside the rules the owner has made these noGos are more than every agent can be given. Say them shorter, or join those that belong together.");
    }
    const agentsFileIn = (workspaceRoot: string) => callHost.inspectProjectRules({ workspaceRoot }, { hostId, signal }).catch((error: unknown) => {
      logger.warn("onboardProject", "AGENTS.md could not be inspected", {
        projectId: parsed.projectId, error: error instanceof Error ? error.message : String(error),
      });
      return null;
    });
    const ownAgentsFile = await agentsFileIn(target.workspaceRoot);
    // The one at the top of the repository holds here too, so a missing one is no gap.
    const agentsFileAbove = inspection.above !== null && ownAgentsFile?.ok === true && !ownAgentsFile.exists ? await agentsFileIn(inspection.above.folder) : null;
    const agentsFile = agentsFileAbove?.exists === true
      ? describeAgentsFile(agentsFileAbove, inspection.above!.folder) : describeAgentsFile(ownAgentsFile);
    const architecture = parsed.architecture === undefined ? null
      : await checkArchitecture({ workspacePath: target.workspaceRoot, rules: parsed.architecture.rules }, { hostId, timeoutMs: 70_000 });
    const section = ownSection;
    const careful = await prepareCarefulPlaces(parsed.carefulPlaces, section, target.workspaceRoot, hostId);
    const files = [
      ...artifacts.files.filter((file) => !kept.has(file.relPath)), ...rulesFile,
      ...(parsed.architecture === undefined ? [] : [{ relPath: ARCHITECTURE_RULES_FILE, content: JSON.stringify(parsed.architecture.rules, null, 2) + "\n" }]),
      ...(forOwner === undefined ? [] : [{ relPath: FOR_OWNER_FILE, content: JSON.stringify(forOwner, null, 2) + "\n" }]),
      ...(parsed.checks === undefined ? [] : [{ relPath: OWN_CHECKS_FILE, content: JSON.stringify(parsed.checks, null, 2) + "\n" }]),
    ];
    // Declared checks count as they are written. Without any, the project has to have its own before it counts as set up.
    if (!parsed.preview && (parsed.checks?.checks.length ?? 0) === 0 && holdsCode(inspection)) {
      const readiness = await readinessAt(target.workspaceRoot, hostId, signal);
      // Nobody could look: that says nothing about the project.
      if (readiness !== null && readiness.checks.length === 0) {
        logger.warn("onboard", "[PmRoomService.onboard] Not connected: the project has no check that can run", {
          projectId: parsed.projectId, notCheckedCount: readiness.notChecked.length,
        });
        throw new Error("Nothing was written: this project holds code and no automatic check of it can run" +
          (readiness.notChecked.length === 0 ? "" : " (" + readiness.notChecked.join("; ") + ")") +
          ". Call again with `checks` naming commands that run on this machine, they are written to " + OWN_CHECKS_FILE +
          ", or add a test, lint or type check script to the project first.");
      }
    }
    // A look at what would happen needs the same answer without the writing.
    const writeResult = parsed.preview
      ? { ok: true, reasonCode: null, canonicalWorkspaceRoot: null, writtenFiles: [
        ...files.map(({ relPath }) => ({ relPath })),
        // They come with the consent, so a preview has none yet.
        ...(isPageAsAsked && parsed.architecture !== undefined && parsed.forOwner === undefined ? [{ relPath: FOR_OWNER_FILE }] : []),
      ] }
      : await callHost.writePmPlanningArtifacts({ workspaceRoot: target.workspaceRoot, files: madeFrom(inspection, files) }, { hostId, signal });
    if (!writeResult.ok) {
      throw writeProblem("onboarding wiki artifacts", writeResult.reasonCode);
    }
    const canonicalWorkspaceRoot = writeResult.canonicalWorkspaceRoot ?? inspection.canonicalWorkspaceRoot;
    if (!parsed.preview) {
      if (parsed.checks !== undefined) {
        logger.info("onboard", "[PmRoomService.onboard] Checks written to " + OWN_CHECKS_FILE, {
          projectId: parsed.projectId, checks: parsed.checks.checks.map(({ name, folder }) => ({ name, folder })),
        });
      }
      await careful.keep();
      if (forOwner !== undefined && section.folder !== null) projectCardService.agreeAtSetup({ keptAt: [section], notes: notesForCard }, noGos ?? []);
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
    }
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
      aiFactoryPaths: inspection.aiFactoryConfig?.paths,
      adrCount: decisionRecordCount(inspection) + (parsed.architecture === undefined ? 0 : 1),
      readiness: await readinessAt(target.workspaceRoot, hostId, signal),
      forOwner: forOwner ?? inspection.forOwner,
      ...await settingsForPassport(section, target.workspaceRoot, hostId),
      setupAside: await setupAsideOf(section),
      card: projectCardService.read({ keptAt: sectionsAround(section), notes: notesForCard }),
      ...(parsed.architecture === undefined ? {} : { hasLayoutRules: true }),
    });
    const notApplied = [
      ...notOnPage,
      ...takenOff.map(({ text }) => "noGo: " + text + " — the owner took it off the card, so it stays off. Only they bring it back, on the tab «Проект» or in words of their own"),
      ...careful.notKept,
      ...(parsed.forOwner === undefined || isPageAsAsked ? [] : [
        "forOwner: not written, because " + ONBOARDING_WIKI_PATHS.productMap + " says something else than this call" +
          (noGosNotInRequest.length === 0 ? "" : "; it also forbids: " + noGosNotInRequest.join("; ")) + ". Settle with the owner what holds, make page and call the same, and call again",
      ]),
      ...artifacts.unlistedMilestones.map((title) => "initialMilestone: " + title),
      // Somebody may have written into it, so only the owner decides about it.
      ...(parsed.architecture !== undefined && isWritten(inspection.architectureMarkdown) && !linksStructure(inspection.architectureMarkdown, places)
        ? [ONBOARDING_WIKI_PATHS.architecture + " describes the layout by itself. Offer to keep only a link to " + places.architecture + " there"] : []),
    ];
    logger.info("onboardProject", parsed.preview ? "Project setup looked at" : "Project onboarding artifacts written", {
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
      preview: parsed.preview,
      notesAbove,
      architecture,
      carefulPlaces: careful.covered,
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
    const target = await inspectToWrite(await placeOf({ ...parsed, signal }), signal);
    if (!target.found) {
      throw new Error("Cannot save the " + parsed.kind + ". " + target.problem);
    }
    const { hostId, inspection } = target;
    const nowMs = nowFn();
    // It goes on the page that holds here. A new page in this folder would hide the one at the top of the repository.
    const { notes, way } = placesOfNotes(inspection, inspection.above)[parsed.kind === "idea" ? "ideas" : "plan"];
    const relPath = parsed.kind === "idea" ? ONBOARDING_WIKI_PATHS.ideas : ONBOARDING_WIKI_PATHS.roadmap;
    const page = parsed.kind === "idea" ? notes.ideasMarkdown : notes.roadmapMarkdown;
    const content = parsed.kind === "idea"
      ? appendIdeaMarkdown(page, {
        title: parsed.title,
        ...(parsed.summary === undefined ? {} : { summary: parsed.summary }),
        status: ideaStatusFromInput(parsed.status),
        projectId: parsed.projectId,
        nowMs,
      })
      : appendRoadmapMilestoneMarkdown(page, {
        aiFactoryRoadmapMarkdown: notes.aiFactoryRoadmapMarkdown,
        aiFactoryPaths: notes.aiFactoryConfig?.paths,
        title: parsed.title,
        ...(parsed.summary === undefined ? {} : { summary: parsed.summary }),
        status: milestoneStatusFromInput(parsed.status),
        projectId: parsed.projectId,
        nowMs,
      });
    const writeResult = await callHost.writePmPlanningArtifacts({
      workspaceRoot: way === "" ? target.workspaceRoot : inspection.above!.folder,
      files: [{ relPath, content, basedOn: page }],
    }, { hostId, signal });
    if (!writeResult.ok) {
      throw writeProblem(parsed.kind + " artifact", writeResult.reasonCode);
    }
    const totalCount = parsed.kind === "idea"
      ? parseIdeasList(content).length
      : parseRoadmapMilestones(content).length;
    cardChanged(parsed.projectId);
    logger.info("saveIdeaOrMilestone", "Planning inbox artifact appended", {
      projectId: parsed.projectId,
      kind: parsed.kind,
      relPath,
      totalCount,
    });
    return {
      ok: true,
      kind: parsed.kind,
      relPath: way + relPath,
      totalCount,
    };
  }

  /** Files that somebody works on already: runs at work, and approved proposals whose run is wanted and not there yet. */
  function filesAtWork(section: SectionOrProject, workspaceRoot: string): { runId: string; nodeId: string; ownsPaths: readonly string[] }[] {
    noteStartedRuns();
    // In another section a file of the same name is another file.
    const folders = [section.folder ?? workspaceRoot, workspaceRoot].map(comparableFolder);
    const wanted = pmSqliteRepo.listBriefs({ projectId: section.projectId, status: "awaiting_approval" }).flatMap((brief) =>
      brief.startPending === true && brief.handoffRunId !== null && (brief.workspaceRoot === null || folders.includes(comparableFolder(brief.workspaceRoot)))
        ? [{ runId: brief.handoffRunId, nodeId: brief.briefId, ownsPaths: brief.targetPaths }] : []);
    return [...wanted, ...(options.listLiveRunFiles?.(section) ?? [])];
  }

  async function groundProject(input: PmGroundProjectServiceInput): Promise<GroundingReport> {
    const { signal, ...schemaPayload } = input;
    const parsed = pmGroundProjectInputSchema.parse(schemaPayload);
    const named = await placeOf({ ...parsed, signal });
    const unread = (problem: string): GroundingReport => ({
      projectId: parsed.projectId,
      mode: "greenfield",
      groundingTier: "no-workspace",
      degraded: true,
      checked: "Nothing of the project was read.",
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
      problem,
    });
    if (!named.found) {
      return unread(named.problem);
    }

    const tools = await settingsService.getCommonSettings();
    const bearerTokenEnvName = tools.envCatalogBindings.includes("MCP_MESH_TOKEN")
      ? "MCP_MESH_TOKEN"
      : undefined;
    const resolvedBearerToken = bearerTokenEnvName === undefined
      ? null
      : await coreBridgeService.getEnvCatalogSecret(bearerTokenEnvName, signal);
    const [codeIntel, target] = await Promise.all([
      codeIntelRepo.probeCodeIntel({
        repowiseUrl: tools.repowiseUrl,
        gitnexusUrl: tools.gitnexusUrl,
        ...(bearerTokenEnvName === undefined ? {} : { bearerTokenEnvName }),
        ...(resolvedBearerToken === null ? {} : { bearerToken: resolvedBearerToken }),
        signal,
      }),
      inspectPlace(named, signal, { astGrep: true }),
    ]);
    if (!target.found) {
      return unread(target.problem);
    }
    const { hostId, inspection } = target;
    const section = sectionOf(parsed.projectId, target);
    const settings = await settingsService.getSettings(section);

    const held = notesThatHold(inspection);
    const worldModel = snapshotFromInspection({
      projectId: parsed.projectId,
      hostId,
      inspection: held,
      slopFreeZonePatterns: settings.slopFreeZones,
      nowMs: nowFn(),
    });
    const mode = resolveProjectMode(held);
    const analysis = analyzeBrownfieldGrounding({
      candidateTitle: parsed.candidateTitle,
      candidateKeywords: parsed.candidateKeywords,
      candidatePaths: parsed.candidatePaths,
      worldModel,
      activeDagNodes: filesAtWork(section, target.workspaceRoot),
      slopFreeZones: settings.slopFreeZones,
    });

    return {
      projectId: parsed.projectId,
      mode,
      groundingTier: "filesystem-fallback",
      degraded: true,
      checked: describeGrounding({ ...codeIntel, astGrepAvailable: inspection.astGrepAvailable, fileCount: inspection.inspectedFileCount }),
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
      relPath: briefFiles(record.briefId).brief,
      content: renderDiscoveryBriefMarkdown(record, evaluation),
    }];
    if (record.touchesUi) {
      files.push({
        relPath: briefFiles(record.briefId).sketch,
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

  /**
   * A draft may name no folder and keeps the one it has. Otherwise its chat is asked, because that is where an approval starts
   * the work, and the owner has to see it on the card. The machine says how the folder is called, as it does for the screens:
   * opened through a link it would look like another one. With screens a draft needs a folder: the sketch the owner has to see
   * lies there, and without it the draft can never be approved. Without screens it may stay open, and the approval looks again.
   */
  async function draftPlace(
    named: Pick<DiscoveryBriefDraftInput, "projectId" | "threadId" | "workspaceRoot" | "hostId" | "touchesUi">,
    stored: DiscoveryBriefRecord | null,
    signal?: AbortSignal,
  ): Promise<Pick<DiscoveryBriefRecord, "workspaceRoot" | "hostId">> {
    const workspaceRoot = named.workspaceRoot ?? null;
    if (stored !== null && stored.workspaceRoot !== null && (named.hostId ?? stored.hostId) === stored.hostId &&
      (workspaceRoot ?? stored.workspaceRoot) === stored.workspaceRoot) {
      return { workspaceRoot: stored.workspaceRoot, hostId: stored.hostId };
    }
    const hostId = named.hostId ?? null;
    const asNamed = { workspaceRoot, hostId };
    const mayStayOpen = workspaceRoot === null && !named.touchesUi;
    // Without a chat the screen it is approved on may still name the place.
    if (mayStayOpen ? named.threadId === null : workspaceRoot !== null && hostId !== null) {
      return asNamed;
    }
    const lookUp = placeOf({ projectId: named.projectId, threadId: named.threadId, workspaceRoot, hostId, signal });
    const place = await (mayStayOpen ? lookUp.catch(() => null) : lookUp);
    if (place?.found !== true) {
      return asNamed;
    }
    const seen = await (mayStayOpen ? inspectToWrite : inspectPlace)(place, signal).catch(() => null);
    if (seen?.found === true) {
      return { workspaceRoot: seen.inspection.canonicalWorkspaceRoot, hostId: seen.hostId };
    }
    return mayStayOpen ? asNamed : { workspaceRoot: place.workspaceRoot, hostId: place.hostId };
  }

  async function saveDiscoveryDraft(
    rawInput: Record<string, unknown> | DiscoveryBriefDraftInput,
    opts?: { signal?: AbortSignal; askedIn?: string },
  ): Promise<DiscoveryBriefRecord> {
    const stripped = stripBriefAuthorityFields(rawInput);
    if (stripped.strippedKeys.length > 0) {
      logger.warn("saveDiscoveryDraft", "Stripped hostile discovery brief authority fields", {
        strippedKeys: stripped.strippedKeys,
      });
    }
    const parsed = discoveryBriefDraftInputSchema.parse(stripped.sanitized);
    const briefId = parsed.briefId ?? "brief_" + randomUUID();
    const stored = pmSqliteRepo.getBrief(briefId);
    // Asked before the files are written too: they lie beside an approved brief.
    const refusal = refuseDraftChange(stored, { briefId, projectId: parsed.projectId });
    if (refusal !== null) {
      throw new Error(refusal);
    }
    const threadId = parsed.threadId ?? stored?.threadId ?? opts?.askedIn ?? null;
    const place = await draftPlace({ ...parsed, threadId }, stored, opts?.signal);
    const sketchRelPath = parsed.touchesUi ? briefFiles(briefId).sketch : null;
    // A later version of the draft that leaves them out does not take them back.
    const ownerWords = parsed.ownerWords === undefined ? stored?.ownerWords : redactForProject(parsed.ownerWords);
    const core = briefSnapshot({
      ...(ownerWords === undefined ? {} : { ownerWords }),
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
      screens: parsed.screens,
      projectId: parsed.projectId,
      ...place,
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
      briefId,
      threadId,
      status: "awaiting_approval",
      briefSha,
      approvedBriefSha: null,
      handoffRunId: null,
      briefRelPath: briefFiles(briefId).brief,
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
    // The card may have been open for hours. What was approved or rewritten meanwhile is not taken back.
    const refusal = refuseDraftChange(pmSqliteRepo.getBrief(brief.briefId), brief, brief.briefSha);
    if (refusal !== null) {
      throw new Error(refusal);
    }
    if (selectedOptionId === brief.selectedOptionId) {
      return brief;
    }
    const core = briefSnapshot({ ...brief, selectedOptionId, sketchRelPath: brief.touchesUi ? briefFiles(brief.briefId).sketch : null });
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
    return pmSqliteRepo.saveBriefDraft(updated, brief.briefSha);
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

  async function writeApprovedArtifactsOnce(brief: ApprovedBrief, signal?: AbortSignal): Promise<void> {
    if (brief.workspaceRoot === null) {
      return;
    }
    const target = await inspectPlace({ found: true, workspaceRoot: brief.workspaceRoot, hostId: brief.hostId ?? "local" }, signal);
    if (!target.found) {
      throw new Error(target.problem);
    }
    const nowMs = nowFn();
    const inFlight: InFlightWorkEntry = {
      runId: brief.handoffRunId,
      briefId: brief.briefId,
      title: brief.title,
      routeKind: brief.routeKind,
      claimedPaths: [...brief.targetPaths],
      updatedAt: nowMs,
    };
    const approvedBriefMarkdown = renderDiscoveryBriefMarkdown(brief, {
      passed: true, briefSha: brief.briefSha, blockingReasons: [], strippedAuthorityKeys: [],
    }).replace(/^gate_status: passed$/m, "gate_status: approved");
    const writeResult = await callHost.writePmPlanningArtifacts({
      workspaceRoot: target.workspaceRoot,
      files: madeFrom(target.inspection, [{
        relPath: briefFiles(brief.briefId).brief,
        content: approvedBriefMarkdown,
      }, {
        relPath: ONBOARDING_WIKI_PATHS.inFlight,
        content: addInFlightEntry(target.inspection.inFlightMarkdown, inFlight, { projectId: brief.projectId, nowMs }),
      }]),
    }, { hostId: target.hostId, signal });
    if (!writeResult.ok) {
      throw writeProblem("approved discovery artifacts", writeResult.reasonCode);
    }
  }

  /**
   * What follows from an approval: its files and the message to the screens. The approval is stored before, so a machine
   * that is away does not lose it; approving again comes back here until it is done.
   */
  async function finishApproval(brief: ApprovedBrief, signal?: AbortSignal): Promise<ApproveDiscoveryBriefOutput> {
    if (brief.approvalUnfinished === true) {
      await untilPagesAreWritten(() => writeApprovedArtifactsOnce(brief, signal)).catch((error: unknown) => {
        throw new Error("The brief is approved, but its files are not written yet. Approve it again to finish. " +
          (error instanceof Error ? error.message : String(error)), { cause: error });
      });
      if (pmSqliteRepo.finishApproval(brief.briefId) !== null) {
        coreBridgeService.publishRealtime("graph-orchestrator", {
          kind: "g1-approved",
          briefId: brief.briefId,
          runId: brief.handoffRunId,
          projectId: brief.projectId,
        });
        logger.info("approveDiscoveryBrief", "Discovery brief approved and its files written", {
          briefId: brief.briefId,
          handoffRunId: brief.handoffRunId,
        });
      }
    }
    return approvalSuccess(
      pmSqliteRepo.getBrief(brief.briefId) ?? brief,
      brief.handoffRunId,
    );
  }

  /**
   * The stored approval, when the owner approves the same once more: the same version, variant and place. The
   * version from before the approval says nothing about the last two, so a screen that means others gets a refusal.
   */
  function alreadyApproved(
    record: DiscoveryBriefRecord,
    { approvedBriefSha, selectedOptionId, workspaceRoot, hostId }: ApproveDiscoveryBriefInput,
  ): ApprovedBrief | null {
    return record.status === "approved" && record.handoffRunId !== null &&
      (record.approvedBriefSha === approvedBriefSha || record.briefSha === approvedBriefSha) &&
      (selectedOptionId === undefined || selectedOptionId === record.selectedOptionId) &&
      (workspaceRoot === undefined || workspaceRoot === record.workspaceRoot) && (hostId === undefined || hostId === record.hostId)
      ? { ...record, handoffRunId: record.handoffRunId }
      : null;
  }

  async function finishAgain(brief: ApprovedBrief, start: boolean | undefined, signal?: AbortSignal): Promise<ApproveDiscoveryBriefOutput> {
    // A start takes a while on the machine. What is under way cannot be given up here, so nobody is told that it was.
    const { handoffRunId: runId } = brief;
    if (start === false && (options.isRunStarting?.(runId) === true || options.isAutonomousRun?.(runId) === true)) {
      return approvalFailure("start_in_progress", ["start_in_progress"], brief);
    }
    if (start !== undefined && start !== (brief.startPending === true)) {
      pmSqliteRepo.setStartPending(brief.briefId, start);
      coreBridgeService.publishRealtime("graph-orchestrator", { kind: "brief-updated", briefId: brief.briefId, projectId: brief.projectId });
    }
    return finishApproval(brief, signal);
  }

  /**
   * Where the files of an approval go and its run works, stored whole with the approval: a start uses this and nothing
   * else. It comes from one source: the caller, only as a whole that agrees with the brief, or the brief's chat or project.
   * It stays open only when nothing was named, nothing is found and no run is to follow.
   */
  async function placeOfApproval(
    brief: DiscoveryBriefRecord,
    caller: Pick<ApproveDiscoveryBriefInput, "workspaceRoot" | "hostId" | "start">,
    signal?: AbortSignal,
  ): Promise<Pick<DiscoveryBriefRecord, "workspaceRoot" | "hostId"> | { problem: string }> {
    const isOpen = brief.workspaceRoot === null && brief.hostId === null;
    const named: typeof caller = isOpen || (caller.workspaceRoot !== undefined && caller.hostId !== undefined) ? caller : {};
    const workspaceRoot = brief.workspaceRoot ?? named.workspaceRoot ?? null;
    const hostId = brief.hostId ?? named.hostId ?? null;
    if (workspaceRoot !== null && hostId !== null) {
      return { workspaceRoot, hostId };
    }
    const place = await placeOf({ projectId: brief.projectId, threadId: brief.threadId, workspaceRoot, hostId, signal })
      .catch((error: unknown): ProjectPlace => ({ found: false, problem: error instanceof Error ? error.message : String(error) }));
    if (place.found) {
      return { workspaceRoot: place.workspaceRoot, hostId: place.hostId };
    }
    return workspaceRoot === null && hostId === null && caller.start !== true ? { workspaceRoot, hostId } : { problem: place.problem };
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

    const preAwaitReplay = alreadyApproved(brief, parsed);
    if (preAwaitReplay !== null) {
      logger.info("approveDiscoveryBrief", "Returning idempotent G1 approval replay", {
        briefId: brief.briefId,
        handoffRunId: brief.handoffRunId,
      });
      return finishAgain(preAwaitReplay, parsed.start, signal);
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

    const place = await placeOfApproval(brief, parsed, signal);
    if ("problem" in place) {
      logger.warn("approveDiscoveryBrief", "The place of a brief is not known", { briefId: brief.briefId, problem: place.problem });
      return approvalFailure("place_unknown", [place.problem], brief);
    }
    const sketchExistsOnDisk = await inspectSketchExists(brief, place.workspaceRoot, place.hostId ?? "local", signal);

    // Re-read synchronously after awaiting host I/O so concurrent approvals cannot create orphan DAG runs.
    const latestBrief = pmSqliteRepo.getBrief(parsed.briefId);
    if (latestBrief === null) {
      logger.warn("approveDiscoveryBrief", "Discovery brief removed during sketch check", {
        briefId: parsed.briefId,
      });
      return approvalFailure("brief_not_found", ["brief_not_found"], null);
    }
    const postAwaitReplay = alreadyApproved(latestBrief, parsed);
    if (postAwaitReplay !== null) {
      logger.info("approveDiscoveryBrief", "Concurrent G1 approval resolved via idempotent replay before run creation", {
        briefId: latestBrief.briefId,
        handoffRunId: latestBrief.handoffRunId,
      });
      return finishAgain(postAwaitReplay, parsed.start, signal);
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

    // The place belongs to what is approved, so a finished approval never looks for another one.
    const effectiveBrief: DiscoveryBriefRecord = {
      ...latestBrief,
      selectedOptionId: parsed.selectedOptionId ?? latestBrief.selectedOptionId,
      ...place,
    };
    // The owner approves the stored version. Its number may stem from an older release, which left the screens out.
    const ownerApprovalSha = parsed.approvedBriefSha === latestBrief.briefSha
      ? computeDiscoveryBriefSha(briefSnapshot(effectiveBrief))
      : parsed.approvedBriefSha;

    const evaluation = evaluateDiscoveryGateG1({
      brief: briefSnapshot(effectiveBrief),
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

    const handoffRunId = "run_" + randomUUID();
    const updatedBrief: DiscoveryBriefRecord = {
      ...effectiveBrief,
      status: "approved",
      briefSha: evaluation.briefSha,
      approvedBriefSha: parsed.approvedBriefSha,
      handoffRunId,
      approvalUnfinished: true,
      ...(parsed.start === true ? { startPending: true as const } : {}),
      updatedAt: nowFn(),
    };
    const handoffPersisted = pmSqliteRepo.recordApprovedBriefHandoff({
      briefId: latestBrief.briefId,
      expectedBriefSha: latestBrief.briefSha,
      handoffRunId,
      updatedBrief,
    });

    const persisted = handoffPersisted.brief;
    if (persisted !== null && persisted.handoffRunId !== null && (handoffPersisted.applied || handoffPersisted.idempotentReplay)) {
      return finishApproval({ ...persisted, handoffRunId: persisted.handoffRunId }, signal);
    }
    const reasonCode = handoffPersisted.reasonCode ?? "handoff_persistence_failed";
    return approvalFailure(reasonCode, [reasonCode], persisted ?? latestBrief);
  }

  function listDiscoveryBriefs(filter?: { projectId?: string; status?: DiscoveryBriefStatus }): DiscoveryBriefRecord[] {
    noteStartedRuns();
    return pmSqliteRepo.listBriefs(filter);
  }

  /** A wish for a run ends with the run. Whoever started it, the run itself is asked, and once is enough. */
  function noteStartedRuns(): void {
    for (const { briefId, startPending, handoffRunId } of pmSqliteRepo.listBriefs({ status: "awaiting_approval" })) {
      if (startPending === true && handoffRunId !== null && options.isAutonomousRun?.(handoffRunId) === true) {
        pmSqliteRepo.setStartPending(briefId, false);
      }
    }
  }

  function countPendingDecisions(): number {
    noteStartedRuns();
    return pmSqliteRepo.countPendingDecisions();
  }

  return {
    findSection,
    listConnectedSections,
    getWorldModel,
    getProjectPassport,
    onboardProject,
    saveIdeaOrMilestone,
    changeProjectCard,
    noteOnProjectCard,
    proposeForCard,
    cardOfChat,
    putSetupStepAside,
    groundProject,
    saveDiscoveryDraft,
    requestAbcChoice,
    approveDiscoveryBrief,
    listDiscoveryBriefs,
    countPendingDecisions,
  };
}
