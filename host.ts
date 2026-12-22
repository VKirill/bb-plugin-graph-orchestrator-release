import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract } from "./src/contracts/host";
import { createDagHostHandlers } from "./src/modules/dag-engine/server/host";
import { createExecutionHostHandlers } from "./src/modules/execution-pool/server/host";
import { createMemoryHostHandlers } from "./src/modules/memory-hub/server/host";
import { createNightReviewerHostHandlers } from "./src/modules/night-reviewer/server/host";
import { createPmHostHandlers } from "./src/modules/pm-room/server/host";
import { createReviewHostHandlers } from "./src/modules/review-gate/server/host";
import { createSpecHostHandlers } from "./src/modules/spec-planner/server/host";

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    ...createDagHostHandlers(),
    ...createMemoryHostHandlers(),
    ...createPmHostHandlers(),
    ...createSpecHostHandlers(),
    ...createExecutionHostHandlers(),
    ...createReviewHostHandlers(),
    ...createNightReviewerHostHandlers(),
  },
});
