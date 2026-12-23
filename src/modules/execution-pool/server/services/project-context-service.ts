import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import type { PmGetProjectPassportOutput } from "@/src/contracts/pm-schemas";
import type { ProjectCard } from "@/src/contracts/project-card-schemas";
import { composeProjectContext, noGosBesideCard, ownerRulesText, projectAim } from "../../models/project-context";
import { structureForAgents } from "../../models/project-structure";
import type { ProjectWarmup } from "./learning-loop-service";
import { notesFolderOf } from "../../models/project-notes";

/** What the agents of a run are told about the project itself. */
export interface ProjectContext {
  /** The rules of the owner, and those they took back. */
  ownerRules: string | null;
  /** Rules, dead ends, goal and No-Gos in short. */
  summary: string | null;
  /** How the code is laid out. */
  structure: string | null;
}

interface TasteExemplar {
  polarity: string;
  excerpt: string;
  reason?: string | null;
}

export interface ProjectContextServiceDeps {
  /** From the hub itself: a machine that does not answer must not leave an agent without them. */
  readOwnerRules(pipeline: HandoffPipelineRecord): Pick<ProjectCard, "rules" | "takenBack">;
  readPassport(place: { projectId: string; threadId?: string; workspaceRoot?: string; hostId?: string }): Promise<PmGetProjectPassportOutput>;
  readWarmup(pipeline: HandoffPipelineRecord): Promise<ProjectWarmup>;
  /** The language of what is written beside the code. */
  readDocsLanguage(pipeline: HandoffPipelineRecord): Promise<string>;
  matchPlaybook(goal: string, domain: string): { title: string; slug: string; domain: string; stages: readonly { label: string }[] } | null;
  listTaste(query: { domain: string; projectId?: string }): readonly TasteExemplar[];
}

const DOMAIN_OF_WORK: Record<string, string> = {
  backend: "engineering",
  "frontend-design": "design-ui",
  "content-post": "organic-social",
  "marketing-ads": "paid-ads",
  "research-docs": "research",
};

/** Every part is best effort: a run goes on without what could not be read. */
async function attempt<T>(read: () => Promise<T> | T): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

function passportSection(passport: PmGetProjectPassportOutput): string | null {
  if (!passport.connected) return null;
  return [
    "Project mode: " + passport.mode,
    ...(passport.detectedStacks.length > 0 ? ["Stacks: " + passport.detectedStacks.join(", ")] : []),
    // The rules themselves name their files. In a folder that takes them from above there is no such page.
    "Wiki pointers: " + [passport.wikiPaths.productMap, ...(passport.inheritedFrom ? [] : [".orchestrator/wiki/RULES.md"])].join(", "),
  ].join("\n");
}

function tasteSection(taste: readonly TasteExemplar[]): string | null {
  const clean = taste.filter((item) =>
    !/repo pulse\s*—\s*pr review stage/i.test(item.reason ?? "") && !/^repo pulse pr:/i.test(item.excerpt.trim()));
  const lines = [
    ...clean.filter(({ polarity }) => polarity === "approved").slice(0, 2).map(({ excerpt }) => "- [LIKE] " + excerpt.slice(0, 180)),
    ...clean.filter(({ polarity }) => polarity === "rejected").slice(0, 2).map(({ excerpt, reason }) =>
      "- [AVOID] " + excerpt.slice(0, 180) + (reason ? " (reason: " + reason.slice(0, 120) + ")" : "")),
  ];
  return lines.length === 0 ? null : ["Learned owner taste exemplars (15/15 window):", ...lines].join("\n");
}

export function createProjectContextService(deps: ProjectContextServiceDeps): { read(pipeline: HandoffPipelineRecord): Promise<ProjectContext> } {
  async function read(pipeline: HandoffPipelineRecord): Promise<ProjectContext> {
    const domain = DOMAIN_OF_WORK[pipeline.workType ?? "backend"] ?? "engineering";
    const folder = notesFolderOf(pipeline);
    const [language, passport, warmup] = await Promise.all([
      attempt(() => deps.readDocsLanguage(pipeline)),
      attempt(() => deps.readPassport({
        projectId: pipeline.projectId,
        ...(pipeline.parentThreadId === null ? {} : { threadId: pipeline.parentThreadId }),
        ...(folder === null ? {} : { workspaceRoot: folder }),
        ...(pipeline.hostId === null ? {} : { hostId: pipeline.hostId }),
      })),
      attempt(() => deps.readWarmup(pipeline)),
    ]);
    const playbook = await attempt(() => deps.matchPlaybook(pipeline.goal, domain));
    const stages = playbook?.stages.map(({ label }) => label).join(" -> ") ?? "";
    // A voice belongs to the person, whatever the project.
    const isPersonalVoice = domain === "organic-social" || domain === "paid-ads";
    const taste = await attempt(() => deps.listTaste({ domain, ...(isPersonalVoice ? {} : { projectId: pipeline.projectId }) }));
    const kept = deps.readOwnerRules(pipeline);
    return {
      ownerRules: ownerRulesText(kept),
      summary: composeProjectContext({
        rules: warmup?.rules ?? [],
        wholeRules: warmup?.wholeRules ?? null,
        aim: passport?.connected ? projectAim(passport.productSummary.slice(0, 220), noGosBesideCard(kept, passport.noGos), passport.wikiPaths.productMap) : null,
        // What did not work before comes early: it must not be what the limit drops. The language is one line.
        sections: [
          { title: "language", text: language },
          { title: "known dead ends", text: warmup?.deadEnds ?? null },
          { title: "mode and stacks", text: passport === null ? null : passportSection(passport) },
          { title: "playbook", text: playbook === null || playbook.domain.toLowerCase() !== domain ? null
            : `Matched playbook: ${playbook.title} (${playbook.slug}, domain=${playbook.domain})` + (stages === "" ? "" : `\nPlaybook stages: ${stages}`) },
          { title: "taste of the owner", text: tasteSection(taste ?? []) },
        ],
      }),
      structure: structureForAgents(warmup?.structure ?? null),
    };
  }

  return { read };
}
