/** What BB says about the providers of a machine. */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { UsableModel } from "@/src/modules/pm-room";

export interface ProviderCatalogRepo {
  /**
   * The providers somebody is signed in to there. The plain list of providers calls all of them available and gives their
   * models too, signed in or not.
   */
  listReadyProviders(hostId: string | null): Promise<string[]>;
  /** The model the provider recommends, null when it names none. */
  readRecommendedModel(providerId: string, hostId: string | null): Promise<UsableModel | null>;
}

const statesSchema = z.object({ providers: z.array(z.object({ providerId: z.string().min(1), status: z.string() })) });
const modelsSchema = z.object({
  models: z.array(z.object({
    model: z.string().min(1),
    isDefault: z.boolean(),
    defaultReasoningEffort: z.string().min(1),
    supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string().min(1) })),
  })),
});

export function createProviderCatalogRepo(bb: BbPluginApi): ProviderCatalogRepo {
  return {
    async listReadyProviders(hostId) {
      const { providers } = statesSchema.parse(await bb.sdk.system.providerStates(hostId === null ? {} : { hostId }));
      return providers.filter(({ status }) => status === "ready").map(({ providerId }) => providerId);
    },
    async readRecommendedModel(providerId, hostId) {
      const question = { providerId, preferCached: true };
      const { models } = modelsSchema.parse(await bb.sdk.providers.models(hostId === null ? question : { ...question, hostId }));
      const found = models.find(({ isDefault }) => isDefault);
      return found === undefined ? null : {
        providerId, model: found.model, defaultEffort: found.defaultReasoningEffort,
        efforts: found.supportedReasoningEfforts.map(({ reasoningEffort }) => reasoningEffort),
      };
    },
  };
}
