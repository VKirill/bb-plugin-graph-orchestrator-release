/**
 * What an agent of a run may reach. BB applies these limits when the thread starts; the prompt only
 * explains them.
 *
 * - `review`: judges one finished change. Reads files, nothing else.
 * - `change`: edits the project. No code maps: they show the main checkout, not the run's own copy.
 * - `explore`: looks around before the plan exists. Code maps stay.
 *
 * None of them gets the tools of the orchestrator itself: a stage agent must not start other runs.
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
const PROJECT_PLUGINS = ["bb-guide", "env-catalog", "git"];
const READING_TOOLS = ["Glob", "Grep", "Read"];
const CHANGING_TOOLS = ["Agent", "Bash", "Edit", "MultiEdit", "NotebookEdit", "Task", "Write"];

export function agentAccessPolicy(access: AgentAccess): AgentAccessPolicy {
  if (access === "review") {
    return { bbPlugins: { mode: "allow", names: [] }, mcpServers: { mode: "allow", names: [] } };
  }
  const bbPlugins: AccessFilter = { mode: "allow", names: [...PROJECT_PLUGINS] };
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
