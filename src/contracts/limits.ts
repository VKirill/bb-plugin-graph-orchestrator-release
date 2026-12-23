/** Limits that more than one contract has to hold. Said twice, one of them would let through what the other refuses. */
import { z } from "zod";

export const MOST_CARDS = 60;
/** Of a plan, and of the points of one task. Together they say how many answers one form has to hold. */
export const MOST_TASKS = 200;
export const MOST_POINTS_OF_A_TASK = 60;
export const MOST_FILES_OF_A_CARD = 200;
export const MOST_PLACES_TO_READ = 20;
/** Every file that all cards of a request may rely on; the machine of the project has to take this many. */
export const MOST_PATHS_OF_CARDS = MOST_CARDS * (MOST_FILES_OF_A_CARD + MOST_PLACES_TO_READ);

/** The request as the owner wrote it. A proposal carries it to the run that is started from it. */
export const ownerWordsSchema = z.string().trim().min(1).max(6000).describe(
  "The sentences of the owner that ask for this, copied unchanged, without passwords and personal data. Leave it out when no owner asked",
);

export const MOST_PARALLEL_WORKERS = 32;
/** For the settings and for the start of a run. */
export const parallelWorkersSchema = z.number().int().positive().max(MOST_PARALLEL_WORKERS);

/** The request of a run. */
export const MOST_GOAL_CHARS = 12_000;
