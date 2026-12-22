/**
 * The project context every stage prompt gets: the standing rules first, then the other sections,
 * all within one limit. Pure: no I/O.
 */

export const PROJECT_CONTEXT_CHAR_LIMIT = 2400;

const RULES_HEADING = "Project Standing Rules (.orchestrator/wiki/RULES.md):";
const RULES_CUT_NOTE = "(The rest of the rules is in .orchestrator/wiki/RULES.md.)";

export interface ProjectContextInput {
  /** RULES.md as it is on disk. */
  rulesMarkdown: string | null;
  /** The other sections, the most important first. */
  sections: ReadonlyArray<string | null>;
}

/** Frontmatter and HTML comments are for the people who edit the file, so they take up no room. */
function visibleRulesText(markdown: string): string {
  return markdown
    .replace(/\r\n/g, "\n")
    .replace(/^\uFEFF?---\n(?:[\s\S]*?\n)??---[ \t]*(?:\n|$)/, "")
    // Each comment ends at its own mark; a line that held nothing else goes as a whole.
    .replace(/<!--[\s\S]*?-->/g, "\0")
    .replace(/^[ \t]*\0[ \t\0]*(?:\n|$)/gm, "")
    .replaceAll("\0", "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** The rules under their heading. Too long a text ends after a whole line and says where the rest is. */
function rulesSection(markdown: string | null, limit: number): string | null {
  const text = visibleRulesText(markdown ?? "");
  if (text === "") {
    return null;
  }
  const whole = `${RULES_HEADING}\n${text}`;
  if (whole.length <= limit) {
    return whole;
  }
  let kept = RULES_HEADING;
  for (const line of text.split("\n")) {
    const next = `${kept}\n${line}`;
    if (next.length + 1 + RULES_CUT_NOTE.length > limit) {
      break;
    }
    kept = next;
  }
  return `${kept.trimEnd()}\n${RULES_CUT_NOTE}`;
}

/**
 * Joins the rules and the sections. A section that does not fit is left out as a whole;
 * a shorter one after it may still get in.
 */
export function composeProjectContext(
  input: ProjectContextInput,
  limit: number = PROJECT_CONTEXT_CHAR_LIMIT,
): string | null {
  let context = rulesSection(input.rulesMarkdown, limit) ?? "";
  for (const section of input.sections) {
    const text = section?.trim() ?? "";
    if (text === "") {
      continue;
    }
    const next = context === "" ? text : `${context}\n\n${text}`;
    if (next.length <= limit) {
      context = next;
    }
  }
  return context === "" ? null : context;
}
