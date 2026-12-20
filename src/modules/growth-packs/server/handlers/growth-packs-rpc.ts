import type {
  CapabilityResolveCallInput,
  ForgeDecideCallInput,
  ForgeProposeCallInput,
  M9OverviewCallInput,
  PaidAdsEvaluateCallInput,
  SocialPackEvaluateCallInput,
  UnblockCardCreateCallInput,
  UnblockCardResolveCallInput,
  WebsitePackEvaluateCallInput,
} from "@/src/contracts/m9-growth-packs-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import type { GrowthPacksService } from "../services/growth-packs-service";

export interface GrowthPacksRpcDeps {
  service: GrowthPacksService;
  coreBridgeService: CoreBridgeService;
}

export function createGrowthPacksRpcHandlers(deps: GrowthPacksRpcDeps) {
  return {
    m9ResolveCapability(input: CapabilityResolveCallInput) {
      const endOp = deps.coreBridgeService.beginOperation("rpc.m9ResolveCapability");
      try {
        return deps.service.resolveCapability(input);
      } finally {
        endOp();
      }
    },

    m9ProposeForgeArtifact(input: ForgeProposeCallInput) {
      const endOp = deps.coreBridgeService.beginOperation("rpc.m9ProposeForgeArtifact");
      try {
        return deps.service.proposeForgeArtifact(input);
      } finally {
        endOp();
      }
    },

    m9DecideForgeArtifact(input: ForgeDecideCallInput) {
      const endOp = deps.coreBridgeService.beginOperation("rpc.m9DecideForgeArtifact");
      try {
        return deps.service.decideForgeArtifact(input);
      } finally {
        endOp();
      }
    },

    m9CreateUnblockCard(input: UnblockCardCreateCallInput) {
      const endOp = deps.coreBridgeService.beginOperation("rpc.m9CreateUnblockCard");
      try {
        return deps.service.createUnblockCard(input);
      } finally {
        endOp();
      }
    },

    m9ResolveUnblockCard(input: UnblockCardResolveCallInput) {
      const endOp = deps.coreBridgeService.beginOperation("rpc.m9ResolveUnblockCard");
      try {
        return deps.service.resolveUnblockCard(input);
      } finally {
        endOp();
      }
    },

    m9EvaluateWebsitePack(input: WebsitePackEvaluateCallInput) {
      const endOp = deps.coreBridgeService.beginOperation("rpc.m9EvaluateWebsitePack");
      try {
        return deps.service.evaluateWebsitePack(input);
      } finally {
        endOp();
      }
    },

    m9EvaluateSocialPack(input: SocialPackEvaluateCallInput) {
      const endOp = deps.coreBridgeService.beginOperation("rpc.m9EvaluateSocialPack");
      try {
        return deps.service.evaluateSocialPack(input);
      } finally {
        endOp();
      }
    },

    m9EvaluatePaidAdsPack(input: PaidAdsEvaluateCallInput) {
      const endOp = deps.coreBridgeService.beginOperation("rpc.m9EvaluatePaidAdsPack");
      try {
        return deps.service.evaluatePaidAdsPack(input);
      } finally {
        endOp();
      }
    },

    m9GetOverview(input: M9OverviewCallInput) {
      const endOp = deps.coreBridgeService.beginOperation("rpc.m9GetOverview");
      try {
        return deps.service.getOverview(input);
      } finally {
        endOp();
      }
    },
  };
}
