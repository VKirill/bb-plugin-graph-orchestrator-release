/**
 * The card of a project. The hub keeps its lines, where no agent can write them, and with each one what the owner decided
 * last. What only stands in the files of the project is shown beside them. Pure: no input or output of its own.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { AgreedNoGo, ForOwner } from "@/src/contracts/pm-schemas";
import {
  type CardChange, type CardFindings, type CardLink, type CardLinkKind, type CardOrigin, type CardRefusal, type CardRule, cardLinkSchema, cardOriginSchema, cardRuleSchema,
  MOST_CHARS_OF_RULES, MOST_LINKS_OF_A_CARD, MOST_RULES_OF_A_CARD, type ProjectCard,
} from "@/src/contracts/project-card-schemas";
import { comparableWords } from "@/src/shared/comparable-words";
import { ONLY_WITH_YES, wordingsOfRule } from "@/src/shared/owner-rules";
import { holdsCredential, redactForProject } from "@/src/shared/redaction";

const keptShape = {
  /** A file may still say it, and no agent may bring it back. */
  isRemoved: z.boolean(),
  /** When the owner decided about this line last. What they said before that is no new decision. */
  decidedAt: z.number().int().positive().nullable(),
};
export const storedCardItemSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("about"), id: z.literal("about"), text: z.string().min(1), origin: cardOriginSchema }),
  z.strictObject({ type: z.literal("link"), ...cardLinkSchema.shape, ...keptShape }),
  z.strictObject({
    type: z.literal("rule"), ...cardRuleSchema.shape, ...keptShape,
    /** What it said before it was worded anew. Notes and old messages go on saying it that way. */
    earlierWords: z.array(z.string().min(1)),
  }),
]);
export type StoredCardItem = z.infer<typeof storedCardItemSchema>;
type StoredLink = Extract<StoredCardItem, { type: "link" }>;
type StoredRule = Extract<StoredCardItem, { type: "rule" }>;
type Line = StoredLink | StoredRule;

/** What the files of the project say. `file` is the page for agents. */
export interface NotesForCard { forOwner: ForOwner | null; productSummary: string; noGos: readonly string[]; file: string }

const NOWHERE = { at: null, file: null, threadId: null, words: null } as const;
const idOf = (type: "link" | "rule", identity: string): string => type + ":" + createHash("sha256").update(identity).digest("hex").slice(0, 16);

const KIND_BY_HOST: readonly [RegExp, CardLinkKind][] = [
  [/(?:^|\.)(?:github\.com|gitlab\.com|bitbucket\.org)$/, "code"],
  [/(?:^|\.)figma\.com$/, "design"],
  [/^(?:metrika\.yandex\.\w+|metrica\.yandex\.com|analytics\.google\.com|search\.google\.com|webmaster\.yandex\.\w+)$/, "analytics"],
  [/^admin\./, "admin"],
];

function kindOf({ hostname, pathname }: URL): CardLinkKind {
  if (hostname === "t.me") return /bot\/?$/i.test(pathname) ? "telegram_bot" : "telegram_channel";
  return KIND_BY_HOST.find(([host]) => host.test(hostname))?.[1] ?? (/^\/(?:wp-)?admin(?:\/|$)/.test(pathname) ? "admin" : "site");
}

const SECRET_IN_ADDRESS: CardRefusal = {
  reasonCode: "holds_a_secret", message: "The address holds a password or a key. Write it without them: every agent reads the card. Keys belong into the catalogue of keys.",
};

