import type { ComposerDraftReplacement, ComposerInsertPart, ComposerMention } from "@get-bb/plugin-sdk/app";
import { SETUP_SKILL, SETUP_SKILL_CALL } from "../models/ready-requests";

/** As BB's own menu writes it, where a skill of a plugin counts as one of the user. */
const PILL: ComposerMention = {
  kind: "command", trigger: "/", name: SETUP_SKILL, source: "skill", origin: "user", argumentHint: null,
  label: SETUP_SKILL, from: 0, to: SETUP_SKILL_CALL.length,
};

const beginsWithSkill = (text: string): boolean => text.startsWith(SETUP_SKILL_CALL + " ");

/** A ready text for an empty field, its skill as a pill. */
export const asDraft = (text: string): ComposerDraftReplacement => ({ text, mentions: beginsWithSkill(text) ? [PILL] : [] });

/** The same to be put into a field, or into a new chat. */
export const asParts = (text: string): string | ComposerInsertPart[] => (beginsWithSkill(text) ? [PILL, text.slice(SETUP_SKILL_CALL.length)] : text);
