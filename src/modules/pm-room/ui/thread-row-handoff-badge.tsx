import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type {
  ExperimentalThreadRowMetadataDataInput,
  ExperimentalThreadRowMetadataProps,
} from "@get-bb/plugin-sdk/app";
import type {
  HandoffPipelineStatus,
  HandoffSidebarThreadBadge,
  HandoffStage,
} from "@/src/contracts/handoff-schemas";
import type { rpcContract } from "@/src/contracts/rpc";

export type ThreadRowHandoffMap = Readonly<Record<string, HandoffSidebarThreadBadge | null>>;

const SHORT_STAGE_LABELS: Record<HandoffStage, string> = {
  research_fanout: "Ресерч",
  spec_architect: "План",
  plan_critic: "Критик",
  tdd_lock: "TDD",
  wave_exec: "Код",
  stage0_verify: "Сборка",
  review_fanout: "Ревью",
  fixer: "Правки",
  recovery_architect: "Спасатель",
  merge_judge: "Слияние",
  content_draft: "Пост",
  content_voice_review: "Редактор",
  content_ai_detect: "Фильтр",
  content_revise: "Редактура",
  done: "Готово",
  failed: "Ошибка",
};

function badgeToneClass(status: HandoffPipelineStatus): string {
  switch (status) {
    case "running":
      return "go-thread-row-badge go-thread-row-badge-running";
    case "awaiting_human":
      return "go-thread-row-badge go-thread-row-badge-warn";
    case "paused":
      return "go-thread-row-badge go-thread-row-badge-paused";
    case "failed":
      return "go-thread-row-badge go-thread-row-badge-danger";
    case "completed":
    case "closed":
      return "go-thread-row-badge";
  }
}

function badgeText(badge: HandoffSidebarThreadBadge): string {
  if (badge.status === "awaiting_human") {
    return "Граф · Ждёт";
  }
  if (badge.status === "paused") {
    return "Граф · Пауза";
  }
  if (badge.status === "failed") {
    return "Граф · Ошибка";
  }
  if (badge.status === "closed") {
    return "Граф · Закрыта";
  }
  return "Граф · " + (SHORT_STAGE_LABELS[badge.stage] ?? badge.stage);
}

export function useGraphThreadRowStatuses(
  input: ExperimentalThreadRowMetadataDataInput,
): ThreadRowHandoffMap {
  const rpc = useRpc<typeof rpcContract>();
  const [statuses, setStatuses] = useState<ThreadRowHandoffMap>({});
  const requestRef = useRef(0);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const keys = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const thread of input.threads) {
      if (thread.id !== "" && !seen.has(thread.id)) {
        seen.add(thread.id);
        out.push(thread.id);
        if (out.length >= 200) {
          break;
        }
      }
    }
    return out;
  }, [input.threads]);

  const keysSignature = useMemo(() => keys.join(","), [keys]);

  const fetchBatch = useCallback((batchKeys: readonly string[]) => {
    if (batchKeys.length === 0) {
      setStatuses({});
      return;
    }
    const requestId = ++requestRef.current;
    rpc
      .call("handoffSidebarThreadStatuses", { keys: [...batchKeys] })
      .then((loaded) => {
        if (requestId === requestRef.current) {
          setStatuses(loaded);
        }
      })
      .catch(() => {
        // Silently ignore transient sidebar metadata lookup errors.
      });
  }, [rpc]);

  useEffect(() => {
    fetchBatch(keys);
  }, [fetchBatch, keys, keysSignature]);

  const handleRealtime = useCallback((payload: unknown) => {
    if (typeof payload !== "object" || payload === null) {
      return;
    }
    const type = (payload as { type?: unknown }).type;
    if (typeof type === "string" && type.startsWith("handoff.")) {
      if (debounceRef.current !== null) {
        clearTimeout(debounceRef.current);
      }
      debounceRef.current = setTimeout(() => {
        debounceRef.current = null;
        fetchBatch(keys);
      }, 250);
    }
  }, [fetchBatch, keys]);
  useRealtime("graph-orchestrator", handleRealtime);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) {
        clearTimeout(debounceRef.current);
      }
    };
  }, []);

  return statuses;
}

export function GraphThreadRowBadge(
  props: ExperimentalThreadRowMetadataProps<ThreadRowHandoffMap>,
): React.JSX.Element | null {
  const badge = props.data[props.thread.id];
  if (badge === undefined || badge === null) {
    return null;
  }
  if (badge.status === "completed") {
    return null;
  }
  return (
    <span className={badgeToneClass(badge.status)} title={badge.title}>
      {badgeText(badge)}
    </span>
  );
}