/** One address, however it was written: "@my_bot", "t.me/my_bot", "Site.ru". */
export function readAddress(written: string): { id: string; url: string; kind: CardLinkKind } | CardRefusal {
  const text = written.trim();
  if (holdsCredential(text)) return SECRET_IN_ADDRESS;
  const name = /^@(\w{4,32})$/.exec(text)?.[1];
  const full = name !== undefined ? "https://t.me/" + name : /^https?:\/\//i.test(text) ? text : "https://" + text;
  const isOtherKind = /^[a-z][\w+.-]*:/i.test(text) && !/^https?:\/\//i.test(text) && !/^[\w.-]+:\d+(?:\/|$)/.test(text);
  const address = /\s/.test(text) || isOtherKind || !URL.canParse(full) ? null : new URL(full);
  if (address === null || !address.hostname.includes(".")) {
    return { reasonCode: "not_an_address", message: "«" + text.slice(0, 80) + "» is no address. Write it like site.ru, https://site.ru/page or @my_bot." };
  }
  if (address.username !== "" || address.password !== "" || holdsCredential(address.href)) return SECRET_IN_ADDRESS;
  address.hostname = address.hostname.replace(/^(?:www\.)?(?:telegram\.me|t\.me)$/, "t.me");
  const url = address.pathname === "/" && address.search === "" && address.hash === "" ? address.origin : address.href;
  // Telegram does not tell upper and lower case apart, other sites may. Some name their pages after the "#".
  const place = (address.hostname === "t.me" ? address.pathname.toLowerCase() : address.pathname).replace(/\/$/, "");
  return { id: idOf("link", address.host.replace(/^www\./, "") + place + address.search + address.hash), url, kind: kindOf(address) };
}

type Words = Pick<CardRule, "text" | "detail"> & { earlierWords?: readonly string[] };
const allWordsOf = (rule: Words): string[] => [...wordingsOfRule(rule), ...(rule.earlierWords ?? []).flatMap((text) => wordingsOfRule({ text, detail: null }))];
const saysTheSame = (rule: Words, other: Words): boolean => {
  const words = new Set(allWordsOf(other));
  return allWordsOf(rule).some((wording) => words.has(wording));
};
const isRule = (item: StoredCardItem): item is StoredRule => item.type === "rule";
const isLink = (item: StoredCardItem): item is StoredLink => item.type === "link";

const idOfRule = (text: string): string => idOf("rule", comparableWords(text));
const findRule = (rules: readonly StoredRule[], words: Words): StoredRule | undefined => rules.find((rule) => saysTheSame(rule, words));
/** The same line in other words. Its ID stays, and what it said before is not forgotten. */
function wordedAnew(known: StoredRule, { text, detail }: Pick<CardRule, "text" | "detail">): Pick<StoredRule, "id" | "text" | "detail" | "earlierWords"> {
  const now = new Set(wordingsOfRule({ text, detail }));
  const before = [known.text, ...(known.detail === null ? [] : [known.detail]), ...known.earlierWords].filter((earlier) => !now.has(comparableWords(earlier)));
  return { id: known.id, text, detail, earlierWords: [...new Set(before)] };
}

type LineOfNotes = Pick<CardRule, "kind" | "text" | "detail">;

/** Those of the files that the hub knows nothing about. A password in one of them must not get onto the card. */
function rulesOfNotes({ forOwner, noGos, file }: NotesForCard, kept: readonly StoredRule[]): StoredRule[] {
  const ofPage = noGos.map((noGo): LineOfNotes => noGo.startsWith(ONLY_WITH_YES)
    ? { text: noGo.slice(ONLY_WITH_YES.length), kind: "ask_first", detail: null } : { text: noGo, kind: "never", detail: null });
  const agreed = forOwner?.noGos ?? [];
  const pairs = agreed.flatMap((noGo): LineOfNotes[] => typeof noGo === "string" ? [] : [{ text: noGo.text, kind: noGo.kind, detail: noGo.forAgents }]);
  // Without pairs nobody knows which line of the page an older sentence for the owner means, and each would stand there twice.
  const lines = pairs.length === agreed.length ? [...pairs, ...ofPage] : agreed.map((noGo): LineOfNotes => ({ text: typeof noGo === "string" ? noGo : noGo.text, kind: "never", detail: null }));
  return lines.map((line) => ({ ...line, text: redactForProject(line.text), detail: line.detail === null ? null : redactForProject(line.detail) }))
    .filter((line, index, all) => findRule(kept, line) === undefined && !all.slice(0, index).some((earlier) => saysTheSame(earlier, line)))
    .map((line) => ({ type: "rule", id: idOfRule(line.text), ...line, state: "holds", origin: { ...NOWHERE, by: "notes", file }, isRemoved: false, decidedAt: null, earlierWords: [] }));
}

