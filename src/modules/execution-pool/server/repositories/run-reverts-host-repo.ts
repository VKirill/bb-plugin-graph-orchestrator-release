/** Finds runs whose delivered work was undone later. Git itself says so; nobody has to report it. */
import {
  findRevertedRunsHostInputSchema,
  type FindRevertedRunsHostInput,
  type FindRevertedRunsHostOutput,
} from "@/src/contracts/run-workspace-schemas";
import { redactSecrets } from "../../models/stage0-checks";
import { errorText, git, gitCommitOrNull, runGit, splitNul, type GitCallOptions } from "./git-commands";

/** Older reverts were found by the runs that started since then. */
const LOOK_BACK = "--since=90.days.ago";
const MOST_REVERTS = 300;
const MOST_COMMITS_OF_A_MERGE = 2000;
const MESSAGE_LIMIT = 1000;
/** Written by git and by the revert button of GitHub. For a merge git also names the side that stays. */
const UNDOES = /This reverts commit ([0-9a-f]{7,64})(?:, reversing\s+changes made to ([0-9a-f]{7,64}))?/g;
const RUN_TRAILER = /^Graph-Orchestrator-Run: (\S+)\s*$/gm;

interface LoggedCommit {
  commit: string;
  message: string;
}

const logged = (output: string): LoggedCommit[] => splitNul(output).map((entry) => {
  const end = entry.indexOf("\n");
  return { commit: entry.slice(0, end).trim(), message: entry.slice(end + 1).trim() };
});

/** The commit itself and, when it is a merge, everything it brought in. */
async function broughtInBy(cwd: string, commit: string, stays: string | undefined, call: GitCallOptions): Promise<LoggedCommit[]> {
  const read = (...range: string[]) => runGit(cwd, ["log", "-z", "--format=%H%n%B", ...range], call);
  const range = await read("--max-count=" + String(MOST_COMMITS_OF_A_MERGE), `${stays ?? commit + "^1"}..${commit}`);
  if (range.code === 0) return logged(range.stdout);
  // The first commit of a project, or of a copy without the older history, has nothing before it.
  const alone = await read("--max-count=1", commit);
  return alone.code === 0 ? logged(alone.stdout) : [];
}

export async function findRevertedRunsOnHost(
  input: FindRevertedRunsHostInput,
  options: { signal?: AbortSignal | undefined } = {},
): Promise<FindRevertedRunsHostOutput> {
  const { workspacePath } = findRevertedRunsHostInputSchema.parse(input);
  const call: GitCallOptions = { signal: options.signal, timeoutMs: 20_000 };
  try {
    if (await gitCommitOrNull(workspacePath, "HEAD", call) === null) return { ok: true, error: null, runs: [] };
    const reverts = logged(await git(workspacePath, [
      "log", "-z", "--topo-order", LOOK_BACK, "--max-count=" + String(MOST_REVERTS),
      "--fixed-strings", "--grep=This reverts commit", "--format=%H%n%B", "HEAD",
    ], call));
    // Newest first, so a revert that was itself taken back is known before its turn comes and counts for nothing.
    const undone = new Set<string>();
    const runs = new Map<string, { runId: string; commit: string; message: string }>();
    for (const { commit, message } of reverts) {
      if (undone.has(commit)) continue;
      for (const [, target, stays] of message.matchAll(UNDOES)) {
        for (const gone of await broughtInBy(workspacePath, target!, stays, call)) {
          if (undone.has(gone.commit)) continue;
          undone.add(gone.commit);
          for (const [, runId] of gone.message.matchAll(RUN_TRAILER)) {
            if (runId!.length <= 200 && !runs.has(runId!)) {
              runs.set(runId!, { runId: runId!, commit, message: redactSecrets(message).slice(0, MESSAGE_LIMIT) });
            }
          }
        }
      }
    }
    return { ok: true, error: null, runs: [...runs.values()].slice(0, 200) };
  } catch (error) {
    return { ok: false, error: errorText(error), runs: [] };
  }
}
