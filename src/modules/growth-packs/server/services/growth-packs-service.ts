import {
  capabilityResolveInputSchema,
  forgeDecideInputSchema,
  forgeProposeInputSchema,
  m9OverviewInputSchema,
  paidAdsEvaluateInputSchema,
  socialPackEvaluateInputSchema,
  unblockCardCreateInputSchema,
  unblockCardResolveInputSchema,
  websitePackEvaluateInputSchema,
  type CapabilityResolveCallInput,
  type CapabilityResolveOutput,
  type ForgeArtifactRecord,
  type ForgeDecideCallInput,
  type ForgeProposeCallInput,
  type M9OverviewCallInput,
  type M9OverviewOutput,
  type PaidAdsEvaluateCallInput,
  type PaidAdsEvaluateOutput,
  type SocialPackEvaluateCallInput,
  type SocialPackEvaluateOutput,
  type UnblockCardCreateCallInput,
  type UnblockCardRecord,
  type UnblockCardResolveCallInput,
  type WebsitePackEvaluateCallInput,
  type WebsitePackEvaluateOutput,
} from "@/src/contracts/m9-growth-packs-schemas";
import {
  evaluateSandboxedForgeProposal,
  resolveCapabilityAcrossStack,
} from "../../models/forge-and-unblock";
import {
  evaluateOrganicSocialPack,
  evaluatePaidAcquisitionPack,
  evaluateWebsiteGrowthPack,
} from "../../models/growth-packs";
import type { GrowthPacksSqliteRepo } from "../repositories/growth-packs-sqlite-repo";

const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;

export interface GrowthPacksService {
  resolveCapability(input: CapabilityResolveCallInput): CapabilityResolveOutput;
  proposeForgeArtifact(input: ForgeProposeCallInput): ForgeArtifactRecord;
  decideForgeArtifact(input: ForgeDecideCallInput): ForgeArtifactRecord;
  createUnblockCard(input: UnblockCardCreateCallInput): UnblockCardRecord;
  resolveUnblockCard(input: UnblockCardResolveCallInput): UnblockCardRecord;
  evaluateWebsitePack(input: WebsitePackEvaluateCallInput): WebsitePackEvaluateOutput;
  evaluateSocialPack(input: SocialPackEvaluateCallInput): SocialPackEvaluateOutput;
  evaluatePaidAdsPack(input: PaidAdsEvaluateCallInput): PaidAdsEvaluateOutput;
  getOverview(input?: M9OverviewCallInput): M9OverviewOutput;
}

