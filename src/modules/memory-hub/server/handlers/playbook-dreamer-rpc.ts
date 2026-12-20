import { defineRpcContract, type ExperimentalPluginRpcHandlersWithContext } from "@get-bb/plugin-sdk";
import {
  dreamerDecideProposalInputSchema,
  dreamerDecideProposalOutputSchema,
  dreamerGetDigestInputSchema,
  dreamerGetDigestOutputSchema,
  dreamerListTasteInputSchema,
  dreamerListTasteOutputSchema,
  dreamerRunNowInputSchema,
  dreamerRunNowOutputSchema,
  playbookListInputSchema,
  playbookListOutputSchema,
  playbookRecordSchema,
  playbookSetStatusInputSchema,
  playbookUpsertInputSchema,
} from "@/src/contracts/playbook-dreamer-schemas";
import { extractVkCaller, isTrustedOperatorCaller } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import type { PlaybookDreamerService } from "../services/playbook-dreamer-service";

export const playbookDreamerRpcEndpoints = {
  playbookList: {
    input: playbookListInputSchema,
    output: playbookListOutputSchema,
  },
  playbookUpsert: {
    input: playbookUpsertInputSchema,
    output: playbookRecordSchema,
  },
  playbookSetStatus: {
    input: playbookSetStatusInputSchema,
    output: playbookRecordSchema.nullable(),
  },
  dreamerRunNow: {
    input: dreamerRunNowInputSchema,
    output: dreamerRunNowOutputSchema,
  },
  dreamerGetDigest: {
    input: dreamerGetDigestInputSchema,
    output: dreamerGetDigestOutputSchema,
  },
  dreamerDecideProposal: {
    input: dreamerDecideProposalInputSchema,
    output: dreamerDecideProposalOutputSchema,
  },
  dreamerListTaste: {
    input: dreamerListTasteInputSchema,
    output: dreamerListTasteOutputSchema,
  },
} as const;

export const playbookDreamerRpcContract = defineRpcContract(playbookDreamerRpcEndpoints);
export type PlaybookDreamerRpcHandlers = ExperimentalPluginRpcHandlersWithContext<typeof playbookDreamerRpcContract>;

export interface PlaybookDreamerRpcDeps {
  service: PlaybookDreamerService;
  coreBridgeService: CoreBridgeService;
}

export function createPlaybookDreamerRpcHandlers(
  deps: PlaybookDreamerRpcDeps,
): PlaybookDreamerRpcHandlers {
  const service = deps.service;
  const coreBridgeService = deps.coreBridgeService;

  return {
    playbookList(input) {
      const endOp = coreBridgeService.beginOperation("rpc.playbookList");
      try {
        return service.listPlaybooks(input);
      } finally {
        endOp();
      }
    },

    playbookUpsert(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.playbookUpsert");
      try {
        if (!isTrustedOperatorCaller(caller)) {
          throw new Error("operator_caller_forbidden");
        }
        return service.upsertPlaybook(input);
      } finally {
        endOp();
      }
    },

    playbookSetStatus(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.playbookSetStatus");
      try {
        if (!isTrustedOperatorCaller(caller)) {
          throw new Error("operator_caller_forbidden");
        }
        return service.setPlaybookStatus(input);
      } finally {
        endOp();
      }
    },

    async dreamerRunNow(input) {
      const endOp = coreBridgeService.beginOperation("rpc.dreamerRunNow");
      try {
        return await service.runNocturnalDream(input);
      } finally {
        endOp();
      }
    },

    dreamerGetDigest(input) {
      const endOp = coreBridgeService.beginOperation("rpc.dreamerGetDigest");
      try {
        return service.getMorningDigest(input);
      } finally {
        endOp();
      }
    },

    dreamerDecideProposal(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc.dreamerDecideProposal");
      try {
        if (!isTrustedOperatorCaller(caller)) {
          return {
            ok: false,
            reasonCode: "operator_caller_forbidden",
            proposal: null,
            appliedPlaybookSlug: null,
            appliedExemplarId: null,
          };
        }
        return service.decideProposal(input);
      } finally {
        endOp();
      }
    },

    dreamerListTaste(input) {
      const endOp = coreBridgeService.beginOperation("rpc.dreamerListTaste");
      try {
        return service.listTasteExemplars(input);
      } finally {
        endOp();
      }
    },
  };
}
