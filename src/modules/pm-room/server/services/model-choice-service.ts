import type { OrchestratorSettings } from "@/src/contracts/pm-schemas";
import { chosenWriter, hasTwoMakers, inOrderOfTrust, modelsForOpenRoles, type UsableModel } from "@/src/modules/pm-room";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { makerOfModel } from "@/src/shared/model-maker";
import type { ProviderCatalogRepo } from "../repositories/provider-catalog-repo";

/** Long enough for the agents of one stage, short enough to notice that somebody signed in. */
const KEPT_MS = 60_000;

export interface ModelChoiceService {
  /**
   * The models with every open role filled from what the machine can use, null for the one BB takes by itself. What BB
   * cannot tell stays open, and BB decides then.
   */
  fillOpenRoles(chosen: OrchestratorSettings["roleModels"], hostId: string | null): Promise<OrchestratorSettings["roleModels"]>;
}

export function createModelChoiceService(options: {
  catalog: ProviderCatalogRepo; nowFn?: () => number; logger?: StructuredLogger;
}): ModelChoiceService {
  const { catalog, nowFn = Date.now, logger = createLogger("ModelChoice") } = options;
  const kept = new Map<string, { at: number; answer: Promise<unknown> }>();

  /** One question at a time, however many agents start. An answer that failed is not kept. */
  function once<T>(key: string, ask: () => Promise<T>): Promise<T> {
    const known = kept.get(key);
    if (known !== undefined && nowFn() - known.at < KEPT_MS) return known.answer as Promise<T>;
    const answer = ask();
    kept.set(key, { at: nowFn(), answer });
    answer.catch(() => { if (kept.get(key)?.answer === answer) kept.delete(key); });
    return answer;
  }

  let toldEscalation = "";

  /** Every agent start asks, so the escalation is told once until it changes. */
  function tell(chosen: OrchestratorSettings["roleModels"], filled: OrchestratorSettings["roleModels"], ready: readonly string[]): void {
    logger.debug("resolve", "Models of the roles", {
      roles: Object.fromEntries(Object.entries(filled).map(([role, binding]) =>
        [role, binding === null ? null : binding.providerId + "/" + binding.model + " " + binding.reasoningLevel])),
    });
    const writer = chosenWriter(chosen, ready) ?? filled.coder;
    const strong = filled["fixer-strong"];
    if (chosen["fixer-strong"] !== null || !writer || !strong) return;
    const writerMaker = makerOfModel(writer.providerId, writer.model);
    const strongMaker = makerOfModel(strong.providerId, strong.model);
    const escalation = writerMaker === strongMaker ? "" : writer.model + " > " + strong.model;
    if (escalation !== "" && escalation !== toldEscalation) {
      logger.info("resolve", "The stronger repair goes to another company, and the writer's company reads it", {
        writerMaker, strongMaker, writerModel: writer.model, strongModel: strong.model, effort: strong.reasoningLevel,
      });
    }
    toldEscalation = escalation;
  }

  async function usableModels(chosen: OrchestratorSettings["roleModels"], ready: readonly string[], hostId: string | null): Promise<UsableModel[]> {
    const writer = chosenWriter(chosen, ready);
    const usable: UsableModel[] = [];
    for (const providerId of ready) {
      // Every provider starts a program to list its models, so nobody is asked who is not needed.
      if (usable.length > 0 && hasTwoMakers(usable, writer)) continue;
      const model = await once("model:" + (hostId ?? "") + ":" + providerId, () => catalog.readRecommendedModel(providerId, hostId))
        .catch((error: unknown) => {
          logger.warn("usableModels", "A provider did not list its models", { providerId, error: error instanceof Error ? error.message : String(error) });
          return null;
        });
      if (model !== null) usable.push(model);
    }
    return usable;
  }

  return {
    async fillOpenRoles(chosen, hostId) {
      try {
        const ready = inOrderOfTrust(await once("states:" + (hostId ?? ""), () => catalog.listReadyProviders(hostId)));
        if (ready.length === 0) logger.warn("fillOpenRoles", "No provider of this machine is ready; BB decides the open roles", { hostId });
        const filled = { ...chosen, ...modelsForOpenRoles(chosen, await usableModels(chosen, ready, hostId), ready) };
        tell(chosen, filled, ready);
        return filled;
      } catch (error) {
        logger.warn("fillOpenRoles", "BB did not say which providers can be used", { error: error instanceof Error ? error.message : String(error) });
        return chosen;
      }
    },
  };
}
