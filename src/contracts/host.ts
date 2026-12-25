import { defineRpcContract } from "@get-bb/plugin-sdk";
import { checkArchitectureHostInputSchema, checkArchitectureHostOutputSchema } from "./architecture-schemas";
import {
  probeWorkerProcessHostInputSchema,
  probeWorkerProcessHostOutputSchema,
  runZeroLeakWorkerHostInputSchema,
  runZeroLeakWorkerHostOutputSchema,
} from "./execution-schemas";
import { inspectProjectChecksHostInputSchema, inspectProjectChecksHostOutputSchema } from "./project-checks-schemas";
import {
  addRunPassportHostInputSchema,
  addRunPassportHostOutputSchema,
  createRunWorkspaceHostInputSchema,
  createRunWorkspaceHostOutputSchema,
  inspectRunSourceHostInputSchema,
  inspectRunSourceHostOutputSchema,
  openReadingCopyHostInputSchema,
  openReadingCopyHostOutputSchema,
  removeRunWorkspaceHostInputSchema,
  removeRunWorkspaceHostOutputSchema,
  restoreReviewedFilesHostInputSchema,
  restoreReviewedFilesHostOutputSchema,
  splitCommitByCardsHostInputSchema,
  splitCommitByCardsHostOutputSchema,
  writeReviewChangeHostInputSchema,
  writeReviewChangeHostOutputSchema,
  writeRunPlanHostInputSchema,
  writeRunPlanHostOutputSchema,
} from "./run-workspace-schemas";
import { locateSectionsHostInputSchema, locateSectionsHostOutputSchema } from "./section-schemas";
import {
  appendProjectLessonHostInputSchema,
  appendProjectLessonHostOutputSchema,
  readProjectLessonsHostInputSchema,
  readProjectLessonsHostOutputSchema,
} from "./v2-schemas";

export const execHostEndpoints = {
  runZeroLeakWorker: {
    input: runZeroLeakWorkerHostInputSchema,
    output: runZeroLeakWorkerHostOutputSchema,
  },
  probeWorkerProcess: {
    input: probeWorkerProcessHostInputSchema,
    output: probeWorkerProcessHostOutputSchema,
  },
  inspectRunSource: {
    input: inspectRunSourceHostInputSchema,
    output: inspectRunSourceHostOutputSchema,
  },
  createRunWorkspace: {
    input: createRunWorkspaceHostInputSchema,
    output: createRunWorkspaceHostOutputSchema,
  },
  removeRunWorkspace: {
    input: removeRunWorkspaceHostInputSchema,
    output: removeRunWorkspaceHostOutputSchema,
  },
  restoreReviewedFiles: {
    input: restoreReviewedFilesHostInputSchema,
    output: restoreReviewedFilesHostOutputSchema,
  },
  writeReviewChange: {
    input: writeReviewChangeHostInputSchema,
    output: writeReviewChangeHostOutputSchema,
  },
  checkArchitecture: {
    input: checkArchitectureHostInputSchema,
    output: checkArchitectureHostOutputSchema,
  },
  inspectProjectChecks: {
    input: inspectProjectChecksHostInputSchema,
    output: inspectProjectChecksHostOutputSchema,
  },
  openReadingCopy: {
    input: openReadingCopyHostInputSchema,
    output: openReadingCopyHostOutputSchema,
  },
  writeRunPlan: {
    input: writeRunPlanHostInputSchema,
    output: writeRunPlanHostOutputSchema,
  },
  addRunPassport: {
    input: addRunPassportHostInputSchema,
    output: addRunPassportHostOutputSchema,
  },
  splitCommitByCards: {
    input: splitCommitByCardsHostInputSchema,
    output: splitCommitByCardsHostOutputSchema,
  },
  appendProjectLesson: {
    input: appendProjectLessonHostInputSchema,
    output: appendProjectLessonHostOutputSchema,
  },
  readProjectLessons: {
    input: readProjectLessonsHostInputSchema,
    output: readProjectLessonsHostOutputSchema,
  },
} as const;

export const execHostContract = defineRpcContract(execHostEndpoints);
export type ExecHostContract = typeof execHostContract;

const sectionHostEndpoints = {
  locateSections: {
    input: locateSectionsHostInputSchema,
    output: locateSectionsHostOutputSchema,
  },
} as const;

export const hostContract = defineRpcContract({
  ...sectionHostEndpoints,
  ...execHostEndpoints,
});
export type HostContract = typeof hostContract;
