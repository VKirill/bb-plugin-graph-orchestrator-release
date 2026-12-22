/**
 * What an agent of a run may reach. BB applies these limits when the thread starts; the prompt only
 * explains them.
 *
 * - `review`: judges one finished change. Reads files, nothing else.
 * - `change`: edits the project. No code maps: they show the main checkout, not the run's own copy.
 * - `explore`: looks around before the plan exists. Code maps stay.
 *
 * Of the orchestrator's own tools an agent of a run gets only the form for its result: BB asks the plugin
 * per chat which tools to show (`stageToolsFor`), because a stage agent must not start other runs. A limited
 * agent outside a run hands in no form, so it gets none of them.
 */
export const AGENT_ACCESS_KINDS = ["review", "change", "explore"] as const;
export type AgentAccess = (typeof AGENT_ACCESS_KINDS)[number];

export interface AccessFilter {
  mode: "allow" | "deny";
  names: string[];
}

export interface AgentAccessPolicy {
  bbPlugins: AccessFilter;
  mcpServers?: AccessFilter;
}

const CODE_MAP_SERVERS = ["gitnexus", "repowise"];
const RESULT_FORM_PLUGIN = "graph-orchestrator";
const PROJECT_PLUGINS = ["bb-guide", "env-catalog", "git"];
const READING_TOOLS = ["Glob", "Grep", "Read"];
const CHANGING_TOOLS = ["Agent", "Bash", "Edit", "MultiEdit", "NotebookEdit", "Task", "Write"];

export function agentAccessPolicy(access: AgentAccess, worksOnRunStage: boolean): AgentAccessPolicy {
  const form = worksOnRunStage ? [RESULT_FORM_PLUGIN] : [];
  if (access === "review") {
    return { bbPlugins: { mode: "allow", names: form }, mcpServers: { mode: "allow", names: [] } };
  }
  const bbPlugins: AccessFilter = { mode: "allow", names: [...form, ...PROJECT_PLUGINS] };
  return access === "change" ? { bbPlugins, mcpServers: { mode: "deny", names: [...CODE_MAP_SERVERS] } } : { bbPlugins };
}

/** The part of a prepared Claude Code agent that BB signs. Keys are in the order BB hashes them. */
export interface ReadingAgentSource {
  description: string;
  disallowedTools: string[];
  id: string;
  mcpServers: string[];
  prompt: string;
  sourceVersion: string;
  tools: string[];
}

export function readingAgentSource(instructions: string): ReadingAgentSource {
  return {
    description: "Cold read-only reviewer of one change.",
    disallowedTools: [...CHANGING_TOOLS],
    id: "graph-orchestrator-reviewer",
    mcpServers: [],
    prompt: instructions,
    sourceVersion: "1",
    tools: [...READING_TOOLS],
  };
}
