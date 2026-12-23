import { useCallback } from "react";
import {
  experimental_Icon as BbIcon,
  experimental_useAppPanel,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { ExperimentalThreadHeaderRowProps } from "@get-bb/plugin-sdk/app";
import type {
  HandoffPipelineStatus,
} from "@/src/contracts/handoff-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { GRAPH_ORCHESTRATOR_SIDEBAR_TAB_ID } from "./right-sidebar-panel";
import { STAGE_WORDS } from "./run-words";
import { useTargetData } from "./target-data";

const HEADER_STATUS_LABELS: Record<HandoffPipelineStatus, string> = {
  running: "в работе",
  awaiting_human: "ждёт решения",
  paused: "на паузе",
  completed: "готово",
  failed: "ошибка",
  closed: "закрыта",
};

export function GraphThreadHeaderRow(props: ExperimentalThreadHeaderRowProps) {
  const rpc = useRpc<typeof rpcContract>();
  const panel = experimental_useAppPanel();
  const { threadId } = props;
  const { data: badge, hear } = useTargetData(
    "work of a chat", threadId || null,
    async () => (await rpc.call("handoffSidebarThreadStatuses", { keys: [threadId] }))[threadId] ?? null,
    "Не удалось узнать состояние работы",
  );

  const handleRealtime = useCallback(
    (payload: unknown) => {
      if (typeof payload !== "object" || payload === null) {
        return;
      }
      const type = (payload as { type?: unknown }).type;
      if (typeof type === "string" && type.startsWith("handoff.")) {
        hear(payload);
      }
    },
    [hear],
  );
  useRealtime("graph-orchestrator", handleRealtime);

  if (badge === null || badge.status === "completed") {
    return null;
  }

  const stageLabel = STAGE_WORDS[badge.stage];
  const statusLabel = HEADER_STATUS_LABELS[badge.status];
  const toneClass =
    badge.status === "awaiting_human"
      ? "go-thread-header-strip-warn"
      : badge.status === "failed"
        ? "go-thread-header-strip-danger"
        : badge.status === "paused"
          ? "go-thread-header-strip-paused"
          : "go-thread-header-strip-running";

  return (
    <div
      className={"go-thread-header-strip " + toneClass}
      role="status"
      aria-label="Статус автономного графа"
    >
      <span className="go-thread-header-strip-main">
        <BbIcon name="Layers" className="go-sidebar-inline-icon" />
        <strong>Граф</strong>
        <span aria-hidden="true">·</span>
        <span className="go-thread-header-strip-stage">{stageLabel}</span>
        <span className="go-thread-header-strip-pill">{statusLabel}</span>
      </span>
      <button
        type="button"
        className="go-thread-header-strip-btn"
        onClick={() =>
          panel.openTab({
            tab: {
              id: GRAPH_ORCHESTRATOR_SIDEBAR_TAB_ID,
              context: { kind: "thread" },
              availability: "fixed",
            },
          })
        }
      >
        Открыть граф
      </button>
    </div>
  );
}
