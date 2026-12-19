import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { dagHostContract } from "@/src/contracts/host";
import {
  canonicalizeWorkspacePaths,
  verifyDiskArtifactReceipt,
} from "../repositories/host-filesystem-repo";
import { probeHostEnvironment } from "../repositories/host-probe-repo";

export function createDagHostHandlers() {
  return {
    async probe(_input: null, { experimental_paths: paths }: { experimental_paths: { dataDir: string } }) {
      return probeHostEnvironment(paths.dataDir);
    },
    async canonicalizePaths(input: Parameters<typeof canonicalizeWorkspacePaths>[0]) {
      return canonicalizeWorkspacePaths(input);
    },
    async verifyArtifactReceipt(input: Parameters<typeof verifyDiskArtifactReceipt>[0]) {
      return verifyDiskArtifactReceipt(input);
    },
  };
}

export const hostWorker = experimental_defineHostEntry({
  contract: dagHostContract,
  handlers: createDagHostHandlers(),
});
