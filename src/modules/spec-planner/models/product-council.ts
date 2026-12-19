import { chairmanScopeTiersSchema } from "@/src/contracts/spec-schemas";
import type {
  AdrRef,
  AggregateRankEntry,
  ChairmanScopeTiers,
  CouncilCritiqueInput,
  CouncilLayerComponent,
  CouncilProposalInput,
  StratifiedCouncilConfig,
  ValidationPromise,
} from "@/src/contracts/spec-schemas";

export interface StratifiedCouncilConfigValidation {
  valid: boolean;
  errors: string[];
}

export type BlindCritiqueInput = CouncilCritiqueInput;

export interface ValidateCouncilParticipantsParams {
  config: StratifiedCouncilConfig;
  proposals: readonly CouncilProposalInput[];
  critiques: readonly BlindCritiqueInput[];
  labelMap: Record<string, string>;
}

export interface MatchedCouncilProposer {
  component: CouncilLayerComponent;
  componentIndex: number;
  layerIndex: number;
  sampleIndex: number;
}

export interface MatchedCouncilCritic {
  component: CouncilLayerComponent;
  componentIndex: number;
  layerIndex: number;
  critique: BlindCritiqueInput;
}

export interface CouncilParticipantsValidation {
  valid: boolean;
  errors: string[];
  matchedProposers: MatchedCouncilProposer[];
  matchedCritics: MatchedCouncilCritic[];
}

export interface BlindedProposal {
  anonLabel: string;
  summary: string;
  proposedPromises: ValidationPromise[];
  proposedNoGos: string[];
  proposedAdrs: AdrRef[];
  estimatedLocDelta: number;
}

export interface AnonymizedCouncilProposals {
  labelMap: Record<string, string>;
  blindedProposals: BlindedProposal[];
}

export interface AggregateBlindRankingsParams {
  labelMap: Record<string, string>;
  critiques: readonly CouncilCritiqueInput[];
}

export interface ChairmanTopProposal {
  anonLabel: string;
  proposal: CouncilProposalInput;
}

export interface SynthesizeChairmanContractParams {
  topProposals: readonly ChairmanTopProposal[];
  override?: ChairmanScopeTiers;
}

const MAX_COUNCIL_PROPOSALS = 20;

function pushUniqueError(errors: string[], error: string): void {
  if (!errors.includes(error)) {
    errors.push(error);
  }
}

