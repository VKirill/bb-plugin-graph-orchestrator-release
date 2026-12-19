import { existsSync, mkdirSync } from "node:fs";
import type { HostProbeOutput } from "@/src/contracts/host";

export function probeHostEnvironment(dataDir: string): HostProbeOutput {
  if (!existsSync(dataDir)) {
    mkdirSync(dataDir, { recursive: true });
  }
  return {
    platform: process.platform,
    nodeVersion: process.version,
    dataDirReady: existsSync(dataDir),
  };
}