export interface CardLines {
  about: string | null;
  /** When the owner wrote or said the description. Null while it is that of the notes. */
  aboutAt: number | null;
  links: StoredLink[];
  rules: StoredRule[];
}

/** Of lines that say the same, the one the owner decided about last. Which folder keeps it says nothing about that. */
function latestOf<Kept extends Line>(lines: readonly Kept[], isSame: (line: Kept, other: Kept) => boolean): Kept[] {
  const age = ({ decidedAt }: Kept): number => decidedAt ?? 0;
  return lines.filter((line, index) => !lines.some((other, at) => at !== index && isSame(line, other) && (age(other) > age(line) || (age(other) === age(line) && at < index))));
}

export function linesOf(stored: readonly StoredCardItem[], notes: NotesForCard): CardLines {
  const rules = latestOf(stored.filter(isRule), saysTheSame);
  const written = stored.flatMap((item) => item.type === "about" ? [item] : [])[0];
  const about = (written?.text ?? notes.forOwner?.goal ?? notes.productSummary).trim();
  return {
    about: about === "" ? null : about, aboutAt: written?.origin.at ?? null,
    links: latestOf(stored.filter(isLink), (link, other) => link.id === other.id),
    rules: [...rulesOfNotes(notes, rules), ...rules],
  };
}

const shownLink = ({ type: _, isRemoved: __, decidedAt: ___, ...link }: StoredLink): CardLink => link;
const shownRule = ({ type: _, isRemoved: __, decidedAt: ___, earlierWords: ____, ...rule }: StoredRule): CardRule => rule;

export function cardOf({ about, links, rules }: CardLines): ProjectCard {
  const held = rules.filter(({ isRemoved }) => !isRemoved).map(shownRule);
  return {
    about, links: links.filter(({ isRemoved }) => !isRemoved).map(shownLink),
    rules: [...held.filter(({ state }) => state === "proposed"), ...held.filter(({ state }) => state === "holds")],
    takenBack: rules.filter(({ isRemoved }) => isRemoved).map(({ id, text, detail }) => ({ id, text, detail })),
    removedLinks: links.filter(({ isRemoved }) => isRemoved).map(({ id, url }) => ({ id, url })),
  };
}
export const cardFrom = (stored: readonly StoredCardItem[], notes: NotesForCard): ProjectCard => cardOf(linesOf(stored, notes));

/** `isKnown`: the card said it already, only the day of the last decision is another one. */
export type CardStep = { ok: true; item: StoredCardItem; isKnown?: true } | ({ ok: false } & CardRefusal);
const refused = (refusal: CardRefusal): CardStep => ({ ok: false, ...refusal });
const NOT_ON_THE_CARD: CardRefusal = { reasonCode: "not_on_the_card", message: "This line is no longer on the card. Read the card again." };
const TOO_MANY_LINKS: CardRefusal = { reasonCode: "card_is_full", message: "The card holds " + String(MOST_LINKS_OF_A_CARD) + " links already. Remove one first." };
const TOO_MANY_RULES: CardRefusal = {
  reasonCode: "card_is_full", message: "The card holds as many rules as every agent can be given. Take back those that are no longer needed, or say several in one.",
};
const HOLDS_A_SECRET: CardRefusal = {
  reasonCode: "holds_a_secret", message: "The text holds a password or a key. Name it instead of writing it: every agent reads the card.",
};

const charsOf = ({ text, detail }: Pick<CardRule, "text" | "detail">): number => text.length + (detail?.length ?? 0);

/** Those the same message says anew. The line is changed then; taken off first, it would be off for good. */
export function saidAnew({ rules }: CardLines, takeBack: readonly { id: string }[], anew: readonly Pick<CardRule, "text" | "detail">[]): string[] {
  return takeBack.flatMap(({ id }) => anew.some((words) => findRule(rules, words)?.id === id) ? [id] : []);
}

