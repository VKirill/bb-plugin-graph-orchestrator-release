/** The parts of the driver and what they share. */
import type { StructuredLogger } from "@/src/shared/logger";
import type { HandoffDriverServiceDeps } from "./contract";
import type { AgentResultsPart } from "./agent-results";
import type { AgentStartPart } from "./agent-start";
import type { ClosingPart } from "./closing";
import type { DeliveryPart } from "./delivery";
import type { HostChecksPart } from "./host-checks";
import type { HostConnectionPart } from "./host-connection";
import type { LiveChecksPart } from "./live-checks";
import type { MachineWaitsPart } from "./machine-waits";
import type { OwedWorkPart } from "./owed-work";
import type { ParentNoticesPart } from "./parent-notices";
import type { PlannerActionsPart } from "./planner-actions";
import type { ReconcilePart } from "./reconcile";
import type { ReleasePart } from "./release";
import type { RunQueriesPart } from "./run-queries";
import type { RunQueuePart } from "./run-queue";
import type { RunStartPart } from "./run-start";

export interface DriverBase {
  deps: HandoffDriverServiceDeps;
  logger: StructuredLogger;
  handoffRepo: HandoffDriverServiceDeps["handoffRepo"];
  executionPoolService: HandoffDriverServiceDeps["executionPoolService"];
  coreBridgeService: HandoffDriverServiceDeps["coreBridgeService"];
  nowFn: () => number;
  operationChains: Map<string, Promise<void>>;
  pendingLateResultThreadIds: Set<string>;
  activeSyntheticHostThreadIds: Set<string>;
  startingRunIds: Set<string>;
  /** Runs somebody wants paused while they are in the middle of a step, which may take minutes. Asked once more before the delivery. */
  askedToPause: Set<string>;
}

export interface DriverParts extends DriverBase,
  HostConnectionPart,
  RunQueuePart,
  PlannerActionsPart,
  AgentStartPart,
  ParentNoticesPart,
  HostChecksPart,
  ClosingPart,
  DeliveryPart,
  LiveChecksPart,
  ReleasePart,
  RunStartPart,
  AgentResultsPart,
  RunQueriesPart,
  OwedWorkPart,
  MachineWaitsPart,
  ReconcilePart {}
