/**
 * A big plan: everything between a talk and a finished product, carried out part by part without a person in between.
 * Each part of the kind `build` is a run of the orchestrator, planned in detail when the code of the earlier ones is there.
 */
import { z } from "zod";
import { handoffRouteKindSchema, handoffWorkTypeSchema, OWNER_NEED_MAX_CHARS } from "@/src/contracts/handoff-schemas";
import { MOST_FILES_OF_A_CARD, ownerWordsSchema } from "@/src/contracts/limits";

export const MOST_PARTS = 100;
/** The part the program adds by itself: the whole product against the words of the owner. */
export const WHOLE_PRODUCT = "whole";

/**
 * build: a run of the orchestrator. outside: work around the code, done by the agent of the chat with its own tools, such
 * as a server, a channel, a domain, analytics. owner: only a person can do it, such as a payment or a code from a message.
 */
export const planPartKindSchema = z.enum(["build", "outside", "owner"]);
export type PlanPartKind = z.infer<typeof planPartKindSchema>;

/** waiting: its turn has not come. stuck: somebody has to decide, see `waitsFor`. dropped: left out on purpose. */
export const planPartStatusSchema = z.enum(["waiting", "working", "stuck", "done", "dropped"]);
export type PlanPartStatus = z.infer<typeof planPartStatusSchema>;

const partIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/);

export const planPartInputSchema = z.strictObject({
  partId: partIdSchema.describe("Short and lasting, for example P3 or shop-checkout"),
  title: z.string().trim().min(1).max(140).describe("What will be there afterwards, in the language of the owner and in everyday words"),
  kind: planPartKindSchema,
  /** With what a run is told about the other parts it has to fit into the goal of a run. */
  task: z.string().trim().min(1).max(8_000).describe(
    "build: the request for its run, as in graph_orchestrator_handoff_start, without cards; earlier parts are already in the code then. " +
      "outside: what you will do yourself, and how it is checked. owner: what the person does, step by step, in their language, and what they send back. No passwords or keys",
  ),
  doneWhen: z.array(z.string().trim().min(1).max(500)).max(5).default([]).describe("1-5 points that can be checked. For build they go to coder and reviewer"),
  ownsPaths: z.array(z.string().trim().min(1).max(300)).max(MOST_FILES_OF_A_CARD).optional().describe(
    "Only for build: files and folders its run changes, when known. Parts that do not wait for each other are built at the same time, except where these overlap",
  ),
  dependsOn: z.array(partIdSchema).max(MOST_PARTS).default([]).describe("Parts whose result this one needs. Everything else may go on while one of them waits"),
  // Research and posts end in a text that no commit holds, so no later part would ever see it.
  routeKind: handoffRouteKindSchema.exclude(["research"]).default("feature").describe("Only for build"),
  workType: handoffWorkTypeSchema.exclude(["content-post"]).default("backend").describe("Only for build. A text that belongs into no file of the project is a part of the kind outside"),
});
export type PlanPartInput = z.infer<typeof planPartInputSchema>;

export const planPartSchema = planPartInputSchema.extend({
  status: planPartStatusSchema,
  /** Who has to act before it goes on. Null while the program or an agent works on it, or its turn has not come. */
  waitsFor: z.enum(["agent", "owner"]).nullable(),
  /** The run at work on it, or its last one. */
  runId: z.string().min(1).nullable(),
  /** Runs begun for it. Of a part without a run: how often it was begun again, and a report has to name that number then. */
  attempts: z.number().int().nonnegative(),
  /** What was told last: the result, the question or why it is stuck. A question of a run fits whole. */
  note: z.string().max(OWNER_NEED_MAX_CHARS).nullable(),
  /** When this attempt began. */
  startedAt: z.number().int().nonnegative().nullable(),
  /** When its run was asked for last. A machine that is away is asked again and again for the same attempt. */
  askedAt: z.number().int().nonnegative().nullable(),
  endedAt: z.number().int().nonnegative().nullable(),
  /** When whoever it waits for was told last. Null while nobody has heard of it yet, so a lost message is sent again. */
  toldAt: z.number().int().nonnegative().nullable(),
  timesTold: z.number().int().nonnegative(),
  /** Since when the chat has taken no message about it. Null while everything arrives. */
  unheardSince: z.number().int().nonnegative().nullable(),
});
export type PlanPart = z.infer<typeof planPartSchema>;

export const bigPlanStatusSchema = z.enum(["running", "paused", "completed", "closed"]);
export type BigPlanStatus = z.infer<typeof bigPlanStatusSchema>;