/** Whether these rules can be given to every agent whole. Lines of the files are told as they always were, with their file. */
export function fits(rules: readonly Pick<StoredRule, "text" | "detail" | "state" | "origin" | "isRemoved">[]): boolean {
  const kept = rules.filter(({ isRemoved, origin }) => !isRemoved && origin.by !== "notes");
  return kept.length <= MOST_RULES_OF_A_CARD && kept.filter(({ state }) => state === "holds").reduce((sum, rule) => sum + charsOf(rule), 0) <= MOST_CHARS_OF_RULES;
}

const aboutStep = (text: string, origin: CardOrigin): CardStep => holdsCredential(text) ? refused(HOLDS_A_SECRET) : { ok: true, item: { type: "about", id: "about", text, origin } };

function linkStep({ links }: CardLines, link: StoredLink): CardStep {
  if (link.label !== null && holdsCredential(link.label)) return refused(HOLDS_A_SECRET);
  const others = links.filter(({ id, isRemoved }) => !isRemoved && id !== link.id);
  return others.length >= MOST_LINKS_OF_A_CARD ? refused(TOO_MANY_LINKS) : { ok: true, item: link };
}

function ruleStep({ rules }: CardLines, rule: StoredRule): CardStep {
  if ([rule.text, rule.detail ?? ""].some(holdsCredential)) return refused(HOLDS_A_SECRET);
  return fits([...rules.filter(({ id }) => id !== rule.id), rule]) ? { ok: true, item: rule } : refused(TOO_MANY_RULES);
}

const newRule = (rule: Pick<CardRule, "kind" | "text" | "detail" | "state" | "origin">, decidedAt: number | null): StoredRule =>
  ({ type: "rule", id: idOfRule(rule.text), ...rule, isRemoved: false, decidedAt, earlierWords: [] });

/** What the owner does on the screen: their press is their word. */
export function changeCard(lines: CardLines, change: CardChange, nowMs: number): CardStep {
  const byOwner: CardOrigin = { ...NOWHERE, by: "owner", at: nowMs };
  const find = (id: string): Line | undefined => [...lines.links, ...lines.rules].find((line) => line.id === id);
  switch (change.do) {
    case "write_about": return aboutStep(change.text, byOwner);
    case "add_link": {
      const address = readAddress(change.address);
      return "reasonCode" in address ? refused(address) : linkStep(lines, {
        type: "link", id: address.id, kind: change.kind ?? address.kind, url: address.url, label: change.label ?? null, origin: byOwner, isNew: false, isRemoved: false, decidedAt: nowMs,
      });
    }
    case "add_rule": {
      const known = findRule(lines.rules, { text: change.text, detail: null });
      const rule = newRule({ kind: change.kind, text: change.text, detail: known?.detail ?? null, state: "holds", origin: byOwner }, nowMs);
      return ruleStep(lines, known === undefined ? rule : { ...rule, ...wordedAnew(known, rule) });
    }
    case "remove": {
      const line = find(change.id);
      return line === undefined || line.isRemoved ? refused(NOT_ON_THE_CARD) : { ok: true, item: { ...line, isRemoved: true, decidedAt: nowMs } };
    }
    case "bring_back": {
      const line = find(change.id);
      if (line === undefined || !line.isRemoved) return refused(NOT_ON_THE_CARD);
      const back = { ...line, isRemoved: false, decidedAt: nowMs };
      return back.type === "link" ? linkStep(lines, back) : ruleStep(lines, back);
    }
    case "keep": {
      const line = find(change.id);
      if (line === undefined || line.isRemoved) return refused(NOT_ON_THE_CARD);
      return line.type === "link" ? { ok: true, item: { ...line, isNew: false, decidedAt: nowMs } } : ruleStep(lines, { ...line, state: "holds", decidedAt: nowMs });
    }
  }
}

/** Where and when the owner said something, as the program found it. */
export interface FoundWords { at: number | null; threadId: string; words: string }

