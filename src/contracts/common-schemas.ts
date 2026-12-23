import { z } from "zod";

/** The kinds of work a run knows. */
export const routeKindSchema = z.enum(["feature", "fix", "docs", "research"]);
export type RouteKind = z.infer<typeof routeKindSchema>;

export const projectModeSchema = z.enum(["brownfield", "greenfield"]);
export type ProjectMode = z.infer<typeof projectModeSchema>;

/** What the VK build of BB can do beyond stock BB. */
export const vkCapabilitiesSchema = z.strictObject({
  sessionPolicy: z.boolean(),
  requiredSessionPolicy: z.boolean(),
  contextContributions: z.boolean(),
  keyedThreadSpawn: z.boolean(),
  findByKey: z.boolean(),
  findByPluginMetadata: z.boolean(),
  systemNotice: z.boolean(),
  detachedToolCall: z.boolean(),
  isolatedSchedules: z.boolean(),
  pluginLifecycle: z.boolean(),
  threadInstructions: z.boolean(),
});
export type VkCapabilities = z.infer<typeof vkCapabilitiesSchema>;
