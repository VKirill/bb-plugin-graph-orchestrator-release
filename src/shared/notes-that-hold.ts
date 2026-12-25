/**
 * A section may be a folder inside a repository, such as "shop/apps/bot". What it has itself comes first, everything
 * else comes from the top of that repository. Pure: the hub and the machine of the project decide it the same way.
 */
import { OWN_RULES_PAGE } from "@/src/contracts/run-workspace-schemas";

/** What is written about a project in one folder, as far as this decision reads it. */
export interface ProjectNotes {
  productMapMarkdown: string | null;
  architectureMarkdown: string | null;
  aiFactoryDescriptionMarkdown: string | null;
  aiFactoryArchitectureMarkdown: string | null;
  rulesMarkdown: string | null;
  /** Rules that stand in the files of AI Factory. */
  aiFactoryRules: { file: string; markdown: string }[];
}

/** `way` leads from the section to the folder of the notes: "" for the section itself. */
export interface NotesInFolder<Notes> { notes: Notes; way: string }

/** The notes that are one page each. */
type Page = { [Field in keyof ProjectNotes]-?: ProjectNotes[Field] extends string | null ? Field : never }[keyof ProjectNotes];

const isWritten = (text: string | null): boolean => text !== null && text.trim() !== "";

/** The folder that says something about this, and the section when neither of them does. */
export function whereWritten<Field extends Page, Notes extends Pick<ProjectNotes, Field>>(
  fields: readonly Field[], own: Notes, above: NotesInFolder<Notes> | null,
): NotesInFolder<Notes> {
  const says = (notes: Notes): boolean => fields.some((field) => isWritten(notes[field]));
  return above !== null && !says(own) && says(above.notes) ? above : { notes: own, way: "" };
}

type Goal = Pick<ProjectNotes, "productMapMarkdown" | "aiFactoryDescriptionMarkdown">;

export const goalThatHolds = <Notes extends Goal>(own: Notes, above: NotesInFolder<Notes> | null): NotesInFolder<Notes> =>
  whereWritten<keyof Goal, Notes>(["productMapMarkdown", "aiFactoryDescriptionMarkdown"], own, above);

type Layout = Pick<ProjectNotes, "architectureMarkdown" | "aiFactoryArchitectureMarkdown">;

export const layoutThatHolds = <Notes extends Layout>(own: Notes, above: NotesInFolder<Notes> | null): NotesInFolder<Notes> =>
  whereWritten<keyof Layout, Notes>(["aiFactoryArchitectureMarkdown", "architectureMarkdown"], own, above);

type Rules = Pick<ProjectNotes, "aiFactoryRules" | "rulesMarkdown">;

/** Rules add up: those at the top were written for the whole repository. Those of the section come first. */
export function rulesThatHold(own: Rules, above: NotesInFolder<Rules> | null): { file: string; markdown: string }[] {
  const rulesOf = ({ notes, way }: NotesInFolder<Rules>) =>
    [...notes.aiFactoryRules, ...(isWritten(notes.rulesMarkdown) ? [{ file: OWN_RULES_PAGE, markdown: notes.rulesMarkdown! }] : [])]
      .map(({ file, markdown }) => ({ file: way + file, markdown }));
  return [...rulesOf({ notes: own, way: "" }), ...(above === null ? [] : rulesOf(above))];
}
