import { z } from "zod";

const MOST_PLACES = 10;
const MOST_PATHS_OF_A_PLACE = 20;

const pathSchema = z.string().trim().min(1).max(300)
  .refine((value) => !/^(?:[\\/~]|[A-Za-z]:)/.test(value) && !value.split(/[\\/]/).includes(".."), "paths are relative to the project");

/** Where a mistake costs most: the words the owner chose, and the files they mean. Words alone would raise no check. */
export const carefulPlaceSchema = z.strictObject({
  words: z.string().trim().min(1).max(200).describe("As the owner chose it on the card, in their language"),
  paths: z.array(pathSchema).min(1).max(MOST_PATHS_OF_A_PLACE).describe(
    "Files or folders that exist in this project, as narrow as they can be, for example src/billing/** or src/lib/prices.ts",
  ),
});
export type CarefulPlace = z.infer<typeof carefulPlaceSchema>;
export const carefulPlacesSchema = z.array(carefulPlaceSchema).min(1).max(MOST_PLACES);

export const coveredPathSchema = z.strictObject({
  path: z.string().min(1),
  /** Files for which it raises the checks. Tests and lock files count only when the path itself names them. */
  fileCount: z.number().int().nonnegative(),
  /** The first of them. */
  files: z.array(z.string()),
});
export type CoveredPath = z.infer<typeof coveredPathSchema>;

export const inspectCarefulPathsHostInputSchema = z.strictObject({
  workspacePath: z.string().min(1).max(4000),
  /** They are only compared with the names of files, so they may be written in any way the owner did in the settings. */
  paths: z.array(z.string().min(1)).min(1).max(1000),
});
export type InspectCarefulPathsHostInput = z.infer<typeof inspectCarefulPathsHostInputSchema>;
/** One entry per path, in the order they were asked. */
export const inspectCarefulPathsHostOutputSchema = z.array(coveredPathSchema);
export type InspectCarefulPathsHostOutput = z.infer<typeof inspectCarefulPathsHostOutputSchema>;