export type Finding =
  | { what: "about"; text: string; said: FoundWords | null }
  | { what: "link"; link: Omit<CardFindings["links"][number], "ownerWords">; said: FoundWords | null }
  /** `isToldLater`: somebody read the chat afterwards, so also words that were found only propose. */
  | { what: "rule"; rule: Omit<CardFindings["rules"][number], "ownerWords">; said: FoundWords | null; isToldLater?: boolean }
  | { what: "take_back"; id: string; said: FoundWords | null };

const NOT_SAID: CardRefusal = {
  reasonCode: "not_said_by_the_owner",
  message: "Only the owner changes this, and no sentence of theirs was found in this chat that is newer than their last decision. Quote it whole, or ask them to do it on the tab «Проект».",
};
const TAKEN_BACK: CardRefusal = {
  reasonCode: "taken_back_by_the_owner", message: "The owner took this off the card. A rule like that binds nobody: take it out of the files that still say it.",
};

/** The words that decide now. What the owner had said before they pressed a button is settled by the button. */
function heardSince(said: FoundWords | null, decidedAt: number | null): FoundWords | null {
  return said !== null && (decidedAt === null || (said.at !== null && said.at > decidedAt)) ? said : null;
}

/** At a setup the owner agreed to all rules together, so what they had said about any of them before is settled. */
const lastSetupOf = ({ rules }: CardLines): number => Math.max(0, ...rules.map(({ origin, decidedAt }) => origin.by === "setup" ? decidedAt ?? 0 : 0));

/**
 * What an agent brings. It holds only when the program found the words of the owner for it; without them a rule is a
 * proposal. Null when the card says it already.
 */
export function noteFinding(lines: CardLines, finding: Finding, nowMs: number): CardStep | null {
  switch (finding.what) {
    case "about":
      if (lines.about === finding.text) return null;
      return heardSince(finding.said, lines.aboutAt) === null ? refused(NOT_SAID) : aboutStep(finding.text, { ...finding.said!, by: "owner", file: null });
    case "take_back": {
      const line = [...lines.links, ...lines.rules].find(({ id, isRemoved }) => id === finding.id && !isRemoved);
      if (line === undefined) return refused(NOT_ON_THE_CARD);
      const heard = heardSince(finding.said, line.decidedAt);
      return heard === null ? refused(NOT_SAID) : { ok: true, item: { ...line, isRemoved: true, decidedAt: heard.at ?? nowMs } };
    }
    case "link": {
      const address = readAddress(finding.link.address);
      if ("reasonCode" in address) return refused(address);
      const known = lines.links.find(({ id }) => id === address.id);
      const heard = heardSince(finding.said, known?.decidedAt ?? null);
      if (known !== undefined && heard === null) return known.isRemoved ? refused(TAKEN_BACK) : null;
      if (known !== undefined && !known.isRemoved && !known.isNew) return null;
      return linkStep(lines, {
        type: "link", id: address.id, kind: finding.link.kind ?? address.kind, url: address.url, label: finding.link.label ?? null, isNew: heard === null, isRemoved: false,
        origin: heard === null ? { ...NOWHERE, by: "agent", at: nowMs, file: finding.link.file ?? null } : { ...heard, by: "owner", file: null },
        decidedAt: heard === null ? null : heard.at ?? nowMs,
      });
    }
    case "rule": {
      const { rule, isToldLater } = finding;
      const words = { text: rule.text, detail: rule.detail ?? null };
      const known = findRule(lines.rules, words);
      const heard = isToldLater === true ? null : heardSince(finding.said, Math.max(known?.decidedAt ?? 0, lastSetupOf(lines)) || null);
      if (heard === null && known !== undefined) return known.isRemoved ? refused(TAKEN_BACK) : null;
      if (heard !== null) {
        const origin: CardOrigin = { ...heard, by: "owner", file: null };
        const decidedAt = heard.at ?? nowMs;
        if (known === undefined) return ruleStep(lines, newRule({ ...words, kind: rule.kind, state: "holds", origin }, decidedAt));
        if (!known.isRemoved && known.state === "holds" && known.kind === rule.kind && wordingsOfRule(known).includes(comparableWords(words.text))) return { ok: true, item: { ...known, decidedAt }, isKnown: true };
        // Said differently now, or wanted again. The wording for agents stays with it unless a new one was brought.
        return ruleStep(lines, { ...known, ...wordedAnew(known, { text: words.text, detail: words.detail ?? known.detail }), kind: rule.kind, state: "holds", origin, isRemoved: false, decidedAt });
      }
      return ruleStep(lines, newRule({
        ...words, kind: rule.kind, state: "proposed",
        origin: finding.said !== null ? { ...finding.said, by: "owner", file: null }
          : { ...NOWHERE, by: "agent", at: rule.writtenOn !== undefined ? Date.parse(rule.writtenOn) : rule.file === undefined ? nowMs : null, file: rule.file ?? null },
      }, null));
    }
  }
}