export const bigPlanSchema = z.strictObject({
  planId: z.string().min(1).max(80),
  projectId: z.string().min(1),
  workspaceRoot: z.string().min(1),
  hostId: z.string().min(1),
  /** The chat in which it was agreed on. Its agent does the parts around the code and hears first when something is stuck. */
  parentThreadId: z.string().min(1).nullable(),
  title: z.string().min(1).max(160),
  ownerWords: z.string().min(1),
  status: bigPlanStatusSchema,
  /** Takes the result of every part. The main branch gets the whole at the end, the way the settings of the project say. */
  branch: z.string().min(1),
  /** The main branch it was made from. The last run delivers there, also where nobody else can say which one that is. */
  baseBranch: z.string().min(1),
  /** The commit it was made from. The last run is compared with it: whatever a part broke was not broken there. */
  startCommit: z.string().min(1),
  parts: z.array(planPartSchema).min(1).max(MOST_PARTS + 1),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  endedAt: z.number().int().nonnegative().nullable(),
  /** When the chat heard that everything is finished. */
  endToldAt: z.number().int().nonnegative().nullable(),
});
export type BigPlan = z.infer<typeof bigPlanSchema>;

export const bigPlanStartInputSchema = z.strictObject({
  planId: z.string().regex(/^[a-z0-9][a-z0-9-]{2,59}$/).describe("Lowercase words with hyphens and the date, for example shop-app-20261223"),
  projectId: z.string().min(1),
  threadId: z.string().min(1).optional(),
  workspaceRoot: z.string().min(1).optional().describe("Only for another folder than the one of this chat"),
  hostId: z.string().min(1).optional(),
  title: z.string().trim().min(1).max(160).describe("In the language of the owner"),
  ownerWords: ownerWordsSchema,
  uncommittedChanges: z.literal("leave").optional().describe("Leave it out first. When the folder has files that no commit holds, the start is refused with their names"),
  parts: z.array(planPartInputSchema).min(2).max(MOST_PARTS).describe(
    "In the order in which they make sense. Each build part is one result a person can try. The check of the whole product at the end is added by itself",
  ),
});
export type BigPlanStartInput = z.infer<typeof bigPlanStartInputSchema>;
export type BigPlanStartCallInput = z.input<typeof bigPlanStartInputSchema>;

export const bigPlanAnswerSchema = z.strictObject({
  ok: z.boolean(),
  reasonCode: z.string().min(1),
  /** What to do about it, in one or two sentences. */
  message: z.string().optional(),
  plan: bigPlanSchema.nullable(),
  /** To be copied into the reply once, on a line of its own. */
  previewDirective: z.string().optional(),
});
export type BigPlanAnswer = z.infer<typeof bigPlanAnswerSchema>;

export const bigPlanChangeInputSchema = z.strictObject({
  planId: z.string().min(1).max(80),
  action: z.enum(["look", "report", "again", "drop", "add", "pause", "resume", "close"]).describe(
    "look: read it. report: a part of the kinds outside or owner is done, or the question of a run is answered; note says how. again: a part begins anew, with task when it has to be put differently. " +
      "drop: a part is left out on purpose. add: more parts; with partId they take the place of that one, and whatever needed it waits for all of them. " +
      "pause, resume, close: the whole plan; what is finished stays",
  ),
  partId: partIdSchema.optional(),
  note: z.string().trim().min(1).max(4000).optional().describe("What was done, answered or decided. No passwords or keys"),
  attempt: z.number().int().positive().optional().describe("Only for report, and only when the message about the part names one"),
  task: planPartInputSchema.shape.task.optional(),
  parts: z.array(planPartInputSchema).min(1).max(MOST_PARTS).optional(),
  /** `updatedAt` of the plan whose buttons the owner saw. */
  seenUpdatedAt: z.number().int().nonnegative().optional(),
});

/**
 * What the screens send. `approve` is the yes of the owner to the finished product, where the settings ask for one. It is no
 * action of the tool, and no words can stand for it: an answer that said no was taken for a yes.
 */
export const bigPlanScreenChangeInputSchema = bigPlanChangeInputSchema.extend({
  action: z.enum([...bigPlanChangeInputSchema.shape.action.options, "approve"]),
});
export type BigPlanChangeInput = z.infer<typeof bigPlanScreenChangeInputSchema>;
export type BigPlanChangeCallInput = z.input<typeof bigPlanScreenChangeInputSchema>;

export const bigPlanListInputSchema = z.strictObject({ projectId: z.string().min(1).optional(), isOpen: z.boolean().optional() });
export const bigPlanListOutputSchema = z.array(bigPlanSchema);
export const bigPlanGetInputSchema = z.strictObject({ planId: z.string().min(1).max(80) });
export const bigPlanGetOutputSchema = bigPlanSchema.nullable();
