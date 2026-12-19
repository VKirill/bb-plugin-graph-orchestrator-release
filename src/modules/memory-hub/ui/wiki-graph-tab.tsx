import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type {
  CompiledContextPack,
  DisclosureTier,
  MemoryCompileContextPackInput,
  MemorySearchOutput,
  MemorySyncWikiOutput,
  WikiNodeRecord,
} from "@/src/contracts/memory-schemas";
import type { rpcContract } from "@/src/contracts/rpc";

export interface WikiGraphTabProps {
  projectId?: string;
  workspaceRoot?: string;
  hostId?: string;
}

const MEMORY_ROLES = [
  "code-worker",
  "pm-readonly",
  "critic",
  "docs-writer",
  "research-readonly",
] as const;
type MemoryRole = (typeof MEMORY_ROLES)[number];

const DISCLOSURE_TIERS: readonly DisclosureTier[] = ["L0", "L1", "L2"];
const TOTAL_PACK_MAX_BYTES = 16384;
const SLICE_BYTE_LIMITS = {
  globalInvariantsBytes: 3072,
  projectDigestBytes: 4096,
  activeSkillStepBytes: 4096,
  scopedPitfallsBytes: 2048,
  deltaBytes: 700,
} as const;

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message !== "" ? error.message : fallback;
}

function parseListInput(value: string): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const part of value.split(/[\n,]/)) {
    const item = part.trim();
    if (item === "" || seen.has(item)) {
      continue;
    }
    seen.add(item);
    result.push(item);
  }
  return result;
}

function formatTimestamp(timestamp: number): string {
  return new Date(timestamp).toISOString();
}

function formatList(values: readonly string[]): string {
  return values.length > 0 ? values.join(", ") : "—";
}

function isMemoryEpisodeRecordedPayload(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null || !("kind" in payload)) {
    return false;
  }
  return (payload as { kind?: unknown }).kind === "memory-episode-recorded";
}

function wikiSnippet(markdown: string, query: string): string {
  const flattened = markdown.replace(/\s+/g, " ").trim();
  const maxLength = 240;
  if (flattened.length <= maxLength) {
    return flattened;
  }
  const needle = query.trim().toLowerCase();
  if (needle === "") {
    return flattened.slice(0, maxLength - 1) + "…";
  }
  const index = flattened.toLowerCase().indexOf(needle);
  if (index < 0) {
    return flattened.slice(0, maxLength - 1) + "…";
  }
  const start = Math.max(0, index - 80);
  const end = Math.min(flattened.length, index + needle.length + 140);
  return (start > 0 ? "…" : "") + flattened.slice(start, end) + (end < flattened.length ? "…" : "");
}

function WikiProvenanceDrawer({ node }: { node: WikiNodeRecord }): React.JSX.Element {
  const provenance = node.provenance;
  const gitBlobShaCount = Object.keys(provenance.invalidationRule.gitBlobShas).length;
  const maxAgeDays = provenance.invalidationRule.maxAgeDays;
  return (
    <details className="go-provenance-drawer">
      <summary>7-field provenance</summary>
      <dl className="go-provenance-grid">
        <div>
          <dt>sourceRun</dt>
          <dd>
            <code className="go-mono">{provenance.sourceRun}</code>
          </dd>
        </div>
        <div>
          <dt>fetchedAt</dt>
          <dd>{formatTimestamp(provenance.fetchedAt)}</dd>
        </div>
        <div>
          <dt>projectScope</dt>
          <dd>
            <code className="go-mono">{provenance.projectScope}</code>
          </dd>
        </div>
        <div>
          <dt>authorKind</dt>
          <dd>{provenance.authorKind}</dd>
        </div>
        <div>
          <dt>version</dt>
          <dd>{provenance.version}</dd>
        </div>
        <div>
          <dt>rawTracePtr</dt>
          <dd>
            <code className="go-mono">{provenance.rawTracePtr}</code>
          </dd>
        </div>
        <div>
          <dt>gitBlobShas count</dt>
          <dd>{gitBlobShaCount}</dd>
        </div>
        <div>
          <dt>maxAgeDays</dt>
          <dd>{maxAgeDays === null ? "none" : maxAgeDays}</dd>
        </div>
      </dl>
    </details>
  );
}

