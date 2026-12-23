import { comparableWords } from "./comparable-words";

/** Begins a No-Go of the product map that the owner may allow. */
export const ONLY_WITH_YES = "Only with the owner's yes: ";

/** Every way in which one rule may be written: on the card, for agents, and as a No-Go of the page. */
export function wordingsOfRule({ text, detail }: { text: string; detail: string | null }): string[] {
  return [text, ...(detail === null ? [] : [detail])].flatMap((words) => [words, ONLY_WITH_YES + words]).map(comparableWords);
}
