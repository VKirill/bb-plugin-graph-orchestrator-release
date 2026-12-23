import { gitDeliverySettingsSchema, type OrchestratorSettings, type SettingsUpdateInput } from "@/src/contracts/pm-schemas";

export const DEFAULT_GIT_DELIVERY = gitDeliverySettingsSchema.parse({});

/** The settings with the changes on top. The hub saves them like this and a screen shows them like this. */
export function withChanges<T extends OrchestratorSettings>(settings: T, { roleModels, gitDelivery, ...fields }: SettingsUpdateInput): T {
  const given = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Partial<T>;
  return {
    ...settings,
    ...given,
    ...(roleModels === undefined ? {} : { roleModels: { ...settings.roleModels, ...roleModels } }),
    ...(gitDelivery === undefined ? {} : { gitDelivery: { ...(settings.gitDelivery ?? DEFAULT_GIT_DELIVERY), ...gitDelivery } }),
  };
}
