/**
 * What the program writes beside a part whose run does not go on. Agents read it as it stands. The owner reads Russian words
 * for it, and `ui/plan-words.ts` has to have them for every one named here. The last three are followed by what an agent has to know.
 */
export const PART_NOTES = {
  closed: "Its run was closed.",
  failed: "Its run failed twice.",
  no_progress: "Its run stopped, and repairing did not help any more.",
  needs_yes: "Everything is built and checked. Only the yes of the owner is missing.",
  machine_away: "The machine of the project does not answer.",
  cards_left_out: "Everything else of it is in the plan, but these cards were left out after two repairs: ",
  not_started: "Its run did not start: ",
  not_continued: "Its run stopped and could not go on: ",
} as const;
export type PartNote = keyof typeof PART_NOTES;
