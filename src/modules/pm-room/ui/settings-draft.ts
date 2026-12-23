/**
 * What the owner has changed on the settings page and not saved yet, kept apart from the saved settings. So a change
 * made elsewhere can come in at any time: it replaces what the owner has not touched and nothing else.
 */
import type { GitDeliverySettings, OrchestratorSettings, RoleModelBinding, SettingsUpdateInput } from "@/src/contracts/pm-schemas";
import { withChanges } from "../models/settings-changes";

/** Lists edited as text, one item per line. They stay text until they are saved, or an unfinished line would vanish. */
export type LineList = "slopFreeZones" | "envCatalogBindings";

export interface SettingsDraft {
  fields: Partial<Omit<OrchestratorSettings, "roleModels" | "gitDelivery" | LineList>>;
  roles: Record<string, RoleModelBinding | null>;
  git: Partial<GitDeliverySettings>;
  lines: Partial<Record<LineList, string>>;
}

export const NO_CHANGES: SettingsDraft = { fields: {}, roles: {}, git: {}, lines: {} };

export function hasChanges(draft: SettingsDraft): boolean {
  return Object.values(draft).some((part) => Object.keys(part).length > 0);
}

function itemsOf(text: string): string[] {
  return [...new Set(text.split("\n").map((line) => line.trim()).filter((line) => line !== ""))];
}

export function linesOf(saved: OrchestratorSettings, draft: SettingsDraft, list: LineList): string {
  return draft.lines[list] ?? saved[list].join("\n");
}

/** What is sent: the changes of the owner and nothing the page merely showed. */
export function changesOfDraft({ fields, roles, git, lines }: SettingsDraft): SettingsUpdateInput {
  return {
    ...fields,
    ...(Object.keys(roles).length === 0 ? {} : { roleModels: roles }),
    ...(Object.keys(git).length === 0 ? {} : { gitDelivery: git }),
    ...(lines.slopFreeZones === undefined ? {} : { slopFreeZones: itemsOf(lines.slopFreeZones) }),
    ...(lines.envCatalogBindings === undefined ? {} : { envCatalogBindings: itemsOf(lines.envCatalogBindings) }),
  };
}

/** What the page shows. */
export function withDraft<T extends OrchestratorSettings>(saved: T, draft: SettingsDraft): T {
  return withChanges(saved, changesOfDraft(draft));
}
