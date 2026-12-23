import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract } from "./src/contracts/host";
import { createExecutionHostHandlers } from "./src/modules/execution-pool/server/host";
import { createMemoryHostHandlers } from "./src/modules/memory-hub/server/host";
import { createNightReviewerHostHandlers } from "./src/modules/night-reviewer/server/host";
import { createPmHostHandlers } from "./src/modules/pm-room/server/host";

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    ...createMemoryHostHandlers(),
    ...createPmHostHandlers(),
    ...createExecutionHostHandlers(),
    ...createNightReviewerHostHandlers(),
  },
});
