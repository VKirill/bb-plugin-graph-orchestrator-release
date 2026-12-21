import { useCallback, useEffect, useState } from "react";
import {
  experimental_Icon as BbIcon,
  experimental_useAppPanel,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { ExperimentalThreadHeaderRowProps } from "@get-bb/plugin-sdk/app";
import type {
  HandoffPipelineStatus,
  HandoffSidebarThreadBadge,
  HandoffStage,
} from "@/src/contracts/handoff-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { GRAPH_ORCHESTRATOR_SIDEBAR_TAB_ID } from "./right-sidebar-panel";

const HEADER_STAGE_LABELS: Record<HandoffStage, string> = {
  research_fanout: "Ресерч ×3",
  spec_architect: "Архитектура и план",
  plan_critic: "Проверка плана",
  tdd_lock: "TDD-замок",
  wave_exec: "Исполнение волн",
  stage0_verify: "Проверка Stage-0",
  review_fanout: "Холодное ревью",
  fixer: "Исправление замечаний",
  recovery_architect: "Восстановление",
  merge_judge: "Решение о слиянии",
  content_draft: "Черновик",
  content_voice_review: "Редактура голоса",
  content_ai_detect: "Фильтр стиля",
  content_revise: "Правка текста",
  done: "Готово",
  failed: "Ошибка",
};

const HEADER_STATUS_LABELS: Record<HandoffPipelineStatus, string> = {
  running: "в работе",
  awaiting_human: "ждёт решения",
  paused: "на паузе",
  completed: "готово",
  failed: "ошибка",
};

export function GraphThreadHeaderRow(props: ExperimentalThreadHeaderRowProps) {
  const rpc = useRpc<typeof rpcContract>();
  const panel = experimental_useAppPanel();
  const [badge, setBadge] = useState<HandoffSidebarThreadBadge | null>(null);

  const refresh = useCallback(() => {
    if (!props.threadId) {
      setBadge(null);
      return;
    }
    rpc
      .call("handoffSidebarThreadStatuses", { keys: [props.threadId] })
      .then((map) => {
        setBadge(map[props.threadId] ?? null);
      })
      .catch(() => {
        // Ignore transient lookup failures in header row.
      });
  }, [props.threadId, rpc]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const handleRealtime = useCallback(
    (payload: unknown) => {
      if (typeof payload !== "object" || payload === null) {
        return;
      }
      const type = (payload as { type?: unknown }).type;
      if (typeof type === "string" && type.startsWith("handoff.")) {
        refresh();
      }
    },
    [refresh],
  );
  useRealtime("graph-orchestrator", handleRealtime);

  if (badge === null || badge.status === "completed") {
    return null;
  }

  const stageLabel = HEADER_STAGE_LABELS[badge.stage] ?? badge.stage;
  const statusLabel = HEADER_STATUS_LABELS[badge.status] ?? badge.status;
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
        <span>{stageLabel}</span>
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
