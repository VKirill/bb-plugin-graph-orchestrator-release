/** The card of a project: what it is, where it is found, and what the owner allows. A person reads and corrects it; agents read it too. */
import { z } from "zod";

export const MOST_LINKS_OF_A_CARD = 40;
export const MOST_RULES_OF_A_CARD = 25;
/** All rules the hub keeps that hold, together: every agent of a run gets each of them whole, so the limit has to be here. */
export const MOST_CHARS_OF_RULES = 2000;

export const cardLinkKindSchema = z.enum(["site", "telegram_bot", "telegram_channel", "admin", "analytics", "code", "design", "other"]);
export type CardLinkKind = z.infer<typeof cardLinkKindSchema>;

/** "never": agents do not do it. "ask_first": only after a yes of the owner. */
export const cardRuleKindSchema = z.enum(["never", "ask_first"]);
export type CardRuleKind = z.infer<typeof cardRuleKindSchema>;

export const cardAboutTextSchema = z.string().trim().min(1).max(400);
/** What people write: "site.ru", "@my_bot", "https://t.me/my_bot". The program makes one address of it. */
export const cardAddressSchema = z.string().trim().min(1).max(500);
export const cardLinkLabelSchema = z.string().trim().min(1).max(80);
export const cardRuleTextSchema = z.string().trim().min(1).max(300);
export const cardRuleDetailSchema = z.string().trim().min(1).max(400);

/**
 * Who a line comes from. It is the program that says "owner": it found their words in the chat, or they pressed the button
 * themselves. "setup": agreed on with the summary of a setup. "notes": it stands in the files of the project, and nobody
 * knows who put it there. An agent can only be believed for "agent".
 */
export const cardOriginSchema = z.strictObject({
  by: z.enum(["owner", "setup", "notes", "agent"]),
  /** When it was said, or written into the file it was found in. Null when nobody knows. */
  at: z.number().int().positive().nullable(),
  /** The file it was found in, relative to the project. */
  file: z.string().min(1).max(300).nullable(),
  /** The chat it was said in. */
  threadId: z.string().min(1).nullable(),
  /** The words of the owner it rests on. */
  words: z.string().min(1).max(400).nullable(),
});
export type CardOrigin = z.infer<typeof cardOriginSchema>;

const cardItemIdSchema = z.string().regex(/^(?:link|rule):[0-9a-f]{16}$/);

export const cardLinkSchema = z.strictObject({
  id: cardItemIdSchema,
  kind: cardLinkKindSchema,
  /** A Russian address is up to six times as long as it was typed. */
  url: z.url({ protocol: /^https?$/ }).max(4000),
  /** Null for a link whose kind says enough. */
  label: cardLinkLabelSchema.nullable(),
  origin: cardOriginSchema,
  /** Found by an agent and not looked at by the owner yet. */
  isNew: z.boolean(),
});
export type CardLink = z.infer<typeof cardLinkSchema>;

export const cardRuleSchema = z.strictObject({
  id: cardItemIdSchema,
  kind: cardRuleKindSchema,
  /** In the language of the owner. Only what is written on the card has a limit: a line of a file is shown as it is. */
  text: z.string().min(1),
  /** The same for agents: names of files, settings and commands. */
  detail: z.string().min(1).nullable(),
  /** Only a rule that holds stops anybody. What an agent proposes waits for the owner. */
  state: z.enum(["holds", "proposed"]),
  origin: cardOriginSchema,
});
export type CardRule = z.infer<typeof cardRuleSchema>;

export const projectCardSchema = z.strictObject({
  about: cardAboutTextSchema.nullable(),
  links: z.array(cardLinkSchema),
  rules: z.array(cardRuleSchema),
  /** Rules the owner took back. A file may still say them, so agents are told. */
  takenBack: z.array(cardRuleSchema.pick({ id: true, text: true, detail: true })),
  /** Links the owner took off, to bring one back that was meant to stay. */
  removedLinks: z.array(cardLinkSchema.pick({ id: true, url: true })),
});
export type ProjectCard = z.infer<typeof projectCardSchema>;

/** What the owner does with the card on the screen. */
export const cardChangeSchema = z.discriminatedUnion("do", [
  z.strictObject({ do: z.literal("write_about"), text: cardAboutTextSchema }),
  z.strictObject({ do: z.literal("add_link"), kind: cardLinkKindSchema.optional(), address: cardAddressSchema, label: cardLinkLabelSchema.optional() }),
  z.strictObject({ do: z.literal("add_rule"), kind: cardRuleKindSchema, text: cardRuleTextSchema }),
  /** A proposed rule holds from now on, a link that was found is no longer new. */
  z.strictObject({ do: z.literal("keep"), id: cardItemIdSchema }),
  /** It goes from the card, and no agent brings it back. */
  z.strictObject({ do: z.literal("remove"), id: cardItemIdSchema }),
  /** A line that was removed stands there again as it was: a proposal stays a proposal. */
  z.strictObject({ do: z.literal("bring_back"), id: cardItemIdSchema }),
]);
export type CardChange = z.infer<typeof cardChangeSchema>;

/** Why a line did not come onto the card, in a sentence that says what to do. */
export const cardRefusalSchema = z.strictObject({
  reasonCode: z.enum(["not_an_address", "holds_a_secret", "card_is_full", "not_on_the_card", "not_said_by_the_owner", "taken_back_by_the_owner", "no_folder"]),
  message: z.string().min(1),
});
export type CardRefusal = z.infer<typeof cardRefusalSchema>;

/** What an agent brings: what it found, or what the owner just said. */
const ownerSaidSchema = z.string().trim().min(3).max(1000).describe(
  "The owner's own sentence from this chat, whole and letter by letter, or the text of the option they pressed. The program looks it up; without it, with a part of a sentence, or when it is not found, a rule is only proposed",
);
export const cardFindingsSchema = z.strictObject({
  about: z.strictObject({ text: cardAboutTextSchema, ownerWords: ownerSaidSchema }).optional().describe("Only when the owner corrected what the project is"),
  links: z.array(z.strictObject({
    address: cardAddressSchema.describe("Public addresses of this very project: its site, its bot, its channel. No password, no key"),
    kind: cardLinkKindSchema.optional().describe("Only when the address does not say it"),
    label: cardLinkLabelSchema.optional().describe("In the owner's language, only when the kind does not say enough"),
    ownerWords: ownerSaidSchema.optional(),
    file: z.string().trim().min(1).max(300).optional().describe("The file it stands in"),
  })).max(20).default([]),
  rules: z.array(z.strictObject({
    kind: cardRuleKindSchema,
    text: cardRuleTextSchema.describe("One rule in the owner's language and everyday words"),
    detail: cardRuleDetailSchema.optional().describe("The same for agents: names of files, settings, commands"),
    ownerWords: ownerSaidSchema.optional(),
    file: z.string().trim().min(1).max(300).optional().describe("The file it was found in, relative to the project"),
    writtenOn: z.iso.date().optional().describe("The day it came into that file, from git"),
  })).max(20).default([]),
  takeBack: z.array(z.strictObject({ id: cardItemIdSchema, ownerWords: ownerSaidSchema })).max(20).default([])
    .describe("Lines of the card the owner no longer wants. Only with their words. To say a rule differently, take the old one back and add the new one in the same call"),
});
export type CardFindings = z.infer<typeof cardFindingsSchema>;
