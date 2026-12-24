import { z } from "zod";

/** For checks no manifest can tell: Roblox, Godot, a shell script. The owner's file; a run only reads it. */
export const OWN_CHECKS_FILE = ".orchestrator/checks.json";

const folderSchema = z.string().min(1).max(300)
  .refine((value) => !/^(?:[\\/]|[A-Za-z]:)/.test(value) && !value.split(/[\\/]/).includes(".."), "folders are relative to the project");

export const ownChecksFileSchema = z.strictObject({
  checks: z.array(z.strictObject({
    name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/),
    folder: folderSchema.default("."),
    /** The program and its arguments, one entry each. No shell reads them. */
    command: z.array(z.string().min(1).max(500)).min(1).max(40),
  })).max(20),
});

export const projectCheckKindSchema = z.enum(["typecheck", "lint", "test", "build"]);
export type ProjectCheckKind = z.infer<typeof projectCheckKindSchema>;

export const projectCheckSchema = z.strictObject({
  /** The name with its folder when that is not the top: "test", "pytest@services/api". */
  id: z.string().min(1),
  name: z.string().min(1),
  /** Decides how long it may take. */
  kind: projectCheckKindSchema,
  /** Relative to the project with "/", "." for its top. */
  folder: z.string().min(1),
  argv: z.array(z.string().min(1)).min(1),
  /** The command as people write it, without paths of this machine. */
  command: z.string().min(1),
  source: z.string().min(1),
  /**
   * Nobody promised that it is green before the change, so a failure is first compared with the starting code. False
   * for the four scripts of the top package.json, which always had to pass.
   */
  mayFailBefore: z.boolean(),
  /** What the start of the run declares for it: only this can be run there for comparison. Null when the change adds the check. */
  startArgv: z.array(z.string().min(1)).min(1).nullable(),
  /** The id of a check that runs this one as a part of itself; then this one does not run a second time. */
  coveredBy: z.string().min(1).optional(),
});
export type ProjectCheck = z.infer<typeof projectCheckSchema>;

export const uncheckedPartSchema = z.strictObject({
  id: z.string().min(1),
  folder: z.string().min(1),
  /** A plain sentence that also stands alone. */
  reason: z.string().min(1),
});
export type UncheckedPart = z.infer<typeof uncheckedPartSchema>;

export const inspectProjectChecksHostInputSchema = z.strictObject({
  /** Also the checks of folders the change does not touch: the last run of a big plan answers for all parts before it. */
  everyFolder: z.boolean().default(false),
  workspacePath: z.string().min(1).max(4000),
  /** The folder of the owner, when `workspacePath` is a copy of it: environments and notes that git does not know lie there. */
  sourcePath: z.string().min(1).max(4000).nullable().default(null),
  /**
   * The commit a run started from. What it declares holds, so a run cannot weaken its own checks. Null outside of a run.
   */
  startCommit: z.string().regex(/^(?:HEAD|[0-9a-f]{7,64})$/i).nullable().default(null),
  /**
   * For a round that a run of everything follows: a package with a "test:changed" runs only the tests of what changed
   * since this commit. Left out, the tests run whole.
   */
  changedBaseCommit: z.string().regex(/^[0-9a-f]{7,64}$/i).optional(),
});
export type InspectProjectChecksHostInput = z.input<typeof inspectProjectChecksHostInputSchema>;

export const inspectProjectChecksHostOutputSchema = z.strictObject({
  isUnderGit: z.boolean(),
  hasCommits: z.boolean(),
  /** Not looked at in a run, which does not need it. */
  isMainBranchOnServer: z.boolean().default(false),
  /** What is to run: with a start commit only the top and the folders the change touches. */
  checks: z.array(projectCheckSchema),
  /** Declared, and will not run. */
  notChecked: z.array(uncheckedPartSchema),
  /** Ids of checks in folders the change does not touch. */
  elsewhere: z.array(z.string()),
  /** The top manifest cannot be read, so nobody knows what the project declares. */
  problem: z.string().min(1).nullable(),
});
export type InspectProjectChecksHostOutput = z.infer<typeof inspectProjectChecksHostOutputSchema>;
