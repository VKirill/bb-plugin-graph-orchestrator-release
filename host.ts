import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract } from "./src/contracts/host";
import { createExecutionHostHandlers, createV2LessonsHostHandlers } from "./src/modules/execution-pool/server/host";
import { createPmHostHandlers } from "./src/modules/pm-room/server/host";

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    ...createPmHostHandlers(),
    ...createExecutionHostHandlers(),
    ...createV2LessonsHostHandlers(),
  },
});
