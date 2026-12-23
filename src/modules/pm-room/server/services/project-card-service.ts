import type { AgreedNoGo, PmChangeProjectCardOutput, PmNoteOnProjectCardOutput } from "@/src/contracts/pm-schemas";
import type { CardChange, CardFindings, ProjectCard } from "@/src/contracts/project-card-schemas";
import type { Section } from "@/src/contracts/section-schemas";
import type { OwnerWords } from "@/src/modules/core-bridge/server";
import { redactForProject } from "@/src/shared/redaction";
import { keyOfSection } from "@/src/shared/sections";
import {
  agreedAtSetup, cardOf, type CardLines, type CardStep, changeCard, type Finding, findWords, type FoundWords, linesOf, noteFinding, type NotesForCard, saidAnew, type StoredCardItem, takenOffBefore,
} from "../../models/project-card";
import type { ProjectCardSqliteRepo } from "../repositories/project-card-sqlite-repo";

export interface ProjectCardServiceDeps {
  repo: ProjectCardSqliteRepo;
  /** What the owner wrote and pressed in a chat. Null when this BB does not say who sent a message. */
  readOwnerWords(threadId: string, signal: AbortSignal | undefined): Promise<OwnerWords[] | null>;
  nowFn(): number;
}

/**
 * Where the lines of a card are kept: in the folder itself and at the top of the repository around it, whose rules were made
 * for the whole program. A new line goes to the first of them, a known one stays where it is. Nowhere without a section.
 */
export interface CardPlace { keptAt: readonly Section[]; notes: NotesForCard }

export interface FromChats { links: { address: string }[]; rules: (Pick<CardFindings["rules"][number], "kind" | "text"> & { said: FoundWords })[] }

export interface ProjectCardService {
  read(place: CardPlace): ProjectCard;
  /** What the hub knows of the rules in these folders. It needs no machine, so no run goes without them. */
  rulesKept(keptAt: readonly Section[]): Pick<ProjectCard, "rules" | "takenBack">;
  change(place: CardPlace, change: CardChange): PmChangeProjectCardOutput;
  /** `chat` is the one the agent works in: words from another one prove nothing here. */
  note(place: CardPlace, findings: CardFindings, chat: { threadId: string | undefined; signal: AbortSignal | undefined }): Promise<PmNoteOnProjectCardOutput>;
  /** What somebody read out of the chats of the day. It waits for the owner, words or not. Answers how much of it is new. */
  proposeFromChats(place: CardPlace, found: FromChats): number;
  /** Whether the rules of a setup fit beside those the owner made. Asked before anything is written. */
  hasRoomFor(place: CardPlace, noGos: readonly AgreedNoGo[]): boolean;
  /** Those the owner took off the card. A setup leaves them off, whatever the notes still say. */
  takenOffBefore(place: CardPlace, noGos: readonly AgreedNoGo[]): AgreedNoGo[];
  /** The owner agreed to the summary: its rules hold, and its description goes before an earlier one. */
  agreeAtSetup(place: CardPlace, noGos: readonly AgreedNoGo[]): void;
}

const NO_NOTES: NotesForCard = { forOwner: null, productSummary: "", noGos: [], file: "" };
const wordsOf = (item: StoredCardItem): string => item.type === "link" ? item.url : item.text;

export function createProjectCardService({ repo, readOwnerWords, nowFn }: ProjectCardServiceDeps): ProjectCardService {
  const lines = ({ keptAt, notes }: CardPlace): CardLines => linesOf(keptAt.flatMap((section) => repo.list(keyOfSection(section))), notes);
  const read = (place: CardPlace): ProjectCard => cardOf(lines(place));

  function save({ keptAt }: CardPlace, item: StoredCardItem): void {
    const keys = keptAt.map(keyOfSection);
    const at = keys.find((key) => repo.list(key).some(({ id }) => id === item.id)) ?? keys[0];
    if (at !== undefined) repo.save(at, item, nowFn());
  }

  /** Reading, deciding and writing are one step: nothing else runs in between. */
  function take(place: CardPlace, decide: (now: CardLines) => CardStep | null): CardStep | null {
    const step = decide(lines(place));
    if (step?.ok === true) save(place, step.item);
    return step;
  }

  return {
    read,
    rulesKept: (keptAt) => read({ keptAt, notes: NO_NOTES }),
    change(place, change) {
      const step = take(place, (now) => changeCard(now, change, nowFn()));
      return step?.ok === false ? step : { ok: true, card: read(place) };
    },
    async note(place, { about, links, rules, takeBack }, { threadId, signal }) {
      const isQuoted = [...(about === undefined ? [] : [about]), ...takeBack, ...links, ...rules].some(({ ownerWords }) => ownerWords !== undefined);
      const said = !isQuoted || threadId === undefined ? null : await readOwnerWords(threadId, signal);
      const proofOf = (quote: string | undefined): FoundWords | null => quote === undefined || said === null || threadId === undefined ? null : findWords(quote, said, threadId);
      const anew = rules.filter(({ ownerWords }) => proofOf(ownerWords) !== null).map(({ text, detail = null }) => ({ text, detail }));
      const changed = saidAnew(lines(place), takeBack, anew);
      const all: { finding: Finding; what: string }[] = [
        ...(about === undefined ? [] : [{ finding: { what: "about" as const, text: about.text, said: proofOf(about.ownerWords) }, what: about.text }]),
        ...takeBack.filter(({ id }) => !changed.includes(id)).map(({ id, ownerWords }) => ({ finding: { what: "take_back" as const, id, said: proofOf(ownerWords) }, what: id })),
        ...links.map(({ ownerWords, ...link }) => ({ finding: { what: "link" as const, link, said: proofOf(ownerWords) }, what: link.address })),
        ...rules.map(({ ownerWords, ...rule }) => ({ finding: { what: "rule" as const, rule, said: proofOf(ownerWords) }, what: rule.text })),
      ];
      const result: Omit<PmNoteOnProjectCardOutput, "card"> = { noted: [], proposed: [], notNoted: [] };
      for (const { finding, what } of all) {
        const step = take(place, (now) => noteFinding(now, finding, nowFn()));
        if (step === null) continue;
        if (!step.ok) result.notNoted.push({ what: redactForProject(what), reasonCode: step.reasonCode, message: step.message });
        else if (step.isKnown !== true) (step.item.type === "rule" && step.item.state === "proposed" ? result.proposed : result.noted).push(wordsOf(step.item));
      }
      return { ...result, card: read(place) };
    },
    proposeFromChats(place, { links, rules }) {
      const findings: Finding[] = [
        ...links.map((link) => ({ what: "link" as const, link, said: null })),
        ...rules.map(({ said, ...rule }) => ({ what: "rule" as const, rule, said, isToldLater: true })),
      ];
      return findings.filter((finding) => take(place, (now) => noteFinding(now, finding, nowFn()))?.ok === true).length;
    },
    hasRoomFor: (place, noGos) => agreedAtSetup(lines(place), noGos, place.notes.file, nowFn()) !== null,
    takenOffBefore: (place, noGos) => takenOffBefore(lines(place), noGos),
    agreeAtSetup(place, noGos) {
      const agreed = agreedAtSetup(lines(place), noGos, place.notes.file, nowFn());
      if (agreed === null) throw new Error("The rules of the setup do not fit on the card.");
      for (const item of agreed.save) save(place, item);
      for (const key of place.keptAt.map(keyOfSection)) for (const id of ["about", ...agreed.drop]) repo.drop(key, id);
    },
  };
}
