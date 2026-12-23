/** Everything the screens show about work, in one answer: the runs, the big plans and what waits for a yes. */
import { z } from "zod";
import { type BigPlan, bigPlanSchema } from "./big-plan-schemas";
import { type HandoffPipelineRecord, handoffPipelineRecordSchema } from "./handoff-schemas";
import { type DiscoveryBriefRecord, discoveryBriefRecordSchema } from "./pm-schemas";

export const workSchema = z.strictObject({
  /** Not ended, the waiting ones first. Texts for agents are cut out of every run and plan, because no screen shows them. */
  open: z.array(handoffPipelineRecordSchema),
  /** The latest first, with every one that still has to be released. */
  finished: z.array(handoffPipelineRecordSchema),
  /** There are finished runs that are not in the list. */
  isCut: z.boolean(),
  /** The latest first. */
  plans: z.array(bigPlanSchema),
  /** Proposals that wait for the owner. */
  proposals: z.array(discoveryBriefRecordSchema),
  /** What could not be read, with the reason. The rest is there all the same. */
  unread: z.array(z.strictObject({ what: z.enum(["runs", "plans", "proposals"]), why: z.string() })),
});
export interface Work {
  open: HandoffPipelineRecord[];
  finished: HandoffPipelineRecord[];
  isCut: boolean;
  plans: BigPlan[];
  proposals: DiscoveryBriefRecord[];
  unread: { what: "runs" | "plans" | "proposals"; why: string }[];
}

export const workGetInputSchema = z.strictObject({
  /** Null for all projects. */
  projectId: z.string().min(1).nullable(),
  /** The version the screen has. */
  known: z.string().min(1).max(64).optional(),
});
export type WorkGetInput = z.infer<typeof workGetInputSchema>;

export const workGetOutputSchema = z.strictObject({
  version: z.string().min(1),
  /** Null when the screen has it already. */
  work: workSchema.nullable(),
});
export interface WorkGetOutput {
  version: string;
  work: Work | null;
}