export function createGrowthPacksService(deps: {
  repo: GrowthPacksSqliteRepo;
  publishRealtime?: (payload: unknown) => void;
}): GrowthPacksService {
  const emitUpdate = (event: string) => {
    try {
      deps.publishRealtime?.({ type: event });
    } catch {
      // Realtime publish is best-effort.
    }
  };

  return {
    resolveCapability(input) {
      const parsed = capabilityResolveInputSchema.parse(input);
      return resolveCapabilityAcrossStack(parsed);
    },

    proposeForgeArtifact(input) {
      const parsed = forgeProposeInputSchema.parse(input);
      const check = evaluateSandboxedForgeProposal(parsed);
      const record = deps.repo.insertForgeArtifact({
        projectId: parsed.projectId,
        kind: parsed.kind,
        slug: parsed.slug,
        title: parsed.title,
        summary: parsed.summary,
        sourceCode: parsed.sourceCode,
        status: check.status,
        gitleaksClean: check.gitleaksClean,
        testsPassed: check.testsPassed,
        failureReasons: check.failureReasons,
        maxSpendCapUsd: parsed.maxSpendCapUsd ?? null,
      });
      emitUpdate("growth.forge.updated");
      return record;
    },

    decideForgeArtifact(input) {
      const parsed = forgeDecideInputSchema.parse(input);
      const existing = deps.repo.getForgeArtifact(parsed.artifactId);
      if (existing === null) {
        throw new Error("Forge artifact not found: " + parsed.artifactId);
      }
      if (parsed.decision === "activate") {
        if (existing.status !== "sandbox_passed" || !existing.gitleaksClean || !existing.testsPassed) {
          throw new Error("Cannot activate Forge artifact that did not pass sandbox tests and gitleaks scan.");
        }
        const updated = deps.repo.updateForgeStatus(parsed.artifactId, "active");
        if (updated === null) {
          throw new Error("Failed to activate Forge artifact: " + parsed.artifactId);
        }
        emitUpdate("growth.forge.updated");
        return updated;
      }
      const rejected = deps.repo.updateForgeStatus(parsed.artifactId, "rejected");
      if (rejected === null) {
        throw new Error("Failed to reject Forge artifact: " + parsed.artifactId);
      }
      emitUpdate("growth.forge.updated");
      return rejected;
    },

    createUnblockCard(input) {
      const parsed = unblockCardCreateInputSchema.parse(input);
      const card = deps.repo.createUnblockCard({
        projectId: parsed.projectId,
        runId: parsed.runId ?? null,
        kind: parsed.kind,
        platform: parsed.platform,
        title: parsed.title,
        instructions: parsed.instructions,
        targetUrl: parsed.targetUrl ?? null,
      });
      emitUpdate("growth.unblock.updated");
      return card;
    },

    resolveUnblockCard(input) {
      const parsed = unblockCardResolveInputSchema.parse(input);
      const updated = deps.repo.resolveUnblockCard(
        parsed.cardId,
        parsed.decision,
        parsed.resolutionNote ?? null,
      );
      if (updated === null) {
        throw new Error("Human Unblock Card not found: " + parsed.cardId);
      }
      emitUpdate("growth.unblock.updated");
      return updated;
    },

    evaluateWebsitePack(input) {
      const parsed = websitePackEvaluateInputSchema.parse(input);
      const result = evaluateWebsiteGrowthPack(parsed);
      deps.repo.recordEvaluation({
        projectId: parsed.projectId,
        packKind: "website",
        channelOrBranch: parsed.draftBranch,
        verdict: result.publishAllowed ? "approved" : "blocked",
        details: result,
      });
      return result;
    },

    evaluateSocialPack(input) {
      const parsed = socialPackEvaluateInputSchema.parse(input);
      const recentTopics = deps.repo.listRecentSocialTopics(parsed.projectId, parsed.platform, FOURTEEN_DAYS_MS);
      const result = evaluateOrganicSocialPack(parsed, recentTopics);
      if (result.publishAllowed) {
        deps.repo.recordSocialTopic(parsed.projectId, parsed.platform, parsed.candidateTopic);
      }
      deps.repo.recordEvaluation({
        projectId: parsed.projectId,
        packKind: "organic_social",
        channelOrBranch: parsed.platform,
        verdict: result.publishAllowed ? "approved" : "blocked",
        details: result,
      });
      return result;
    },

    evaluatePaidAdsPack(input) {
      const parsed = paidAdsEvaluateInputSchema.parse(input);
      const result = evaluatePaidAcquisitionPack(parsed);
      deps.repo.recordEvaluation({
        projectId: parsed.projectId,
        packKind: "paid_ads",
        channelOrBranch: parsed.channel,
        verdict: result.verdict,
        details: result,
      });
      if (result.unblockRequired) {
        deps.repo.createUnblockCard({
          projectId: parsed.projectId,
          runId: null,
          kind: "spend_approval",
          platform: parsed.channel,
          title: "Spend/bid cap circuit breaker: " + parsed.campaignName,
          instructions: result.circuitBreakerReasons.join(" "),
          targetUrl: null,
        });
        emitUpdate("growth.unblock.updated");
      }
      return result;
    },

    getOverview(input) {
      const parsed = m9OverviewInputSchema.parse(input ?? {});
      const totals = deps.repo.getTotals(parsed.projectId);
      return {
        forgeArtifacts: deps.repo.listForgeArtifacts(parsed.projectId),
        openUnblockCards: deps.repo.listOpenUnblockCards(parsed.projectId),
        totalEvaluations: totals.totalEvaluations,
        recentSocialTopicsCount: totals.recentSocialTopicsCount,
      };
    },
  };
}
