/** What a change touches, read from its file names: a stage is only told about surfaces the change really has. */
import type { HandoffPipelineRecord, HandoffWaveTask } from "@/src/contracts/handoff-schemas";
import { classifyRepoPath, riskTagsOfPaths } from "./route-plan";

const WEB_FILE_RE = /\.(?:tsx|jsx|html?|css|scss|sass|less|vue|svelte|astro)$/i;
const SCRIPT_FILE_RE = /\.[cm]?[jt]s$/i;
const NATIVE_FILE_RE = /\.(?:swift|m|mm|kt|java|rs|go|py|rb|c|cpp|h|cs)$/i;
const NATIVE_STACK_RE = /\b(?:swift|swiftui|appkit|uikit|xcode|cargo|go\.mod)\b/i;
const WEB_STACK_RE = /\b(?:react|next\.js|nextjs|vue|nuxt|svelte|astro|tailwind|vite|angular)\b/i;
/** A Swift file that draws something, by its name or its folder. */
const SWIFT_VIEW_RE = /(?:view|screen|window|sheet|panel|menu|button|cell)[^/]*\.swift$|(?:^|\/)(?:views?|ui|screens?)\/.*\.swift$/i;
/** Beside the risk tags of the route: the other places where a mistake opens access or loses data. */
const SENSITIVE_PATH_RE =
  /(?:storage|network|shell|exec|spawn|upload|download|token|session|cookie|crypto|sql|database|sqlite|deserial|parser|webhook|proxy|sanitiz|rpc|http)/i;

export interface ChangeSurfaceInput {
  task?: HandoffWaveTask | undefined;
  cardRepair?: { tasks: readonly HandoffWaveTask[] } | undefined;
  projectContextSummary?: string | undefined;
}

export interface ChangeSurface {
  /** A web page or web app: browser checks and CSS wording make sense only here. */
  web: boolean;
  /** Something people look at, web or native. */
  ui: boolean;
  /** The change touches sign-in, secrets, storage, network, shell, migrations or parsing of foreign input. */
  sensitive: boolean;
}

/** The files this stage is about: its own task, then the cards it repairs, then the checked change, then the plan. */
function pathsOf(pipeline: HandoffPipelineRecord, { task, cardRepair }: ChangeSurfaceInput): string[] {
  const own = task?.ownsPaths ?? cardRepair?.tasks.flatMap(({ ownsPaths }) => ownsPaths) ?? [];
  if (own.length > 0) return own;
  const change = pipeline.reviewChange ?? null;
  return change === null
    ? pipeline.waveTasks.flatMap(({ ownsPaths }) => ownsPaths)
    : [...change.files.map(({ path }) => path), ...(change.otherPaths ?? [])];
}

export function changeSurfaceOf(pipeline: HandoffPipelineRecord, workType: string, input: ChangeSurfaceInput): ChangeSurface {
  const paths = pathsOf(pipeline, input);
  const context = input.projectContextSummary ?? "";
  const native = paths.some((path) => NATIVE_FILE_RE.test(path)) || NATIVE_STACK_RE.test(context);
  const web = paths.some((path) => WEB_FILE_RE.test(path)) ||
    (workType === "frontend-design" && !native &&
      (paths.some((path) => SCRIPT_FILE_RE.test(path)) || WEB_STACK_RE.test(context)));
  return {
    web,
    ui: web || paths.some((path) => SWIFT_VIEW_RE.test(path)),
    sensitive: pipeline.riskTier === "high" ||
      riskTagsOfPaths(paths, pipeline.routePlan?.riskZones ?? []).length > 0 ||
      paths.some((path) => classifyRepoPath(path) === "code" && SENSITIVE_PATH_RE.test(path)),
  };
}
