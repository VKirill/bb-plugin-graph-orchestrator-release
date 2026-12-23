import { z } from "zod";

/** Lies beside the notes of a project, so that people can read it. The program reads it, agents only see its answer. */
export const ARCHITECTURE_RULES_FILE = ".orchestrator/architecture.json";

const nameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,59}$/);
const patternSchema = z.string().min(1).max(300).refine((value) => !value.startsWith("/") && !value.split("/").includes(".."), "patterns are relative to the project");

/** Which part of the code may know which other part. */
export const architectureRulesSchema = z.strictObject({
  /** The first area whose pattern fits a file owns it. Files of no area are not checked. */
  areas: z.array(z.strictObject({
    name: nameSchema,
    files: z.array(patternSchema).min(1).max(30),
    /** Names of other areas. An area may always import itself. */
    mayImport: z.array(nameSchema).max(60),
    /** Packages it must not use, "node:*" and "@prisma/*" included. */
    mustNotUse: z.array(z.string().min(1).max(120)).max(60).default([]),
  })).min(1).max(60),
  /** Folders that stand side by side, such as "src/modules/*": others enter one only through the files named here. */
  modules: z.array(z.strictObject({
    folder: patternSchema.refine((value) => /^[^*]*\*[^*]*$/.test(value), "one star stands for the name of the module"),
    entries: z.array(patternSchema).max(20),
  })).max(20).default([]),
}).superRefine(({ areas }, context) => {
  const names = areas.map(({ name }) => name);
  for (const [index, area] of areas.entries()) {
    if (names.indexOf(area.name) !== index) context.addIssue({ code: "custom", message: area.name + " is named twice", path: ["areas", index, "name"] });
    for (const other of area.mayImport) {
      if (!names.includes(other)) context.addIssue({ code: "custom", message: other + " is no area", path: ["areas", index, "mayImport"] });
    }
  }
});
export type ArchitectureRules = z.infer<typeof architectureRulesSchema>;

const sentenceSchema = z.string().trim().min(1).max(600);

/** What the owner agreed to. The description of the layout is written over when it changes; the reason stays here. */
export const architectureDecisionSchema = z.strictObject({
  choice: sentenceSchema.describe("The architecture and its variant by name, with what it means in this project"),
  because: sentenceSchema.describe("The strongest reason, with what in the code shows it"),
  cost: sentenceSchema.describe("What it makes harder or slower"),
  rejected: z.array(sentenceSchema).max(5).describe("Each other choice that was considered, and why not"),
  reconsiderWhen: sentenceSchema.describe("The event that would reopen the question"),
});
export type ArchitectureDecision = z.infer<typeof architectureDecisionSchema>;

export const architectureBreachSchema = z.strictObject({
  file: z.string(),
  line: z.number().int().positive(),
  /** A file of the project or a package. */
  imports: z.string(),
  /** A sentence for the agent that has to repair it. */
  rule: z.string(),
});
export type ArchitectureBreach = z.infer<typeof architectureBreachSchema>;

export const checkArchitectureHostInputSchema = z.strictObject({
  workspacePath: z.string().min(1).max(4000),
  /** The folder of the owner. Its rules count when the commit has none, as most projects keep their notes out of git. */
  sourcePath: z.string().min(1).max(4000).nullable().default(null),
  /** Compare with this commit; without it everything that breaks a rule is listed. */
  baseCommit: z.string().regex(/^[0-9a-f]{7,64}$/i).nullable().default(null),
  /** What is looked at: a commit or a tree. The last commit when it is left out. */
  tree: z.string().regex(/^[0-9a-f]{7,64}$/i).nullable().default(null),
  /** Rules that are not written yet, to see what they would say. */
  rules: architectureRulesSchema.nullable().default(null),
});
export type CheckArchitectureHostInput = z.input<typeof checkArchitectureHostInputSchema>;

export const checkArchitectureHostOutputSchema = z.strictObject({
  /** `none`: the project has no rules, or no code yet. `unreadable`: it has rules that cannot be used. */
  state: z.enum(["none", "unreadable", "checked"]),
  problem: z.string().nullable(),
  /** Places that break a rule now, and before the change. */
  count: z.number().int().nonnegative(),
  countBefore: z.number().int().nonnegative().nullable(),
  /** Without a commit to compare with these are the first of all. */
  added: z.array(architectureBreachSchema),
  addedCount: z.number().int().nonnegative(),
  /** Areas no file belongs to: a slip in a pattern, or something that is still to come. */
  emptyAreas: z.array(z.string()),
  /** Source files outside every area. */
  uncoveredFiles: z.number().int().nonnegative(),
});
export type CheckArchitectureHostOutput = z.infer<typeof checkArchitectureHostOutputSchema>;
