/** Words by which a model or its provider names the company that trained it. The model says more than the provider. */
const MAKERS: ReadonlyArray<readonly [maker: string, words: RegExp]> = [
  ["anthropic", /claude|anthropic|(?:^|[-_/.\s])(?:opus|sonnet|haiku|fable)(?:$|[-_/.\s])/],
  ["openai", /gpt|openai|codex|(?:^|[-_/.:\s])o[134](?:$|[-_/.:\s])/],
  ["google", /gemini|gemma|google|antigravity/],
  ["cognition", /(?:^|[-_/.\s])swe(?:$|[-_/.\s])|devin|cognition/],
  ["meta", /muse|llama|(?:^|[-_/.\s])meta(?:$|[-_/.\s])/],
  ["zhipu", /glm|zhipu|zcode/],
  ["alibaba", /qwen|alibaba/],
  ["deepseek", /deepseek/],
  ["moonshot", /kimi|moonshot/],
  ["xai", /grok|(?:^|[-_/.\s])xai(?:$|[-_/.\s])/],
];

/**
 * Who trained a model. Two models of one maker miss the same things, whatever provider runs them: `gpt-6` through Pi and
 * through Codex is one maker. An unknown model counts as a maker of its own, and null says that nothing is known.
 */
export function makerOfModel(providerId: string | null | undefined, model: string | null | undefined): string | null {
  for (const text of [model, providerId]) {
    const words = (text ?? "").trim().toLowerCase();
    const found = MAKERS.find(([, pattern]) => pattern.test(words));
    if (found !== undefined) return found[0];
  }
  return (model ?? "").trim() !== "" ? "model:" + model!.trim().toLowerCase() : null;
}

/** The settings of one role: which model answers for it. */
export interface RoleModel {
  providerId: string;
  model: string;
  reasoningLevel?: string | undefined;
  serviceTier?: string | undefined;
}

/** Whoever writes or repairs code. The coder stands first: the others follow the first one that is chosen. */
export const WRITING_ROLES = ["code-worker", "frontend-worker", "fixer", "fixer-strong"] as const;

const CRITIC_ROLES = ["code-critic", "spec-critic", "security-critic", "plan-critic", "merge-judge"] as const;

/**
 * Where another reader is taken from, in this order: models for judging, then models for writing. The writers are needed
 * after the stronger repair, which the judges' company wrote: then the first writer's company reads it.
 */
export const JUDGING_ROLES = [...CRITIC_ROLES, ...WRITING_ROLES] as const;

/**
 * The model for a reader of code. The owner's choice for the role stays unless its maker wrote the change; then the first
 * other judge from another maker reads it. Null when every judge the owner chose is an author.
 */
export function independentReader(own: RoleModel, others: readonly RoleModel[], authors: readonly string[]): RoleModel | null {
  const isAuthor = ({ providerId, model }: RoleModel): boolean => authors.includes(makerOfModel(providerId, model) ?? "");
  return [own, ...others].find((choice) => !isAuthor(choice)) ?? null;
}

/** Whether the settings let another company read the code, whichever of the writing roles wrote it. */
export function codeCanBeReadByAnother(roleModels: Readonly<Record<string, RoleModel | null | undefined>>): boolean {
  // With no judge named there is nothing to say: BB picks who reads.
  if (CRITIC_ROLES.every((role) => (roleModels[role] ?? null) === null)) return true;
  const [first, ...others] = JUDGING_ROLES.flatMap((role) => roleModels[role] ?? []);
  return first === undefined || WRITING_ROLES.flatMap((role) => roleModels[role] ?? [])
    .every(({ providerId, model }) => independentReader(first, others, [makerOfModel(providerId, model) ?? ""]) !== null);
}
