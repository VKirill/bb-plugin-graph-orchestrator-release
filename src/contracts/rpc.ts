import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { routeKindSchema, vkCapabilitiesSchema, type RouteKind, type VkCapabilities } from "./common-schemas";
import {
  modelsInUseInputSchema,
  modelsInUseOutputSchema,
  pmGetComposerPrefsInputSchema,
  pmGetComposerPrefsOutputSchema,
  pmSetComposerPrefsInputSchema,
  pmSetComposerPrefsOutputSchema,
  projectSettingsGetInputSchema,
  projectSettingsOutputSchema,
  projectSettingsUpdateInputSchema,
  settingsGetInputSchema,
  settingsGetOutputSchema,
  settingsUpdateCallSchema,
  settingsUpdateOutputSchema,
} from "./pm-schemas";
import {
  v2ControlRunInputSchema,
  v2GetRunInputSchema,
  v2GetRunOutputSchema,
  v2ListLessonsInputSchema,
  v2ListLessonsOutputSchema,
  v2ListRunsInputSchema,
  v2ReleaseRunInputSchema,
  v2RunActionOutputSchema,
  v2RunsListOutputSchema,
  v2StartRunInputSchema,
} from "./v2-schemas";

export { routeKindSchema, vkCapabilitiesSchema, type RouteKind, type VkCapabilities };

export const orchestratorStatusSchema = z.strictObject({
  pluginVersion: z.string(),
  runtimeMode: z.enum(["stock-bb-0.52", "vk-fork-0.52"]),
  vkCapabilities: vkCapabilitiesSchema,
  connectedHosts: z.number().int().nonnegative(),
  /** Runs that are not finished, also those that wait. */
  activeRunCount: z.number().int().nonnegative(),
  pendingDecisionCount: z.number().int().nonnegative().optional(),
});

export type OrchestratorStatus = z.infer<typeof orchestratorStatusSchema>;

const statusRpcEndpoints = {
  status: {
    input: z.null(),
    output: orchestratorStatusSchema,
  },
} as const;

export const v2RpcEndpoints = {
  v2StartRun: { input: v2StartRunInputSchema, output: v2RunActionOutputSchema },
  v2GetRun: { input: v2GetRunInputSchema, output: v2GetRunOutputSchema },
  v2ListRuns: { input: v2ListRunsInputSchema, output: v2RunsListOutputSchema },
  v2ControlRun: { input: v2ControlRunInputSchema, output: v2RunActionOutputSchema },
  v2ReleaseRun: { input: v2ReleaseRunInputSchema, output: v2RunActionOutputSchema },
  v2ListLessons: { input: v2ListLessonsInputSchema, output: v2ListLessonsOutputSchema },
} as const;

const settingsRpcEndpoints = {
  pmGetComposerPrefs: {
    input: pmGetComposerPrefsInputSchema,
    output: pmGetComposerPrefsOutputSchema,
  },
  pmSetComposerPrefs: {
    input: pmSetComposerPrefsInputSchema,
    output: pmSetComposerPrefsOutputSchema,
  },
  settingsGet: {
    input: settingsGetInputSchema,
    output: settingsGetOutputSchema,
  },
  settingsUpdate: {
    input: settingsUpdateCallSchema,
    output: settingsUpdateOutputSchema,
  },
  modelsInUse: {
    input: modelsInUseInputSchema,
    output: modelsInUseOutputSchema,
  },
  projectSettingsGet: {
    input: projectSettingsGetInputSchema,
    output: projectSettingsOutputSchema,
  },
  projectSettingsUpdate: {
    input: projectSettingsUpdateInputSchema,
    output: projectSettingsOutputSchema,
  },
} as const;

export const rpcContract = defineRpcContract({
  ...statusRpcEndpoints,
  ...v2RpcEndpoints,
  ...settingsRpcEndpoints,
});
export type RpcContract = typeof rpcContract;