function ByteMeter({
  id,
  label,
  value,
  max,
}: {
  id: string;
  label: string;
  value: number;
  max: number;
}): React.JSX.Element {
  return (
    <div className="go-byte-meter">
      <label htmlFor={id}>{label}</label>
      <meter id={id} min={0} max={max} value={value}>
        {value} / {max} bytes
      </meter>
      <span className="go-meter-value">
        {value} / {max} bytes
      </span>
    </div>
  );
}

export function WikiGraphTab(props: WikiGraphTabProps): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const idPrefix = useId();
  const [projectId, setProjectId] = useState(props.projectId ?? "");
  const [workspaceRoot, setWorkspaceRoot] = useState(props.workspaceRoot ?? "");
  const [hostId, setHostId] = useState(props.hostId ?? "local");
  const [wikiNodes, setWikiNodes] = useState<WikiNodeRecord[]>([]);
  const [wikiError, setWikiError] = useState("");
  const [wikiLoading, setWikiLoading] = useState(false);
  const [wikiSyncing, setWikiSyncing] = useState(false);
  const [syncSummary, setSyncSummary] = useState<MemorySyncWikiOutput | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [includeStaleWiki, setIncludeStaleWiki] = useState(false);
  const [searchResults, setSearchResults] = useState<MemorySearchOutput | null>(null);
  const [searchError, setSearchError] = useState("");
  const [searchLoading, setSearchLoading] = useState(false);
  const [packRole, setPackRole] = useState<MemoryRole>("code-worker");
  const [taskArchetype, setTaskArchetype] = useState("implementation");
  const [stackTagsInput, setStackTagsInput] = useState("");
  const [targetPathsInput, setTargetPathsInput] = useState("");
  const [activeSkillId, setActiveSkillId] = useState("");
  const [contextDelta, setContextDelta] = useState("");
  const [disclosureTier, setDisclosureTier] = useState<DisclosureTier>("L1");
  const [contextPack, setContextPack] = useState<CompiledContextPack | null>(null);
  const [packError, setPackError] = useState("");
  const [packLoading, setPackLoading] = useState(false);
  const wikiRequestRef = useRef(0);
  const searchRequestRef = useRef(0);
  const packRequestRef = useRef(0);
  const runSearchRef = useRef<(() => Promise<void>) | null>(null);

  const loadWiki = useCallback(
    async (targetProjectId: string) => {
      const trimmedProjectId = targetProjectId.trim();
      const requestId = ++wikiRequestRef.current;
      if (trimmedProjectId === "") {
        setWikiNodes([]);
        setWikiLoading(false);
        return;
      }
      setWikiError("");
      setWikiLoading(true);
      try {
        const nodes = await rpc.call("memoryListWiki", {
          projectId: trimmedProjectId,
          freshOnly: false,
        });
        if (requestId === wikiRequestRef.current) {
          setWikiNodes(nodes);
        }
      } catch (error) {
        if (requestId === wikiRequestRef.current) {
          const message = errorMessage(error, "Failed to load synced wiki pages.");
          setWikiError(message);
          console.warn("[WikiGraphTab.rpc]", { action: "memoryListWiki", message });
        }
      } finally {
        if (requestId === wikiRequestRef.current) {
          setWikiLoading(false);
        }
      }
    },
    [rpc],
  );

  useEffect(() => {
    const propProjectId = props.projectId?.trim() ?? "";
    if (propProjectId !== "") {
      void loadWiki(propProjectId);
    }
  }, [loadWiki, props.projectId]);

  const handleLoadWiki = useCallback(() => {
    const trimmedProjectId = projectId.trim();
    if (trimmedProjectId === "") {
      wikiRequestRef.current += 1;
      setWikiNodes([]);
      setWikiLoading(false);
      setWikiError("Enter a project ID before loading wiki pages.");
      return;
    }
    void loadWiki(trimmedProjectId);
  }, [loadWiki, projectId]);

  const syncWiki = useCallback(async () => {
    const trimmedProjectId = projectId.trim();
    const trimmedWorkspaceRoot = workspaceRoot.trim();
    const trimmedHostId = hostId.trim();
    if (trimmedProjectId === "" || trimmedWorkspaceRoot === "" || trimmedHostId === "") {
      setWikiError("Project ID, workspace root, and host ID are required before syncing the project wiki.");
      return;
    }
    setWikiError("");
    setWikiSyncing(true);
    try {
      const result = await rpc.call("memorySyncWiki", {
        projectId: trimmedProjectId,
        workspaceRoot: trimmedWorkspaceRoot,
        hostId: trimmedHostId,
      });
      setSyncSummary(result);
      setWikiNodes(result.wikiNodes);
    } catch (error) {
      const message = errorMessage(error, "Failed to sync the project wiki.");
      setWikiError(message);
      console.warn("[WikiGraphTab.rpc]", { action: "memorySyncWiki", message });
    } finally {
      setWikiSyncing(false);
    }
  }, [hostId, projectId, rpc, workspaceRoot]);

  const runSearch = useCallback(async () => {
    const requestId = ++searchRequestRef.current;
    setSearchError("");
    setSearchLoading(true);
    try {
      const trimmedProjectId = projectId.trim();
      const result = await rpc.call("memorySearch", {
        query: searchQuery.trim(),
        projectId: trimmedProjectId === "" ? undefined : trimmedProjectId,
        stackTags: [],
        includeStaleWiki,
        limit: 20,
      });
      if (requestId === searchRequestRef.current) {
        setSearchResults(result);
      }
    } catch (error) {
      if (requestId === searchRequestRef.current) {
        const message = errorMessage(error, "Failed to search federated memory.");
        setSearchError(message);
        console.warn("[WikiGraphTab.rpc]", { action: "memorySearch", message });
      }
    } finally {
      if (requestId === searchRequestRef.current) {
        setSearchLoading(false);
      }
    }
  }, [includeStaleWiki, projectId, rpc, searchQuery]);

  useEffect(() => {
    runSearchRef.current = runSearch;
  }, [runSearch]);

  const handleRealtimePayload = useCallback((payload: unknown) => {
    if (isMemoryEpisodeRecordedPayload(payload)) {
      void runSearchRef.current?.();
    }
  }, []);
  useRealtime("graph-orchestrator", handleRealtimePayload);

  const compilePack = useCallback(async () => {
    const trimmedProjectId = projectId.trim();
    const trimmedTaskArchetype = taskArchetype.trim();
    if (trimmedProjectId === "") {
      setPackError("Enter a project ID before compiling a context pack.");
      return;
    }
    if (trimmedTaskArchetype === "") {
      setPackError("Enter a task archetype before compiling a context pack.");
      return;
    }
    const input: MemoryCompileContextPackInput = {
      projectId: trimmedProjectId,
      role: packRole,
      taskArchetype: trimmedTaskArchetype,
      stackTags: parseListInput(stackTagsInput),
      targetPaths: parseListInput(targetPathsInput),
      disclosureTier,
    };
    const trimmedActiveSkillId = activeSkillId.trim();
    if (trimmedActiveSkillId !== "") {
      input.activeSkillId = trimmedActiveSkillId;
    }
    if (contextDelta.trim() !== "") {
      input.contextDelta = contextDelta;
    }

    const requestId = ++packRequestRef.current;
    setPackError("");
    setPackLoading(true);
    try {
      const result = await rpc.call("memoryCompileContextPack", input);
      if (requestId === packRequestRef.current) {
        setContextPack(result);
      }
    } catch (error) {
      if (requestId === packRequestRef.current) {
        const message = errorMessage(error, "Failed to compile the context pack preview.");
        setPackError(message);
        console.warn("[WikiGraphTab.rpc]", { action: "memoryCompileContextPack", message });
      }
    } finally {
      if (requestId === packRequestRef.current) {
        setPackLoading(false);
      }
    }
  }, [
    activeSkillId,
    contextDelta,
    disclosureTier,
    packRole,
    projectId,
    rpc,
    stackTagsInput,
    targetPathsInput,
    taskArchetype,
  ]);

  const workspaceUnbound = workspaceRoot.trim() === "";
  const projectInputId = idPrefix + "-project-id";
  const workspaceInputId = idPrefix + "-workspace-root";
  const hostInputId = idPrefix + "-host-id";
  const searchInputId = idPrefix + "-search-query";
  const includeStaleInputId = idPrefix + "-include-stale";
  const roleInputId = idPrefix + "-pack-role";
  const archetypeInputId = idPrefix + "-task-archetype";
  const stackInputId = idPrefix + "-stack-tags";
  const targetPathsInputId = idPrefix + "-target-paths";
  const activeSkillInputId = idPrefix + "-active-skill";
  const contextDeltaInputId = idPrefix + "-context-delta";
  const disclosureInputId = idPrefix + "-disclosure-tier";
  const tokenMeterId = idPrefix + "-token-meter";
  const byteMeterId = idPrefix + "-byte-meter";

  return (
    <section className="go-memory-hub" aria-labelledby={idPrefix + "-title"}>
      <header className="go-memory-header">
        <h2 id={idPrefix + "-title"} className="go-card-title">
          Memory Hub Wiki-Graph
        </h2>
        <p className="go-muted">
          Inspect project wiki provenance, search federated episodes and pitfalls, and preview bounded node context packs.
        </p>
      </header>

      {workspaceUnbound ? (
        <div className="go-error" role="alert">
          No workspace is bound yet. Enter a workspace root and host ID before syncing; cached wiki pages can still be loaded by project ID.
        </div>
      ) : null}

      <section className="go-card" aria-labelledby={idPrefix + "-wiki-title"}>
        <h3 id={idPrefix + "-wiki-title"} className="go-section-title">
          Project Wiki-Graph
        </h3>
        {wikiError !== "" ? (
          <div className="go-error" role="alert">
            {wikiError}
          </div>
        ) : null}
        <form
          className="go-controls-form"
          aria-labelledby={idPrefix + "-wiki-title"}
          onSubmit={(event) => {
            event.preventDefault();
            void syncWiki();
          }}
        >
          <div className="go-controls-grid">
            <div className="go-field">
              <label htmlFor={projectInputId}>Project ID</label>
              <input
                id={projectInputId}
                name="projectId"
                type="text"
                value={projectId}
                onChange={(event) => setProjectId(event.target.value)}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </div>
            <div className="go-field">
              <label htmlFor={workspaceInputId}>Workspace root</label>
              <input
                id={workspaceInputId}
                name="workspaceRoot"
                type="text"
                value={workspaceRoot}
                onChange={(event) => setWorkspaceRoot(event.target.value)}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </div>
            <div className="go-field">
              <label htmlFor={hostInputId}>Host ID</label>
              <input
                id={hostInputId}
                name="hostId"
                type="text"
                value={hostId}
                onChange={(event) => setHostId(event.target.value)}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </div>
          </div>
          <div className="go-action-row">
            <button type="button" className="go-btn" onClick={handleLoadWiki} disabled={wikiLoading || wikiSyncing}>
              {wikiLoading ? "Loading…" : "Load Wiki"}
            </button>
            <button type="submit" className="go-btn go-btn-primary" disabled={wikiSyncing}>
              {wikiSyncing ? "Syncing…" : "Sync Project Wiki"}
            </button>
          </div>
        </form>

        {syncSummary !== null ? (
          <div className="go-sync-summary" role="status">
            <p className="go-kv">
              <span>Last sync:</span>{" "}
              <span>
                {syncSummary.totalPages} pages · {syncSummary.freshCount} fresh · {syncSummary.staleCount} stale ·{" "}
                {syncSummary.parseErrorCount} parse errors
              </span>
            </p>
            {syncSummary.parseErrors.length > 0 ? (
              <ul className="go-list">
                {syncSummary.parseErrors.map((parseError, index) => (
                  <li key={parseError.relPath + ":" + index} className="go-list-item">
                    <code className="go-mono">{parseError.relPath}</code> — {parseError.code}: {parseError.message}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        {wikiLoading ? <p className="go-loading">Loading synced wiki pages…</p> : null}
        {!wikiLoading && wikiNodes.length === 0 ? (
          <p className="go-empty">
            {projectId.trim() === ""
              ? "Enter a project ID and choose Load Wiki to inspect synced pages."
              : "No synced wiki pages are available for this project yet."}
          </p>
        ) : null}
        {wikiNodes.length > 0 ? (
          <ul className="go-wiki-list" aria-label="Synced wiki pages">
            {wikiNodes.map((node) => (
              <li key={node.canonicalId} className="go-wiki-node">
                <div className="go-node-head">
                  <span className={"go-badge go-drift-badge-" + node.driftStatus}>{node.driftStatus}</span>
                  {node.needsReverification ? (
                    <span className="go-badge go-badge-needs-reverification">needs reverification</span>
                  ) : null}
                  <strong>{node.title}</strong>
                  <code className="go-mono">{node.canonicalId}</code>
                </div>
                <p className="go-kv">
                  <span>Path:</span> <code className="go-mono">{node.relPath}</code>
                </p>
                <p className="go-kv">
                  <span>Entity type:</span> <span>{node.entityType}</span> <span>·</span> <span>Scope:</span>{" "}
                  <span className="go-paths">{formatList(node.scopePaths)}</span>
                </p>
                <p className="go-kv">
                  <span>Supersedes:</span>{" "}
                  {node.supersedes === null ? <span>—</span> : <code className="go-mono">{node.supersedes}</code>}
                </p>
                <WikiProvenanceDrawer node={node} />
                <details className="go-wiki-body-drawer">
                  <summary>Wiki page markdown</summary>
                  <pre className="go-mono go-wiki-body">{node.bodyMarkdown}</pre>
                </details>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <section className="go-card" aria-labelledby={idPrefix + "-search-title"}>
        <h3 id={idPrefix + "-search-title"} className="go-section-title">
          Federated Episode &amp; Pitfall Search
        </h3>
        {searchError !== "" ? (
          <div className="go-error" role="alert">
            {searchError}
          </div>
        ) : null}
        <search>
          <form
            className="go-controls-form"
            aria-labelledby={idPrefix + "-search-title"}
            onSubmit={(event) => {
              event.preventDefault();
              void runSearch();
            }}
          >
            <div className="go-field">
              <label htmlFor={searchInputId}>Federated memory query</label>
              <input
                id={searchInputId}
                name="query"
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </div>
            <div className="go-checkbox-row">
              <input
                id={includeStaleInputId}
                name="includeStaleWiki"
                type="checkbox"
                checked={includeStaleWiki}
                onChange={(event) => setIncludeStaleWiki(event.target.checked)}
              />
              <label htmlFor={includeStaleInputId}>includeStaleWiki</label>
            </div>
            <div className="go-action-row">
              <button type="submit" className="go-btn go-btn-primary" disabled={searchLoading}>
                {searchLoading ? "Searching…" : "Search"}
              </button>
            </div>
          </form>
        </search>

        {searchLoading ? <p className="go-loading">Searching federated memory…</p> : null}
        {searchResults === null && !searchLoading ? (
          <p className="go-empty">Run a search to inspect matched episodes, wiki snippets, and resolved entities.</p>
        ) : null}
        {searchResults !== null ? (
          <div className="go-search-results" aria-live="polite">
            <div className="go-section">
              <h4 className="go-section-title">Matched episodes</h4>
              {searchResults.episodes.length === 0 ? (
                <p className="go-empty">No episodes matched.</p>
              ) : (
                <ul className="go-episode-list">
                  {searchResults.episodes.map((episode) => (
                    <li key={episode.episodeId} className="go-episode">
                      <div className="go-node-head">
                        <span className={"go-badge go-badge-outcome-" + episode.outcome}>{episode.outcome}</span>
                        <strong>{episode.taskArchetype}</strong>
                        <code className="go-mono">{episode.episodeId}</code>
                      </div>
                      <p className="go-kv">
                        <span>Stack tags:</span> <span>{formatList(episode.stackTags)}</span>
                      </p>
                      <p className="go-kv">
                        <span>failureSignature:</span>{" "}
                        {episode.failureSignature === null ? (
                          <span>none</span>
                        ) : (
                          <code className="go-mono">{episode.failureSignature}</code>
                        )}
                      </p>
                      <p className="go-kv">
                        <span>deadEnds:</span> <span className="go-paths">{formatList(episode.deadEnds)}</span>
                      </p>
                      <p>{episode.summary}</p>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="go-section">
              <h4 className="go-section-title">Matched wiki snippets</h4>
              {searchResults.wikiNodes.length === 0 ? (
                <p className="go-empty">No wiki pages matched.</p>
              ) : (
                <ul className="go-wiki-list">
                  {searchResults.wikiNodes.map((node) => (
                    <li key={node.canonicalId} className="go-wiki-node">
                      <div className="go-node-head">
                        <span className={"go-badge go-drift-badge-" + node.driftStatus}>{node.driftStatus}</span>
                        <strong>{node.title}</strong>
                        <code className="go-mono">{node.relPath}</code>
                      </div>
                      <p>{wikiSnippet(node.bodyMarkdown, searchQuery)}</p>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="go-section">
              <h4 className="go-section-title">Resolved entities</h4>
              {searchResults.entities.length === 0 ? (
                <p className="go-empty">No entities resolved.</p>
              ) : (
                <ul className="go-entity-list">
                  {searchResults.entities.map((entity) => (
                    <li key={entity.entityId} className="go-entity">
                      <div className="go-node-head">
                        <span className="go-badge go-badge-entity-kind">{entity.entityKind}</span>
                        <strong>{entity.canonicalName}</strong>
                        <code className="go-mono">{entity.entityId}</code>
                      </div>
                      <p className="go-kv">
                        <span>Project:</span> <span>{entity.projectId ?? "global"}</span>
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        ) : null}
      </section>

      <section className="go-card" aria-labelledby={idPrefix + "-pack-title"}>
        <h3 id={idPrefix + "-pack-title"} className="go-section-title">
          Context Pack Budget Simulator
        </h3>
        {packError !== "" ? (
          <div className="go-error" role="alert">
            {packError}
          </div>
        ) : null}
        <form
          className="go-controls-form"
          aria-labelledby={idPrefix + "-pack-title"}
          onSubmit={(event) => {
            event.preventDefault();
            void compilePack();
          }}
        >
          <div className="go-controls-grid">
            <div className="go-field">
              <label htmlFor={roleInputId}>Role</label>
              <select
                id={roleInputId}
                name="role"
                value={packRole}
                onChange={(event) => setPackRole(event.target.value as MemoryRole)}
              >
                {MEMORY_ROLES.map((role) => (
                  <option key={role} value={role}>
                    {role}
                  </option>
                ))}
              </select>
            </div>
            <div className="go-field">
              <label htmlFor={archetypeInputId}>Task archetype</label>
              <input
                id={archetypeInputId}
                name="taskArchetype"
                type="text"
                value={taskArchetype}
                onChange={(event) => setTaskArchetype(event.target.value)}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </div>
            <div className="go-field">
              <label htmlFor={disclosureInputId}>Disclosure tier</label>
              <select
                id={disclosureInputId}
                name="disclosureTier"
                value={disclosureTier}
                onChange={(event) => setDisclosureTier(event.target.value as DisclosureTier)}
              >
                {DISCLOSURE_TIERS.map((tier) => (
                  <option key={tier} value={tier}>
                    {tier}
                  </option>
                ))}
              </select>
            </div>
            <div className="go-field">
              <label htmlFor={stackInputId}>Stack tags</label>
              <textarea
                id={stackInputId}
                name="stackTags"
                value={stackTagsInput}
                onChange={(event) => setStackTagsInput(event.target.value)}
                rows={2}
                aria-describedby={stackInputId + "-hint"}
              />
              <span id={stackInputId + "-hint"} className="go-muted">
                Separate tags with commas or new lines.
              </span>
            </div>
            <div className="go-field">
              <label htmlFor={targetPathsInputId}>Target paths</label>
              <textarea
                id={targetPathsInputId}
                name="targetPaths"
                value={targetPathsInput}
                onChange={(event) => setTargetPathsInput(event.target.value)}
                rows={2}
                aria-describedby={targetPathsInputId + "-hint"}
              />
              <span id={targetPathsInputId + "-hint"} className="go-muted">
                Separate paths with commas or new lines.
              </span>
            </div>
            <div className="go-field">
              <label htmlFor={activeSkillInputId}>Active skill ID</label>
              <input
                id={activeSkillInputId}
                name="activeSkillId"
                type="text"
                value={activeSkillId}
                onChange={(event) => setActiveSkillId(event.target.value)}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </div>
            <div className="go-field">
              <label htmlFor={contextDeltaInputId}>Context delta</label>
              <textarea
                id={contextDeltaInputId}
                name="contextDelta"
                value={contextDelta}
                onChange={(event) => setContextDelta(event.target.value)}
                rows={3}
              />
            </div>
          </div>
          <div className="go-action-row">
            <button type="submit" className="go-btn go-btn-primary" disabled={packLoading}>
              {packLoading ? "Compiling…" : "Compile Context Pack"}
            </button>
          </div>
        </form>

        {packLoading ? <p className="go-loading">Compiling context pack preview…</p> : null}
        {contextPack === null && !packLoading ? (
          <p className="go-empty">Compile a preview to inspect token, byte, staleness, demotion, and injection budgets.</p>
        ) : null}
        {contextPack !== null ? (
          <div className="go-context-pack-results" aria-live="polite">
            <div className="go-meter-group">
              <div className="go-byte-meter">
                <label htmlFor={tokenMeterId}>Token budget</label>
                <meter id={tokenMeterId} min={0} max={contextPack.maxTokens} value={contextPack.totalTokens}>
                  {contextPack.totalTokens} / {contextPack.maxTokens} tokens
                </meter>
                <span className="go-meter-value">
                  {contextPack.totalTokens} / {contextPack.maxTokens} tokens
                </span>
              </div>
              <div className="go-byte-meter">
                <label htmlFor={byteMeterId}>Byte budget</label>
                <meter id={byteMeterId} min={0} max={TOTAL_PACK_MAX_BYTES} value={contextPack.totalBytes}>
                  {contextPack.totalBytes} / {TOTAL_PACK_MAX_BYTES} bytes
                </meter>
                <span className="go-meter-value">
                  {contextPack.totalBytes} / {TOTAL_PACK_MAX_BYTES} bytes
                </span>
              </div>
            </div>

            <div className="go-section">
              <h4 className="go-section-title">Slice byte budgets</h4>
              <div className="go-meter-group">
                <ByteMeter
                  id={idPrefix + "-slice-global"}
                  label="globalInvariantsBytes"
                  value={contextPack.slices.globalInvariantsBytes}
                  max={SLICE_BYTE_LIMITS.globalInvariantsBytes}
                />
                <ByteMeter
                  id={idPrefix + "-slice-project"}
                  label="projectDigestBytes"
                  value={contextPack.slices.projectDigestBytes}
                  max={SLICE_BYTE_LIMITS.projectDigestBytes}
                />
                <ByteMeter
                  id={idPrefix + "-slice-skill"}
                  label="activeSkillStepBytes"
                  value={contextPack.slices.activeSkillStepBytes}
                  max={SLICE_BYTE_LIMITS.activeSkillStepBytes}
                />
                <ByteMeter
                  id={idPrefix + "-slice-pitfalls"}
                  label="scopedPitfallsBytes"
                  value={contextPack.slices.scopedPitfallsBytes}
                  max={SLICE_BYTE_LIMITS.scopedPitfallsBytes}
                />
                <ByteMeter
                  id={idPrefix + "-slice-delta"}
                  label="deltaBytes"
                  value={contextPack.slices.deltaBytes}
                  max={SLICE_BYTE_LIMITS.deltaBytes}
                />
              </div>
            </div>

            <p className="go-kv">
              <span>excludedStaleWikiIds:</span>{" "}
              <span className="go-paths">{formatList(contextPack.excludedStaleWikiIds)}</span>
            </p>
            <p className="go-kv">
              <span>demotedIds:</span> <span className="go-paths">{formatList(contextPack.demotedIds)}</span>
            </p>
            <p className="go-kv">
              <span>quarantinedInjectionCount:</span> <strong>{contextPack.quarantinedInjectionCount}</strong>
            </p>
            <p className="go-kv">
              <span>memoryGenerationSha:</span> <code className="go-mono">{contextPack.memoryGenerationSha}</code>
            </p>
            <p className="go-kv">
              <span>fenceTokenSha12:</span> <code className="go-mono">{contextPack.fenceTokenSha12}</code>
            </p>
            <details className="go-context-pack-details">
              <summary>fencedPromptBlock</summary>
              <pre className="go-mono go-context-pack-block">{contextPack.fencedPromptBlock}</pre>
            </details>
          </div>
        ) : null}
      </section>
    </section>
  );
}
