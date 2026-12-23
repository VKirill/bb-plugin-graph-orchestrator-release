import { useId, useState } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import type { RpcContract } from "@/src/contracts/rpc";
import type { HandoffPipelineStatus } from "@/src/contracts/handoff-schemas";

const statusLabels: Record<HandoffPipelineStatus, string> = {
  running: "в работе",
  paused: "приостановлен",
  awaiting_human: "ждёт решения",
  completed: "завершён",
  failed: "завершён с ошибкой",
  closed: "закрыт",
};

export function RunLink({ runId }: { runId: string }): React.JSX.Element {
  const rpc = useRpc<RpcContract>();
  const navigate = useBbNavigate();
  const id = useId();
  const [detail, setDetail] = useState("");
  const [busy, setBusy] = useState(false);

  async function openRun(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      const { pipeline } = await rpc.call("handoffGetStatus", { runId });
      if (!pipeline) {
        setDetail("Запуск недоступен.");
        return;
      }
      setDetail(pipeline.title + " — " + statusLabels[pipeline.status]);
      if (pipeline.parentThreadId) {
        navigate.toThread(pipeline.parentThreadId, { split: true });
      }
    } catch {
      setDetail("Не удалось открыть запуск. Попробуйте ещё раз.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <span>
      <a href={"#" + id} title={runId} aria-label={"Открыть запуск " + runId}
        onClick={(event) => {
          event.preventDefault();
          void openRun();
        }}>
        {busy ? "Открываем…" : "Открыть запуск"}
      </a>
      <span id={id} role="status">{detail && " · " + detail}</span>
    </span>
  );
}
