/**
 * A test acts the moment something is on the screen. React ends an update a little later, and only then does a screen
 * listen to the texts of what it shows now: a title typed in between left its button off, in 2 of 28 runs of a busy Mac.
 * No person is that fast, so waiting for the end of the update belongs here and not into every test.
 */
import { configure, getConfig } from "@testing-library/react";

/** Taken before a test replaces the clock. React plans the end of an update with the same function. */
const afterWhatIsPlanned = setImmediate;

if (typeof document !== "undefined") {
  const { asyncWrapper } = getConfig();
  configure({
    asyncWrapper: async (wait) => {
      const found = await asyncWrapper(wait);
      await new Promise<void>((resolve) => { afterWhatIsPlanned(() => resolve()); });
      return found;
    },
  });
}
