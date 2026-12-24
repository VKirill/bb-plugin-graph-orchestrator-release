/**
 * Which model does which work when the owner has not chosen one. Nothing of this is stored: it follows from what BB can
 * use at that moment, so a provider somebody signs out of, or a newer model, needs no change of the settings.
 */
import type { OrchestratorSettings, RoleModelBinding } from "@/src/contracts/pm-schemas";
import { makerOfModel, WRITING_ROLES } from "@/src/shared/model-maker";

/** All roles, by what a person would call the work. The settings show these four and the roles only on request. */
export const ROLE_GROUPS = {
  talk: ["pm-readonly", "research-arch", "research-patterns", "research-deps", "spec-architect"],
  code: WRITING_ROLES,
  check: ["code-critic", "spec-critic", "plan-critic", "security-critic", "visual-critic"],
  texts: ["content-writer", "content-editor", "marketing-strategist"],
} as const satisfies Record<string, readonly string[]>;

export type RoleGroup = keyof typeof ROLE_GROUPS;
export type ModelRole = (typeof ROLE_GROUPS)[RoleGroup][number];

export const MODEL_ROLES: readonly ModelRole[] = Object.values(ROLE_GROUPS).flat();

/** The model a provider recommends itself. Another of its models is never guessed: it may be old, weak or not paid for. */
export interface UsableModel {
  providerId: string;
  model: string;
  efforts: readonly string[];
  defaultEffort: string;
}

/** Tried most with this plugin. The others follow in the order of BB. */
const FIRST_PROVIDERS = ["claude-code", "codex"];

export function inOrderOfTrust(providerIds: readonly string[]): string[] {
  return [...FIRST_PROVIDERS.filter((id) => providerIds.includes(id)), ...providerIds.filter((id) => !FIRST_PROVIDERS.includes(id))];
}

const makerOf = ({ providerId, model }: Pick<UsableModel, "providerId" | "model">): string | null => makerOfModel(providerId, model);

/** Whether another provider would add nothing: there is somebody to write and somebody else to read. */
export function hasTwoMakers(usable: readonly UsableModel[], writer: RoleModelBinding | null = null): boolean {
  return new Set([...(writer === null ? [] : [writer]), ...usable].map(makerOf)).size > 1;
}

/**
 * The model the owner chose for writing, as long as somebody is signed in to its provider. Null when there is none: a choice
 * nobody can use any more stays where it was made and leads no other role.
 */
export const chosenWriter = (chosen: OrchestratorSettings["roleModels"], ready: readonly string[]): RoleModelBinding | null =>
  WRITING_ROLES.map((role) => chosen[role] ?? null).find((binding) => binding !== null && ready.includes(binding.providerId)) ?? null;

const STRONG = ["xhigh", "high"];
/** Writing and reading code: a fast model with a usual amount of thought, checked by another company. */
const USUAL = ["medium"];
/** Planning, talk and texts, where a mistake is not caught by a check. */
const DEEP = ["high"];

/** The effort asked for when the program picks the model of a role. */
export function effortsWanted(role: ModelRole): readonly string[] {
  if (role === "fixer-strong") return STRONG;
  const isCode = (ROLE_GROUPS.code as readonly string[]).includes(role) || (ROLE_GROUPS.check as readonly string[]).includes(role);
  return isCode && role !== "plan-critic" ? USUAL : DEEP;
}

/** Names providers give their quick and cheap models. */
const FAST_MODEL = /(?:^|[-_/.\s])(?:flash|mini|nano|lite|haiku|hydrogen|carbon|fast)(?:$|[-_/.:\s])/i;
const isFast = ({ model }: UsableModel): boolean => FAST_MODEL.test(model);

/** With one company only, what the first repair could not solve gets the same model with more thought, as far as it is known to have more. */
function withMoreThought(writer: RoleModelBinding, usable: readonly UsableModel[]): RoleModelBinding {
  const efforts = usable.find(({ providerId, model }) => providerId === writer.providerId && model === writer.model)?.efforts ?? [];
  const more = STRONG.find((effort) => efforts.includes(effort));
  return more !== undefined && efforts.indexOf(more) > efforts.indexOf(writer.reasoningLevel) ? { ...writer, reasoningLevel: more } : writer;
}

const bind = ({ providerId, model, efforts, defaultEffort }: UsableModel, wanted: readonly string[]): RoleModelBinding => ({
  providerId, model, reasoningLevel: wanted.find((effort) => efforts.includes(effort)) ?? defaultEffort,
});

/**
 * The model for every role the owner left open: whoever reads the code comes from another company than whoever writes it.
 * So all who write follow the one the owner chose for writing. The one exception is the stronger repair: what the first
 * repair could not solve goes to a strong model of the second company, and the writer's company reads that repair.
 * Null for a role means that BB decides, as it does for any chat. `ready` names every provider somebody is signed in to, also
 * one that was not asked for its models or did not answer.
 */
export function modelsForOpenRoles(
  chosen: OrchestratorSettings["roleModels"],
  usable: readonly UsableModel[],
  ready: readonly string[] = usable.map(({ providerId }) => providerId),
): Partial<Record<ModelRole, RoleModelBinding>> {
  const first = usable[0];
  if (first === undefined) return {};
  const writer = chosenWriter(chosen, ready) ?? bind(usable.find(isFast) ?? first, USUAL);
  const others = usable.filter((model) => makerOf(model) !== makerOf(writer));
  const second = others.find((model) => !isFast(model)) ?? others[0];
  const modelFor = (role: ModelRole): RoleModelBinding => {
    if (role === "fixer-strong") return second === undefined ? withMoreThought(writer, usable) : bind(second, effortsWanted(role));
    if ((ROLE_GROUPS.code as readonly string[]).includes(role)) return writer;
    return bind((ROLE_GROUPS.check as readonly string[]).includes(role) ? second ?? first : first, effortsWanted(role));
  };
  return Object.fromEntries(MODEL_ROLES.filter((role) => (chosen[role] ?? null) === null).map((role) => [role, modelFor(role)]));
}

/** A stage may ask for a role the settings do not name. */
const READ_AS: Readonly<Record<string, ModelRole>> = { "merge-judge": "spec-critic" };

export function modelOfRole(role: string, models: OrchestratorSettings["roleModels"]): RoleModelBinding | null {
  return models[role] ?? models[READ_AS[role] ?? role] ?? null;
}
