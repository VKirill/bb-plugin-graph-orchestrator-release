import { z } from "zod";

/**
 * What the orchestrator takes from `.ai-factory/config.yaml`. The file belongs to AI Factory and its owner; it is only
 * read here. How work is delivered is no part of it: agents and pull requests can change a file of the repository.
 */
export const aiFactoryConfigSchema = z.strictObject({
  /** Set when the file is there and cannot be used. Everything else then has its default. */
  problem: z.string().nullable(),
  /** The language agents talk to the owner in, and the one they write files in. Codes such as "ru". */
  chatLanguage: z.string().nullable(),
  docsLanguage: z.string().nullable(),
  baseBranch: z.string().nullable(),
  paths: z.strictObject({
    description: z.string(), architecture: z.string(), roadmap: z.string(), rules: z.string(), baseRules: z.string(),
  }),
});
export type AiFactoryConfig = z.infer<typeof aiFactoryConfigSchema>;

/** Where its notes lie when nobody chose other places. */
export const USUAL_AI_FACTORY_PATHS: AiFactoryConfig["paths"] = {
  description: ".ai-factory/DESCRIPTION.md",
  architecture: ".ai-factory/ARCHITECTURE.md",
  roadmap: ".ai-factory/ROADMAP.md",
  rules: ".ai-factory/RULES.md",
  baseRules: ".ai-factory/rules/base.md",
};