/** No-Gos of a setup that the owner took off the card. Notes still say them, and an agent carries them over with the rest. */
export const takenOffBefore = <NoGo extends Pick<AgreedNoGo, "text" | "forAgents">>({ rules }: Pick<CardLines, "rules">, noGos: readonly NoGo[]): NoGo[] =>
  noGos.filter(({ text, forAgents }) => findRule(rules, { text, detail: forAgents })?.isRemoved === true);

/**
 * The owner agreed to the summary of a setup. What it says holds from now on, in both wordings, also what was only proposed;
 * a rule of an earlier setup that it no longer says goes. What the owner took off themselves stays off. Null when they do not
 * all fit beside the others.
 */
export function agreedAtSetup({ rules }: CardLines, noGos: readonly AgreedNoGo[], file: string, nowMs: number): { save: StoredRule[]; drop: string[] } | null {
  const off = takenOffBefore({ rules }, noGos);
  const save = noGos.filter((noGo) => !off.includes(noGo)).map(({ text, kind, forAgents }): StoredRule => {
    const rule = newRule({ text, kind, detail: forAgents, state: "holds", origin: { ...NOWHERE, by: "setup", at: nowMs, file } }, nowMs);
    const known = findRule(rules, rule);
    return known === undefined ? rule : { ...rule, ...wordedAnew(known, rule) };
  });
  const ids = new Set(save.map(({ id }) => id));
  const drop = rules.filter(({ id, origin, isRemoved }) => origin.by === "setup" && !isRemoved && !ids.has(id)).map(({ id }) => id);
  return fits([...rules.filter(({ id }) => !ids.has(id) && !drop.includes(id)), ...save]) ? { save, drop } : null;
}

/** Shorter ones stand in any chat and prove nothing. */
const SHORTEST_PROOF = 10;
/** What only leads into a sentence may be missing in the quote: "и никогда не…". Not "чтобы": "я против того, чтобы…". */
const LEADS_IN = /^(?:(?:и|а|но|ну|да|вот|кстати|так|значит|пожалуйста|and|but|so|please)\s+)+/;
/** Quotes, brackets, dashes and colons end none: in «сними правило: "не менять цены"» the rule is only named. */
const clausesOf = (text: string): string[] => text.split(/[.!?…;,\n]/).map((part) => comparableWords(part).replace(LEADS_IN, "")).filter((part) => part !== "");

/**
 * The words an agent quotes, looked up in what the owner really wrote and pressed. A part of a sentence proves nothing:
 * "запрещать пробные фото" stands in "не надо запрещать пробные фото" too.
 */
export function findWords(quote: string, said: readonly { text: string; at: number | null; asked?: string }[], threadId: string): FoundWords | null {
  const wanted = clausesOf(quote);
  if (wanted.join(" ").length < SHORTEST_PROOF) return null;
  const found = said.find(({ text }) => {
    const clauses = clausesOf(text);
    return clauses.some((_, start) => wanted.every((clause, index) => clauses[start + index] === clause));
  });
  return found === undefined ? null : { at: found.at, threadId, words: redactForProject((found.asked === undefined ? "" : found.asked + " — ") + quote.trim()).slice(0, 400) };
}
