import {
  poolSchedulerLimitsSchema,
  type PoolSchedulerLimits,
} from "@/src/contracts/execution-schemas";

export const DEFAULT_POOL_SCHEDULER_LIMITS: PoolSchedulerLimits = {
  maxConcurrentWorkers: 4,
  maxActiveReviewSlots: 2,
  stallTimeoutMs: 90_000,
  providerQuarantineMs: 900_000,
  pilotFirstRequired: true,
};

export function resolvePoolSchedulerLimits(
  overrides?: Partial<PoolSchedulerLimits>,
): PoolSchedulerLimits {
  return poolSchedulerLimitsSchema.parse({
    ...DEFAULT_POOL_SCHEDULER_LIMITS,
    ...overrides,
  });
}

export function isValidFencingToken(token: string): boolean {
  return /^[0-9a-f]{32}$/.test(token);
}

export function verifyFencingTokenMatch(expectedToken: string, providedToken: string): boolean {
  if (!isValidFencingToken(expectedToken) || !isValidFencingToken(providedToken)) {
    return false;
  }
  let diff = 0;
  for (let index = 0; index < 32; index += 1) {
    diff |= expectedToken.charCodeAt(index) ^ providedToken.charCodeAt(index);
  }
  return diff === 0;
}

export type DispatchEligibilityReasonCode =
  | "node_tainted_quarantined"
  | "pilot_first_barrier_held"
  | "worker_seats_exhausted"
  | "review_slots_throttled"
  | "dispatch_allowed";

export interface DispatchEligibilityInput {
  nodeId: string;
  waveIndex: number;
  pilotNodeId: string | null;
  pilotClosed: boolean;
  isPilot?: boolean;
  isTainted: boolean;
  activeWorkerSeats: number;
  activeReviewSlots: number;
  limits: PoolSchedulerLimits;
}

export interface DispatchEligibilityResult {
  allowed: boolean;
  reasonCode: DispatchEligibilityReasonCode;
}

export function evaluateDispatchEligibility(input: DispatchEligibilityInput): DispatchEligibilityResult {
  if (input.isTainted === true) {
    return { allowed: false, reasonCode: "node_tainted_quarantined" };
  }
  if (input.limits.pilotFirstRequired) {
    if (input.pilotNodeId === null && input.isPilot !== true) {
      return { allowed: false, reasonCode: "pilot_first_barrier_held" };
    }
    if (
      input.pilotNodeId !== null &&
      input.nodeId !== input.pilotNodeId &&
      !input.pilotClosed
    ) {
      return { allowed: false, reasonCode: "pilot_first_barrier_held" };
    }
  }
  if (input.activeWorkerSeats >= input.limits.maxConcurrentWorkers) {
    return { allowed: false, reasonCode: "worker_seats_exhausted" };
  }
  if (input.activeReviewSlots >= input.limits.maxActiveReviewSlots) {
    return { allowed: false, reasonCode: "review_slots_throttled" };
  }
  return { allowed: true, reasonCode: "dispatch_allowed" };
}