export function validateStratifiedCouncilConfig(
  config: StratifiedCouncilConfig,
): StratifiedCouncilConfigValidation {
  const errors: string[] = [];

  if (
    !Number.isInteger(config.proposerCount) ||
    config.proposerCount < 5 ||
    config.proposerCount > MAX_COUNCIL_PROPOSALS
  ) {
    pushUniqueError(errors, "proposer_count_out_of_range");
  }

  if (config.anonymizeStage2 !== true) {
    pushUniqueError(errors, "stage2_anonymization_required");
  }

  if (!Number.isInteger(config.weaverTopK) || config.weaverTopK < 1) {
    pushUniqueError(errors, "weaver_topk_out_of_range");
  }

  const proposerProviderGroups = new Set<string>();
  for (const layer of config.layers) {
    for (const component of layer) {
      if (component.role !== "proposer") {
        continue;
      }
      const providerGroup = component.providerGroup.trim();
      if (providerGroup !== "") {
        proposerProviderGroups.add(providerGroup);
      }
    }
  }
  if (proposerProviderGroups.size < 2) {
    pushUniqueError(errors, "insufficient_provider_stratification");
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

interface ConfiguredCouncilComponent {
  component: CouncilLayerComponent;
  componentIndex: number;
  layerIndex: number;
}

function configuredCouncilComponents(
  config: StratifiedCouncilConfig,
  role: CouncilLayerComponent["role"],
): ConfiguredCouncilComponent[] {
  const configured: ConfiguredCouncilComponent[] = [];
  let nextComponentIndex = 0;
  config.layers.forEach((layer, layerIndex) => {
    for (const component of layer) {
      const componentIndex = nextComponentIndex;
      nextComponentIndex += 1;
      if (component.role === role) {
        configured.push({ component, componentIndex, layerIndex });
      }
    }
  });
  return configured;
}

function modelRef(providerGroup: string, model: string): string {
  return providerGroup + "/" + model;
}

function validateCritiqueRankingLabels(
  critique: BlindCritiqueInput,
  labelMap: Record<string, string>,
  errors: string[],
): void {
  const criticRef = modelRef(critique.criticProviderGroup, critique.criticModelId);
  const seenLabels = new Set<string>();
  for (const label of critique.ranking) {
    if (!Object.prototype.hasOwnProperty.call(labelMap, label)) {
      pushUniqueError(errors, "unknown_ranking_label:" + criticRef + ":" + label);
    }
    if (seenLabels.has(label)) {
      pushUniqueError(errors, "duplicate_ranking_label:" + criticRef + ":" + label);
    }
    seenLabels.add(label);
  }
}

export function validateCouncilParticipants(
  params: ValidateCouncilParticipantsParams,
): CouncilParticipantsValidation {
  const errors: string[] = [];
  const matchedProposers: MatchedCouncilProposer[] = [];
  const matchedCritics: MatchedCouncilCritic[] = [];
  const proposers = configuredCouncilComponents(params.config, "proposer");
  const critics = configuredCouncilComponents(params.config, "blind_critic");
  const proposerUsage = proposers.map(() => 0);
  const criticUsage = critics.map(() => 0);

  for (const proposal of params.proposals) {
    const exactIndexes = proposers
      .map((configured, index) => ({ configured, index }))
      .filter(({ configured }) =>
        configured.component.model === proposal.modelId &&
        configured.component.providerGroup === proposal.providerGroup,
      );
    const available = exactIndexes.find(({ configured, index }) =>
      proposerUsage[index] < configured.component.samples,
    );
    const proposalRef = modelRef(proposal.providerGroup, proposal.modelId);
    if (available === undefined) {
      pushUniqueError(
        errors,
        exactIndexes.length === 0
          ? "undeclared_proposer_model:" + proposalRef
          : "proposer_capacity_exceeded:" + proposalRef,
      );
      continue;
    }
    const sampleIndex = proposerUsage[available.index] ?? 0;
    proposerUsage[available.index] = sampleIndex + 1;
    matchedProposers.push({
      component: available.configured.component,
      componentIndex: available.configured.componentIndex,
      layerIndex: available.configured.layerIndex,
      sampleIndex,
    });
  }

  for (const critique of params.critiques) {
    validateCritiqueRankingLabels(critique, params.labelMap, errors);
    const exactIndexes = critics
      .map((configured, index) => ({ configured, index }))
      .filter(({ configured }) =>
        configured.component.model === critique.criticModelId &&
        configured.component.providerGroup === critique.criticProviderGroup,
      );
    const available = exactIndexes.find(({ configured, index }) =>
      criticUsage[index] < configured.component.samples,
    );
    const criticRef = modelRef(critique.criticProviderGroup, critique.criticModelId);
    if (available === undefined) {
      pushUniqueError(
        errors,
        exactIndexes.length === 0
          ? "undeclared_critic_model:" + criticRef
          : "critic_capacity_exceeded:" + criticRef,
      );
      continue;
    }
    criticUsage[available.index] = (criticUsage[available.index] ?? 0) + 1;
    matchedCritics.push({
      component: available.configured.component,
      componentIndex: available.configured.componentIndex,
      layerIndex: available.configured.layerIndex,
      critique,
    });
  }

  critics.forEach((configured, index) => {
    if ((criticUsage[index] ?? 0) === 0) {
      pushUniqueError(
        errors,
        "missing_required_critic:" + modelRef(configured.component.providerGroup, configured.component.model),
      );
    }
  });

  return {
    valid: errors.length === 0,
    errors,
    matchedProposers,
    matchedCritics,
  };
}

function councilAnonLabel(index: number): string {
  return "Response " + String.fromCharCode("A".charCodeAt(0) + index);
}

function cloneValidationPromise(promise: ValidationPromise): ValidationPromise {
  return {
    ...promise,
    checkArgv: [...promise.checkArgv],
  };
}

function cloneAdrRef(adr: AdrRef): AdrRef {
  return {
    ...adr,
    rejectedAlternatives: [...adr.rejectedAlternatives],
  };
}

export function anonymizeCouncilProposals(
  proposals: readonly CouncilProposalInput[],
): AnonymizedCouncilProposals {
  if (proposals.length === 0 || proposals.length > MAX_COUNCIL_PROPOSALS) {
    throw new Error("council proposal count must be between 1 and 20");
  }

  const labelMap: Record<string, string> = {};
  const blindedProposals: BlindedProposal[] = [];

  proposals.forEach((proposal, index) => {
    const anonLabel = councilAnonLabel(index);
    labelMap[anonLabel] = proposal.providerGroup + "/" + proposal.modelId;
    blindedProposals.push({
      anonLabel,
      summary: proposal.summary,
      proposedPromises: proposal.proposedPromises.map(cloneValidationPromise),
      proposedNoGos: [...proposal.proposedNoGos],
      proposedAdrs: proposal.proposedAdrs.map(cloneAdrRef),
      estimatedLocDelta: proposal.estimatedLocDelta,
    });
  });

  return { labelMap, blindedProposals };
}

function compareAnonLabels(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

export function aggregateBlindRankings(
  params: AggregateBlindRankingsParams,
): AggregateRankEntry[] {
  const labels = Object.keys(params.labelMap);
  const labelCount = labels.length;
  if (labelCount === 0) {
    return [];
  }

  const knownLabels = new Set(labels);
  const rankTotals = new Map<string, number>();
  const bordaTotals = new Map<string, number>();
  const voteCounts = new Map<string, number>();
  for (const label of labels) {
    rankTotals.set(label, 0);
    bordaTotals.set(label, 0);
    voteCounts.set(label, 0);
  }

  for (const critique of params.critiques) {
    const seenInCritique = new Set<string>();
    let rankIndex = 0;
    for (const rawLabel of critique.ranking) {
      if (!knownLabels.has(rawLabel)) {
        throw new Error("unknown anonymous proposal label in blind ranking: " + rawLabel);
      }
      if (seenInCritique.has(rawLabel)) {
        throw new Error("duplicate anonymous proposal label in blind ranking: " + rawLabel);
      }
      seenInCritique.add(rawLabel);
      rankTotals.set(rawLabel, (rankTotals.get(rawLabel) ?? 0) + rankIndex + 1);
      bordaTotals.set(rawLabel, (bordaTotals.get(rawLabel) ?? 0) + labelCount - rankIndex);
      voteCounts.set(rawLabel, (voteCounts.get(rawLabel) ?? 0) + 1);
      rankIndex += 1;
    }
  }

  return labels
    .map(anonLabel => {
      const voteCount = voteCounts.get(anonLabel) ?? 0;
      return {
        anonLabel,
        modelRef: params.labelMap[anonLabel] as string,
        averageRank: voteCount === 0 ? labelCount + 1 : (rankTotals.get(anonLabel) ?? 0) / voteCount,
        bordaScore: bordaTotals.get(anonLabel) ?? 0,
        voteCount,
      };
    })
    .sort((left, right) => {
      if (left.averageRank !== right.averageRank) {
        return left.averageRank - right.averageRank;
      }
      if (left.bordaScore !== right.bordaScore) {
        return right.bordaScore - left.bordaScore;
      }
      return compareAnonLabels(left.anonLabel, right.anonLabel);
    });
}

export function selectWeaverTopK(
  ranked: readonly AggregateRankEntry[],
  topK = 5,
): AggregateRankEntry[] {
  const normalizedTopK = Number.isFinite(topK) ? Math.max(0, Math.trunc(topK)) : 0;
  return ranked.slice(0, Math.min(normalizedTopK, ranked.length));
}

function mergeValidationContracts(
  topProposals: readonly ChairmanTopProposal[],
): ValidationPromise[] {
  const seenPromiseIds = new Set<string>();
  const merged: ValidationPromise[] = [];
  for (const topProposal of topProposals) {
    for (const promise of topProposal.proposal.proposedPromises) {
      if (seenPromiseIds.has(promise.promiseId)) {
        continue;
      }
      seenPromiseIds.add(promise.promiseId);
      merged.push(cloneValidationPromise(promise));
    }
  }
  return merged;
}

function mergeNoGos(topProposals: readonly ChairmanTopProposal[]): string[] {
  const seenNoGos = new Set<string>();
  const merged: string[] = [];
  for (const topProposal of topProposals) {
    for (const rawNoGo of topProposal.proposal.proposedNoGos) {
      const noGo = rawNoGo.trim();
      if (noGo === "" || seenNoGos.has(noGo)) {
        continue;
      }
      seenNoGos.add(noGo);
      merged.push(noGo);
    }
  }
  return merged;
}

function mergeAdrRefs(topProposals: readonly ChairmanTopProposal[]): AdrRef[] {
  const seenAdrIds = new Set<string>();
  const merged: AdrRef[] = [];
  for (const topProposal of topProposals) {
    for (const adr of topProposal.proposal.proposedAdrs) {
      if (seenAdrIds.has(adr.adrId)) {
        continue;
      }
      seenAdrIds.add(adr.adrId);
      merged.push(cloneAdrRef(adr));
    }
  }
  return merged;
}

function scopeTierBlock(
  promiseIds: readonly string[],
  summary: string,
): ChairmanScopeTiers["s1Mvp"] {
  return {
    promiseIds: [...promiseIds],
    summary,
    appetiteTurns: Math.max(1, promiseIds.length),
  };
}

export function synthesizeChairmanContract(
  params: SynthesizeChairmanContractParams,
): ChairmanScopeTiers {
  if (params.override !== undefined) {
    const parsed = chairmanScopeTiersSchema.safeParse(params.override);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map(issue => issue.path.map(String).join(".") + ": " + issue.message)
        .join("; ");
      throw new Error("invalid chairman scope tiers override" + (detail === "" ? "" : ": " + detail));
    }
    return parsed.data;
  }

  const validationContract = mergeValidationContracts(params.topProposals);
  const allPromiseIds = validationContract.map(promise => promise.promiseId);
  const total = allPromiseIds.length;
  const s1Count = total === 0 ? 0 : Math.max(1, Math.ceil(total * 0.4));
  const s2Count = total === 0 ? 0 : Math.max(s1Count, Math.ceil(total * 0.75));

  return {
    s1Mvp: scopeTierBlock(
      allPromiseIds.slice(0, s1Count),
      "Core tracer/foundation scope: " + String(s1Count) + " of " + String(total) + " merged validation promises.",
    ),
    s2V1: scopeTierBlock(
      allPromiseIds.slice(0, s2Count),
      "Primary user-facing scope: " + String(s2Count) + " of " + String(total) + " merged validation promises.",
    ),
    s3FullDod: scopeTierBlock(
      allPromiseIds,
      "Full definition-of-done scope: " + String(total) + " of " + String(total) + " merged validation promises.",
    ),
    noGos: mergeNoGos(params.topProposals),
    validationContract,
    adrRefs: mergeAdrRefs(params.topProposals),
  };
}
