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

/** Where another reader is taken from: models the owner chose for judging. */
export const JUDGING_ROLES = ["code-critic", "spec-critic", "security-critic", "plan-critic", "merge-judge"] as const;

/**
 * The model for a reader of code. The owner's choice for the role stays unless its maker wrote the change; then the first
 * other judge from another maker reads it. Null when every judge the owner chose is an author.
 */
export function independentReader(own: RoleModel, others: readonly RoleModel[], authors: readonly string[]): RoleModel | null {
  const isAuthor = ({ providerId, model }: RoleModel): boolean => authors.includes(makerOfModel(providerId, model) ?? "");
  return [own, ...others].find((choice) => !isAuthor(choice)) ?? null;
}

/** Whether any setting of the owner lets another company read what the coder writes. */
export function codeCanBeReadByAnother(roleModels: Readonly<Record<string, RoleModel | null | undefined>>): boolean {
  const coder = roleModels["code-worker"];
  const judges = JUDGING_ROLES.flatMap((role) => roleModels[role] ?? []);
  if (!coder || judges.length === 0) return true;
  return independentReader(judges[0]!, judges.slice(1), [makerOfModel(coder.providerId, coder.model) ?? ""]) !== null;
}
