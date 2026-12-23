/**
 * A section: one folder on one machine. A project of BB such as "Клиенты" is only a folder with many repositories, so
 * what the owner sets there and what a run learns belongs to one of them and not to the project.
 */
import { z } from "zod";

const folderSchema = z.string().min(1).max(4000);

/** What the machine says about a folder when it is asked for its section. */
export const sectionPlaceSchema = z.strictObject({
  /** The folder of the owner. A further worktree of a repository belongs to the section of its main checkout. */
  folder: folderSchema,
  /** The top of the repository around it: what is marked there as costly counts here too. Null when there is none above. */
  top: folderSchema.nullable(),
});
export type SectionPlace = z.infer<typeof sectionPlaceSchema>;

/** Marked, so that nobody takes the folder of a chat or the copy of a run for a section: only its machine can name it. */
export const sectionSchema = z.strictObject({
  projectId: z.string().min(1),
  hostId: z.string().min(1),
  ...sectionPlaceSchema.shape,
}).brand<"Section">();
export type Section = z.infer<typeof sectionSchema>;

/** Without a folder only what holds for the whole project of BB can be said. */
export const wholeProjectSchema = z.strictObject({ projectId: z.string().min(1), hostId: z.null(), folder: z.null() });
export type WholeProject = z.infer<typeof wholeProjectSchema>;

export const sectionOrProjectSchema = z.union([sectionSchema, wholeProjectSchema]);
export type SectionOrProject = z.infer<typeof sectionOrProjectSchema>;

export const MOST_FOLDERS_AT_ONCE = 200;

export const locateSectionsHostInputSchema = z.strictObject({ folders: z.array(folderSchema).min(1).max(MOST_FOLDERS_AT_ONCE) });
export type LocateSectionsHostInput = z.infer<typeof locateSectionsHostInputSchema>;

export const locateSectionsHostOutputSchema = z.strictObject({
  /** The section of each one, in the order asked. Null for a folder that is not there. */
  sections: z.array(sectionPlaceSchema.nullable()),
});
export type LocateSectionsHostOutput = z.infer<typeof locateSectionsHostOutputSchema>;

export const findConnectedHostInputSchema = locateSectionsHostInputSchema;
export type FindConnectedHostInput = LocateSectionsHostInput;
export const findConnectedHostOutputSchema = z.strictObject({
  /** Those of the folders asked for which the setup has written what they are for, there or at the top of their repository. */
  connected: z.array(folderSchema),
});
export type FindConnectedHostOutput = z.infer<typeof findConnectedHostOutputSchema>;

/** A section that is set up, for the owner to choose. */
export const connectedSectionSchema = z.strictObject({
  /** As BB shows it, with the sections around it: "Сайты / Торты". */
  name: z.string().min(1),
  hostId: z.string().min(1),
  folder: folderSchema,
});
export type ConnectedSection = z.infer<typeof connectedSectionSchema>;
export const listConnectedSectionsInputSchema = z.strictObject({ projectId: z.string().min(1) });
export const listConnectedSectionsOutputSchema = z.array(connectedSectionSchema);
