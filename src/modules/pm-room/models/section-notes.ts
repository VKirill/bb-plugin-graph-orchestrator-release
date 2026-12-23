import { USUAL_AI_FACTORY_PATHS } from "@/src/contracts/ai-factory-config";
import type { InspectRepoGroundingHostOutput, NotesAbove, ProjectNotes } from "@/src/contracts/pm-schemas";
import { goalThatHolds, layoutThatHolds, type NotesInFolder, rulesThatHold, whereWritten } from "@/src/shared/notes-that-hold";

/** The way from the section to the folder each kind of notes comes from, "" when it has them itself. */
export interface NotesOrigin { goal: string; layout: string; plan: string; ideas: string }

/** An inspection with the notes that hold in the section, wherever they lie. Nothing may be written from it. */
export interface HeldInspection extends InspectRepoGroundingHostOutput {
  origin: NotesOrigin;
  /** The top of the repository when goal, rules or layout come from there. */
  inheritedFrom: string | null;
  /** What was agreed with the owner beside the goal that holds here, also where the layout is another one. */
  forOwnerBesideGoal: ProjectNotes["forOwner"];
}

interface Places { goal: NotesInFolder<ProjectNotes>; layout: NotesInFolder<ProjectNotes>; plan: NotesInFolder<ProjectNotes>; ideas: NotesInFolder<ProjectNotes> }

/** Goal, layout, plan and ideas come as a whole from one folder: half of a page would say something nobody wrote. */
export function placesOfNotes(own: ProjectNotes, above: NotesAbove | null): Places {
  const goal = goalThatHolds<ProjectNotes>(own, above);
  /** A page that is not there yet belongs beside the goal. */
  const orBesideGoal = (fields: readonly ("roadmapMarkdown" | "aiFactoryRoadmapMarkdown" | "ideasMarkdown")[]): NotesInFolder<ProjectNotes> => {
    const found = whereWritten(fields, own, above);
    return fields.some((field) => found.notes[field] !== null) ? found : goal;
  };
  return {
    goal, layout: layoutThatHolds(own, above),
    plan: orBesideGoal(["roadmapMarkdown", "aiFactoryRoadmapMarkdown"]), ideas: orBesideGoal(["ideasMarkdown"]),
  };
}

const PAGES = [
  "productMapMarkdown", "aiFactoryDescriptionMarkdown", "architectureMarkdown", "aiFactoryArchitectureMarkdown", "roadmapMarkdown", "aiFactoryRoadmapMarkdown", "ideasMarkdown",
] as const;

/** The top of the repository when its notes are all that this folder has. A setup here would write a second set beside them. */
export function notesOnlyAbove({ above, ...own }: InspectRepoGroundingHostOutput): string | null {
  if (above === null || own.productMapMarkdown !== null || own.aiFactoryDescriptionMarkdown !== null) return null;
  return PAGES.some((page) => above.notes[page] !== null) || rulesThatHold(above.notes, null).length > 0 ? above.folder : null;
}

export function notesThatHold(inspection: InspectRepoGroundingHostOutput): HeldInspection {
  const { above } = inspection;
  const { goal, layout, plan, ideas } = placesOfNotes(inspection, above);
  const records = above !== null && inspection.adrFiles.length === 0 ? above : { notes: inspection, way: "" };
  const config = inspection.aiFactoryConfig ?? above?.notes.aiFactoryConfig ?? null;
  const pathsOf = ({ notes }: NotesInFolder<ProjectNotes>) => notes.aiFactoryConfig?.paths ?? USUAL_AI_FACTORY_PATHS;
  return {
    ...inspection,
    productMapMarkdown: goal.notes.productMapMarkdown,
    aiFactoryDescriptionMarkdown: goal.notes.aiFactoryDescriptionMarkdown,
    // It speaks of goal and layout in one breath, so it holds only where both come from the folder it lies in.
    forOwnerBesideGoal: goal.notes.forOwner,
    forOwner: goal.way === "" || goal.way === layout.way ? goal.notes.forOwner : null,
    architectureMarkdown: layout.notes.architectureMarkdown,
    aiFactoryArchitectureMarkdown: layout.notes.aiFactoryArchitectureMarkdown,
    // The check looks for this file by itself, here and then at the top.
    architectureRulesText: inspection.architectureRulesText ?? above?.notes.architectureRulesText ?? null,
    roadmapMarkdown: plan.notes.roadmapMarkdown,
    aiFactoryRoadmapMarkdown: plan.notes.aiFactoryRoadmapMarkdown,
    ideasMarkdown: ideas.notes.ideasMarkdown,
    adrFiles: records.notes.adrFiles.map(({ relPath, content }) => ({ relPath: records.way + relPath, content })),
    adrCount: records.notes.adrCount ?? records.notes.adrFiles.length,
    // Each page is compared with the settings of the folder it lies in.
    aiFactoryConfig: config === null ? null
      : { ...config, paths: { ...config.paths, architecture: pathsOf(layout).architecture, roadmap: pathsOf(plan).roadmap } },
    origin: { goal: goal.way, layout: layout.way, plan: plan.way, ideas: ideas.way },
    inheritedFrom: above !== null && (goal.way !== "" || layout.way !== "" || rulesThatHold(above.notes, null).length > 0) ? above.folder : null,
  };
}
