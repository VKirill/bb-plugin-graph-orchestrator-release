import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  experimental_FileLink as BbFileLink,
  experimental_Icon as BbIcon,
  useBbNavigate,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import type { DagRunDetail } from "@/src/contracts/dag-schemas";
import type {
  HandoffLiveCheck,
  HandoffPauseOrResumeCallInput,
  HandoffPipelineRecord,
  HandoffPipelineStatus,
  HandoffStage,
  HandoffStageThreadRecord,
  HandoffWorkType,
} from "@/src/contracts/handoff-schemas";
import type { DiscoveryBriefRecord, QualityLoopMode } from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import type { SpecGetRunArtifactsOutput } from "@/src/contracts/spec-schemas";
import { cardsOfRepair, REPEATED_AFTER_A_STOP, retryNumberOf, STARTED_AGAIN_ON_THE_MACHINE, textHasOnlyRemarksLeft } from "@/src/contracts/stage-keys";
import {
  ModelDisplayChip,
  ModelProviderLogo,
  resolveModelDisplay,
  resolveStageModelEntries,
  useOptionalProviderCatalog,
  type ModelDisplayEntry,
} from "./model-display";

const directiveAttributesSchema = z.object({
  run: z.string().min(1).optional(),
  brief: z.string().min(1).optional(),
  quality: z.enum(["blockers-only", "zero-bug-hunt"]).optional(),
});

type StepState = "done" | "active" | "pending" | "blocked";

const LEGACY_PIPELINE_STAGES = [
  { id: "discovery", label: "Бриф G1", subtitle: "Цель, ограничения и варианты A/B/C" },
  { id: "spec", label: "Спецификация G2", subtitle: "План, архитектура и критерии проверки" },
  { id: "smart-dfa", label: "Проверка графа G3", subtitle: "Зависимости и правила безопасности" },
  { id: "critic", label: "Критик плана G4", subtitle: "Холодная проверка на лишнюю сложность" },
  { id: "tdd", label: "TDD-замок", subtitle: "Тест падает до правок и фиксирует цель" },
  { id: "execution", label: "Исполнение", subtitle: "Волны задач и финальная проверка" },
] as const;

const ROUTE_LABELS: Record<string, string> = {
  feature: "Функция",
  fix: "Исправление",
  docs: "Документы",
  research: "Исследование",
};

const WORK_TYPE_LABELS: Record<HandoffWorkType, string> = {
  backend: "Backend",
  "frontend-design": "Дизайн / UI",
  "content-post": "Пост / Текст",
  "marketing-ads": "Маркетинг",
  "research-docs": "Исследование",
};

const STATUS_LABELS: Record<HandoffPipelineStatus, string> = {
  running: "Работает",
  awaiting_human: "Ждёт решения",
  paused: "Пауза",
  completed: "Готово",
  failed: "Ошибка",
};

const STEP_STATE_LABELS: Record<StepState, string> = {
  done: "готово",
  active: "в работе",
  pending: "ждёт",
  blocked: "внимание",
};

export interface StageThreadChipItem {
  threadId: string;
  label: string;
  status: HandoffStageThreadRecord["status"];
  verdict: HandoffStageThreadRecord["verdict"];
  modelEntry: ModelDisplayEntry | null;
}

interface LiveStageRow {
  stage: HandoffStage;
  label: string;
  state: StepState;
  modelEntries: readonly ModelDisplayEntry[];
  detail: string | null;
  threads: readonly StageThreadChipItem[];
}

const RESEARCH_RAY_LABELS: Record<string, string> = {
  "research-arch": "архитектура",
  "research-patterns": "паттерны",
  "research-deps": "риски и связи",
};

const CRITIC_LABELS: Record<string, string> = {
  "spec-critic": "спека",
  "code-critic": "код",
  "security-critic": "безопасность",
  "visual-critic": "визуал",
  "content-editor": "редактор",
};

export function extractStage0ChangedFiles(
  stageThreads: readonly HandoffStageThreadRecord[],
  limit = 5,
): string[] {
  const latestStage0 = [...stageThreads]
    .reverse()
    .find((r) => r.stage === "stage0_verify" && typeof r.summary === "string" && r.summary.trim() !== "");
  if (latestStage0?.summary === undefined || latestStage0.summary === null) {
    return [];
  }
  const files: string[] = [];
  const seen = new Set<string>();
  for (const line of latestStage0.summary.split(/\r?\n/)) {
    const match = line.match(/^\s*-\s+([^\s(]+)\s+\((?:\+\d+\/-\d+|untracked|binary)\)/);
    const relPath = match?.[1]?.trim();
    if (relPath !== undefined && relPath !== "" && !seen.has(relPath)) {
      seen.add(relPath);
      files.push(relPath);
      if (files.length >= limit) {
        break;
      }
    }
  }
  return files;
}

/** A round answers new findings of a review, so it is not called another attempt at the same work. */
function repairLabel({ stageKey, nodeId }: Pick<HandoffStageThreadRecord, "stageKey" | "nodeId">): string {
  const [, kind, round] = /^fixer:([rc])(\d+)/.exec(stageKey) ?? [];
  const cards = cardsOfRepair(stageKey)?.nodeIds.join(", ") ?? nodeId;
  return (cards === null ? "" : cards + " · ") + (kind === "c" ? "завершающий круг " : "круг ") + (round ?? "1") +
    (retryNumberOf(stageKey) > 0 ? " · повтор" : "");
}

export function formatStageThreadChipLabel(
  record: Pick<HandoffStageThreadRecord, "stage" | "stageKey" | "nodeId" | "modelRole">,
  indexInStage: number,
  totalInStage: number,
): string {
  if (record.stage === "wave_exec" && record.nodeId !== null && record.nodeId.trim() !== "") {
    return record.nodeId;
  }
  if (record.stage === "research_fanout") {
    const rayKey = record.stageKey.split(":").pop() ?? record.modelRole;
    return RESEARCH_RAY_LABELS[rayKey] ?? rayKey;
  }
  if (record.stage === "review_fanout") {
    return CRITIC_LABELS[record.modelRole] ?? record.modelRole;
  }
  if (record.stage === "fixer") {
    return repairLabel(record);
  }
  if (totalInStage > 1) {
    return "раунд " + String(indexInStage + 1);
  }
  return "чат";
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message !== "" ? error.message : fallback;
}

function useOptionalNavigate(): ReturnType<typeof useBbNavigate> | null {
  try {
    return useBbNavigate();
  } catch {
    return null;
  }
}

function shortId(value: string): string {
  return value.length <= 16 ? value : value.slice(0, 14) + "…";
}

function stageOrderForPipeline(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): readonly { stage: HandoffStage; label: string }[] {
  const workType = pipeline.workType ?? "backend";
  if (workType === "content-post") {
    const hasRevise = pipeline.fixRound > 0 || stageThreads.some((item) => item.stage === "content_revise");
    return [
      { stage: "content_draft", label: "Черновик текста" },
      { stage: "content_voice_review", label: "Проверка голоса" },
      ...(hasRevise ? [{ stage: "content_revise" as const, label: "Редактура текста" }] : []),
      { stage: "content_ai_detect", label: "Фильтр текста" },
      { stage: "done", label: "Готовый пост" },
    ];
  }
  const hasResearchFanout =
    pipeline.parallelResearchEnabled === true ||
    pipeline.stage === "research_fanout" ||
    stageThreads.some((item) => item.stage === "research_fanout");
  if (pipeline.routeKind === "research") {
    return [
      ...(hasResearchFanout ? [{ stage: "research_fanout" as const, label: "Трёхлучевой ресерч (3 модели)" }] : []),
      { stage: "wave_exec", label: hasResearchFanout ? "Сводка отчётов" : "Исследование" },
      { stage: "done", label: "Итог" },
    ];
  }
  const hasFixer = pipeline.fixRound > 0 || stageThreads.some((item) => item.stage === "fixer");
  const hasRecovery = stageThreads.some((item) => item.stage === "recovery_architect");
  // A run that is clean ends without a judge, so nobody is promised one.
  const hasJudge = pipeline.stage === "merge_judge" || stageThreads.some((item) => item.stage === "merge_judge");
  const needsStage0 = pipeline.routeKind !== "docs" && workType !== "research-docs" && workType !== "marketing-ads";
  if (pipeline.routeKind === "feature") {
    return [
      ...(hasResearchFanout ? [{ stage: "research_fanout" as const, label: "Трёхлучевой ресерч (3 модели)" }] : []),
      { stage: "spec_architect", label: "Архитектура и план" },
      { stage: "plan_critic", label: "Проверка плана" },
      { stage: "wave_exec", label: "Исполнение волн" },
      ...(needsStage0 ? [{ stage: "stage0_verify" as const, label: "Проверка сборки" }] : []),
      { stage: "review_fanout", label: "Холодное ревью" },
      ...(hasFixer ? [{ stage: "fixer" as const, label: "Исправление замечаний" }] : []),
      ...(hasRecovery ? [{ stage: "recovery_architect" as const, label: "Спасатель-архитектор" }] : []),
      ...(hasJudge ? [{ stage: "merge_judge" as const, label: "Решение о слиянии" }] : []),
    ];
  }
  return [
    { stage: "wave_exec", label: "Выполнение задачи" },
    ...(needsStage0 ? [{ stage: "stage0_verify" as const, label: "Проверка сборки" }] : []),
    { stage: "review_fanout", label: "Холодное ревью" },
    ...(hasFixer ? [{ stage: "fixer" as const, label: "Исправление замечаний" }] : []),
    ...(hasRecovery ? [{ stage: "recovery_architect" as const, label: "Спасатель-архитектор" }] : []),
    ...(hasJudge ? [{ stage: "merge_judge" as const, label: "Решение о слиянии" }] : []),
  ];
}

/** Null while the delivered work still stands. */
export function revertNotice(pipeline: Pick<HandoffPipelineRecord, "revert">): string | null {
  return pipeline.revert ? "Эту работу потом отменили, коммит " + pipeline.revert.commit.slice(0, 7) + "." : null;
}

const LIVE_CHECK_LABELS: Record<HandoffLiveCheck["state"], string> = {
  waiting: "Жду, когда появится",
  seen: "Уже видно",
  not_seen: "Не появилось за час",
  for_owner: "Проверьте сами",
};

/** One line per result people meet on the running product. */
export function liveCheckLines(pipeline: Pick<HandoffPipelineRecord, "liveChecks">): string[] {
  return (pipeline.liveChecks ?? []).map(({ state, look }) => LIVE_CHECK_LABELS[state] + ": " + look);
}

export function formatWaveExecutionDetail(
  pipeline: Pick<HandoffPipelineRecord, "waveTasks" | "setAside">,
  stageThreads: readonly Pick<HandoffStageThreadRecord, "status" | "verdict" | "nodeId" | "waveIndex">[],
): string {
  const left = (pipeline.setAside ?? []).flatMap((entry) => entry.tasks.map((task) => task.nodeId));
  const matchingThreads = stageThreads.filter((record) => record.nodeId === null || !left.includes(record.nodeId));
  const without = left.length === 0 ? "" : " · отложено: " + left.join(", ");
  const totalTasks = pipeline.waveTasks.length;
  const doneCount = matchingThreads.filter((record) => record.status === "completed" && record.verdict === "pass").length;
  const baseTasks = String(doneCount) + "/" + String(totalTasks) + " задач";
  if (totalTasks <= 1) {
    return baseTasks + without;
  }
  const waveIndices = [...new Set(pipeline.waveTasks.map((task) => task.waveIndex))].sort((a, b) => a - b);
  if (waveIndices.length <= 1) {
    return baseTasks + " (" + String(totalTasks) + " параллельно)" + without;
  }
  const passedNodeIds = new Set(
    matchingThreads
      .filter((record) => record.status === "completed" && record.verdict === "pass" && record.nodeId !== null)
      .map((record) => record.nodeId!),
  );
  let activeWavePos = waveIndices.length - 1;
  for (let i = 0; i < waveIndices.length; i += 1) {
    const waveTasks = pipeline.waveTasks.filter((task) => task.waveIndex === waveIndices[i]);
    if (waveTasks.some((task) => !passedNodeIds.has(task.nodeId))) {
      activeWavePos = i;
      break;
    }
  }
  const activeWaveIndex = waveIndices[activeWavePos]!;
  const activeWaveTasks = pipeline.waveTasks.filter((task) => task.waveIndex === activeWaveIndex);
  const isPilotWave = activeWaveTasks.length === 1 && activeWaveTasks[0]?.isPilot === true;
  const waveMode =
    isPilotWave
      ? " (пилот)"
      : activeWaveTasks.length > 1
        ? " (" + String(activeWaveTasks.length) + " параллельно)"
        : "";
  const nextWaveIndex = waveIndices[activeWavePos + 1];
  const nextWaveCount = nextWaveIndex === undefined
    ? 0
    : pipeline.waveTasks.filter((task) => task.waveIndex === nextWaveIndex).length;
  const nextHint =
    activeWaveTasks.length === 1 && nextWaveCount > 1
      ? " · далее " + String(nextWaveCount) + " параллельно"
      : "";
  return (
    "волна " +
    String(activeWavePos + 1) +
    "/" +
    String(waveIndices.length) +
    waveMode +
    " · " +
    baseTasks +
    nextHint +
    without
  );
}

function buildLiveStageRows(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  providers: ReturnType<typeof useOptionalProviderCatalog>,
): LiveStageRow[] {
  const ordered = stageOrderForPipeline(pipeline, stageThreads);
  const currentIndex = ordered.findIndex((item) => item.stage === pipeline.stage);

  return ordered.map((item, index) => {
    const matching = stageThreads.filter((record) => record.stage === item.stage);
    const latest = matching.length > 0 ? matching[matching.length - 1]! : null;
    const isCurrent = item.stage === pipeline.stage;

    const hasUnresolvedFailure =
      latest !== null &&
      (latest.status === "failed" ||
        latest.status === "archived" ||
        (latest.status === "completed" && latest.verdict !== "pass"));

    let state: StepState = "pending";
    if (pipeline.status === "completed" || (item.stage === "done" && pipeline.stage === "done")) {
      state = "done";
    } else if (isCurrent) {
      if (pipeline.status === "failed") {
        state = "blocked";
      } else if (pipeline.status === "awaiting_human" || pipeline.status === "paused") {
        state = "blocked";
      } else {
        state = "active";
      }
    } else if (currentIndex >= 0 && index < currentIndex) {
      state = "done";
    } else if (matching.some((record) => record.status === "running")) {
      state = "active";
    } else if (pipeline.status === "failed" && hasUnresolvedFailure) {
      state = "blocked";
    } else if (matching.some((record) => record.status === "completed")) {
      state = "done";
    }

    let detail: string | null = null;
    if (latest !== null) {
      if (latest.blockers.length > 0) {
        detail = "замечаний: " + String(latest.blockers.length);
      } else if (matching.length > 1 && (item.stage === "content_voice_review" || item.stage === "content_revise" || item.stage === "fixer")) {
        const rounds = new Set(matching.map((record) => /:[rc]\d+/.exec(record.stageKey)?.[0] ?? record.stageKey));
        detail = "круг " + String(rounds.size);
      } else if (item.stage === "wave_exec" && pipeline.waveTasks.length > 0) {
        detail = formatWaveExecutionDetail(pipeline, matching);
      }
    }

    const navigable = matching.filter(isNavigableStageThread);
    const threads: StageThreadChipItem[] = navigable.map((record, threadIdx) => ({
      threadId: record.threadId,
      label: formatStageThreadChipLabel(record, threadIdx, navigable.length),
      status: record.status,
      verdict: record.verdict,
      modelEntry: resolveModelDisplay(record, providers),
    }));

    return {
      stage: item.stage,
      label: item.label,
      state,
      modelEntries: resolveStageModelEntries(matching, providers),
      detail,
      threads,
    };
  });
}

function isNavigableStageThread(item: HandoffStageThreadRecord): boolean {
  return (
    item.role !== "host" &&
    item.threadId.startsWith("thr_") &&
    !item.threadId.startsWith("synthetic:") &&
    !item.threadId.startsWith("host-stage0:") &&
    !item.threadId.startsWith("content-ai-detect:")
  );
}

function activeStageThreadForPipeline(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffStageThreadRecord | null {
  const running = stageThreads.find((item) => item.status === "running" && isNavigableStageThread(item));
  if (running !== undefined) {
    return running;
  }
  for (let index = stageThreads.length - 1; index >= 0; index -= 1) {
    const candidate = stageThreads[index]!;
    if (isNavigableStageThread(candidate)) {
      return candidate;
    }
  }
  if (pipeline.parentThreadId !== null && pipeline.parentThreadId.startsWith("thr_")) {
    return null;
  }
  return null;
}

function legacyStepStates(
  run: DagRunDetail | null,
  brief: DiscoveryBriefRecord | null,
  specArtifacts: SpecGetRunArtifactsOutput | null,
): StepState[] {
  const discoveryDone = brief?.status === "approved" || run !== null;
  const discoveryState: StepState = discoveryDone ? "done" : brief !== null ? "active" : "pending";
  const routeKind = run?.summary.routeKind ?? brief?.routeKind ?? null;
  const gate = specArtifacts?.gateStatus;

  if (routeKind !== "feature") {
    const execState: StepState = run === null
      ? "pending"
      : run.summary.status === "completed"
        ? "done"
        : run.summary.status === "failed" || run.summary.status === "cancelled"
          ? "blocked"
          : "active";
    const passthrough: StepState = run !== null ? "done" : "pending";
    return [discoveryState, passthrough, passthrough, passthrough, passthrough, execState];
  }

  const specState: StepState = gate?.g2SpecReady ? "done" : discoveryDone ? "active" : "pending";
  const dfaState: StepState = gate?.g3DfaPassed ? "done" : gate?.g2SpecReady ? "active" : "pending";
  const criticState: StepState = gate?.g4CriticApproved
    ? "done"
    : gate?.g3DfaPassed
      ? "active"
      : "pending";
  const tddState: StepState = gate?.tddRedConfirmed ? "done" : gate?.g4CriticApproved ? "active" : "pending";
  const execState: StepState = run?.summary.status === "completed"
    ? "done"
    : gate?.executionUnlocked
      ? "active"
      : "pending";
  return [discoveryState, specState, dfaState, criticState, tddState, execState];
}

function isRelevantRealtimeEvent(payload: unknown, runId: string | undefined, briefId: string | undefined): boolean {
  if (typeof payload !== "object" || payload === null) {
    return false;
  }
  const record = payload as Record<string, unknown>;
  const type = typeof record.type === "string" ? record.type : typeof record.kind === "string" ? record.kind : "";
  if (
    type.startsWith("handoff.") ||
    type.startsWith("exec.") ||
    type.startsWith("review.") ||
    type.startsWith("spec.") ||
    type === "brief-updated" ||
    type === "g1-approved"
  ) {
    const payloadRunId = typeof record.runId === "string" ? record.runId : null;
    const payloadBriefId = typeof record.briefId === "string" ? record.briefId : null;
    if (payloadRunId !== null && runId !== undefined && payloadRunId !== runId) {
      return false;
    }
    if (payloadBriefId !== null && briefId !== undefined && payloadBriefId !== briefId) {
      return false;
    }
    return true;
  }
  return false;
}

export function GraphOrchDirectiveCard(props: PluginMessageDirectiveProps): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useOptionalNavigate();
  const providers = useOptionalProviderCatalog();
  const parsedAttributes = useMemo(
    () => directiveAttributesSchema.safeParse(props.attributes),
    [props.attributes],
  );
  const runId = parsedAttributes.success ? parsedAttributes.data.run : undefined;
  const briefId = parsedAttributes.success ? parsedAttributes.data.brief : undefined;
  const qualityAttr: QualityLoopMode | undefined = parsedAttributes.success ? parsedAttributes.data.quality : undefined;

  const [handoffPipeline, setHandoffPipeline] = useState<HandoffPipelineRecord | null>(null);
  const [stageThreads, setStageThreads] = useState<HandoffStageThreadRecord[]>([]);
  const [dagRun, setDagRun] = useState<DagRunDetail | null>(null);
  const [brief, setBrief] = useState<DiscoveryBriefRecord | null>(null);
  const [specArtifacts, setSpecArtifacts] = useState<SpecGetRunArtifactsOutput | null>(null);
  const [specArtifactsError, setSpecArtifactsError] = useState("");
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [expandedStages, setExpandedStages] = useState<Record<string, boolean>>({});
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const requestRef = useRef(0);
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!parsedAttributes.success || (runId === undefined && briefId === undefined)) {
      return;
    }
    const requestId = ++requestRef.current;
    setLoading(true);
    setError("");
    setSpecArtifactsError("");
    try {
      let specErr = "";
      const [handoffResult, runResult, briefResult, specResult] = await Promise.all([
        runId === undefined
          ? Promise.resolve(null)
          : rpc.call("handoffGetStatus", { runId }).catch(() => null),
        runId === undefined
          ? Promise.resolve(null)
          : rpc.call("getRun", { runId }).catch(() => null),
        briefId === undefined
          ? Promise.resolve(null)
          : rpc.call("pmListDiscoveryBriefs", {}).then((list) => list.find((item) => item.briefId === briefId) ?? null).catch(() => null),
        runId === undefined
          ? Promise.resolve(null)
          : rpc.call("specGetRunArtifacts", { runId, limit: 50 }).catch((err: unknown) => {
            specErr = errorMessage(err, "Spec verification unavailable.");
            return null;
          }),
      ]);

      if (!mountedRef.current || requestId !== requestRef.current) {
        return;
      }
      setHandoffPipeline(handoffResult?.pipeline ?? null);
      setStageThreads(handoffResult?.stageThreads ?? []);
      setDagRun(runResult);
      setBrief(briefResult);
      setSpecArtifacts(specResult);
      setSpecArtifactsError(specErr);
    } catch (err) {
      if (mountedRef.current && requestId === requestRef.current) {
        setError(errorMessage(err, "Не удалось обновить карточку оркестратора."));
      }
    } finally {
      if (mountedRef.current && requestId === requestRef.current) {
        setLoading(false);
      }
    }
  }, [briefId, parsedAttributes.success, rpc, runId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleRealtime = useCallback((payload: unknown) => {
    if (isRelevantRealtimeEvent(payload, runId, briefId)) {
      void refresh();
    }
  }, [briefId, refresh, runId]);
  useRealtime("graph-orchestrator", handleRealtime);

  const runPipelineControl = useCallback(async (action: HandoffPauseOrResumeCallInput["action"]) => {
    if (handoffPipeline === null || busyAction) {
      return;
    }
    setBusyAction(true);
    setError("");
    setNotice("");
    try {
      const result = await rpc.call("handoffPauseOrResume", {
        runId: handoffPipeline.runId,
        action,
      });
      if (!result.ok) {
        setError("Не удалось выполнить действие: " + (result.message ?? result.reasonCode));
      } else {
        setNotice(
          action === "pause"
            ? "Работа поставлена на паузу."
            : action === "resume" || action === "continue"
              ? "Работа продолжена."
              : action === "retry"
                ? "Этап перезапущен — работа продолжается."
                : result.pipeline?.status === "completed"
                  ? "Задача подтверждена и завершена."
                  : "Работа продолжается.",
        );
      }
      await refresh();
    } catch (err) {
      setError(errorMessage(err, "Ошибка управления пайплайном."));
    } finally {
      setBusyAction(false);
    }
  }, [busyAction, handoffPipeline, refresh, rpc]);

  if (!parsedAttributes.success || (runId === undefined && briefId === undefined)) {
    return (
      <div className="go-directive-card go-live-card" data-message-id={props.message.id} role="region" aria-label="Карточка граф-оркестратора">
        <div className="go-live-card-head">
          <div className="go-live-card-brand">
            <span className="go-live-card-mark" aria-hidden="true">
              <BbIcon name="Layers" className="go-sidebar-inline-icon" />
            </span>
            <div className="go-live-card-titles">
              <span className="go-live-card-kicker">Граф-оркестратор</span>
              <strong className="go-live-card-title">Graph Orchestrator handoff unavailable</strong>
            </div>
          </div>
        </div>
        <p className="go-sidebar-muted">Директива не содержит корректного идентификатора запуска или брифа.</p>
      </div>
    );
  }

  if (handoffPipeline !== null) {
    const rows = buildLiveStageRows(handoffPipeline, stageThreads, providers);
    const activeThread = activeStageThreadForPipeline(handoffPipeline, stageThreads);
    const workType = handoffPipeline.workType ?? "backend";
    const routeLabel = workType === "content-post"
      ? WORK_TYPE_LABELS["content-post"]
      : ROUTE_LABELS[handoffPipeline.routeKind] ?? handoffPipeline.routeKind;
    const statusLabel = STATUS_LABELS[handoffPipeline.status];
    const canPauseOrResume = handoffPipeline.status === "running" || handoffPipeline.status === "paused";
    const canAdvance = handoffPipeline.status === "awaiting_human";
    const canRetry = handoffPipeline.status === "failed";
    const machineStopped = handoffPipeline.humanStopReason === "infrastructure_offline";
    const checksStopped = machineStopped && handoffPipeline.stage === "stage0_verify";
    // Such a stage has not done its work yet, so there is nothing to confirm or to improve: only to repeat.
    const onlyRepeat = !checksStopped && (machineStopped ? STARTED_AGAIN_ON_THE_MACHINE.has(handoffPipeline.stage)
      : REPEATED_AFTER_A_STOP.has(handoffPipeline.stage) && !textHasOnlyRemarksLeft(handoffPipeline, stageThreads));
    const advanceLabel =
      checksStopped
        ? "Продолжить без этих проверок"
        : handoffPipeline.stage === "plan_critic"
        ? "Запустить план в работу"
        : handoffPipeline.stage === "wave_exec"
          ? "Продолжить к проверке"
          : handoffPipeline.stage === "spec_architect"
            ? "Повторить планирование"
            : handoffPipeline.stage === "fixer" || handoffPipeline.stage === "recovery_architect"
              ? "Продолжить к проверке"
              : "Подтвердить и завершить";

    return (
      <div className="go-directive-card go-live-card" data-message-id={props.message.id} role="region" aria-label="Живая карточка граф-оркестратора">
        <div className="go-live-card-head">
          <div className="go-live-card-brand">
            <span className="go-live-card-mark" aria-hidden="true">
              <BbIcon name="Layers" className="go-sidebar-inline-icon" />
            </span>
            <div className="go-live-card-titles">
              <span className="go-live-card-kicker">Граф · Автономная работа</span>
              <strong className="go-live-card-title">{handoffPipeline.title}</strong>
            </div>
          </div>
          <div className="go-live-card-pills">
            <span className="go-live-pill">{routeLabel}</span>
            <span className={"go-live-pill go-live-pill-" + handoffPipeline.status}>{statusLabel}</span>
          </div>
        </div>

        {error !== "" ? <div className="go-sidebar-error" role="alert">{error}</div> : null}
        {notice !== "" ? <div className="go-sidebar-notice" role="status">{notice}</div> : null}
        {handoffPipeline.error !== null ? (
          handoffPipeline.error.length > 150 ? (
            <details className="go-live-error-details" role="alert">
              <summary className="go-live-error-summary">
                {handoffPipeline.error.slice(0, 140).trim()}…
              </summary>
              <div className="go-live-error-body">{handoffPipeline.error}</div>
            </details>
          ) : (
            <div className="go-sidebar-error" role="alert">{handoffPipeline.error}</div>
          )
        ) : null}
        {liveCheckLines(handoffPipeline).map((line) => <p key={line} className="go-sidebar-muted">{line}</p>)}
        {handoffPipeline.revert ? <p className="go-sidebar-muted">{revertNotice(handoffPipeline)}</p> : null}

        <ol className="go-live-steps" aria-label="Этапы работы">
          {rows.map((row, index) => {
            const hasThreads = navigate !== null && row.threads.length > 0;
            const hasSingleThread = hasThreads && row.threads.length === 1;
            const hasMultiThreads = hasThreads && row.threads.length > 1;
            const isExpanded =
              hasMultiThreads &&
              (row.state === "active" || row.state === "blocked" || expandedStages[row.stage] === true);
            const handleRowClick = () => {
              if (!hasThreads || navigate === null) {
                return;
              }
              if (hasSingleThread) {
                navigate.toThread(row.threads[0]!.threadId, { split: true });
                return;
              }
              setExpandedStages((prev) => ({ ...prev, [row.stage]: !isExpanded }));
            };

            return (
              <li
                key={row.stage}
                className={
                  "go-live-step go-live-step-" +
                  row.state +
                  (hasThreads ? " go-live-step-clickable" : "")
                }
              >
                <div
                  className="go-live-step-row"
                  role={hasThreads ? "button" : undefined}
                  tabIndex={hasThreads ? 0 : undefined}
                  aria-expanded={hasMultiThreads ? isExpanded : undefined}
                  onClick={hasThreads ? handleRowClick : undefined}
                  onKeyDown={
                    hasThreads
                      ? (event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            handleRowClick();
                          }
                        }
                      : undefined
                  }
                  title={
                    hasSingleThread
                      ? "Открыть чат этапа"
                      : hasMultiThreads
                        ? isExpanded
                          ? "Скрыть чаты этапа"
                          : "Показать все чаты этапа (" + String(row.threads.length) + ")"
                        : undefined
                  }
                >
                  <span className="go-live-step-dot" aria-hidden="true">
                    {row.state === "done" ? "✓" : row.state === "active" ? "●" : row.state === "blocked" ? "!" : String(index + 1)}
                  </span>
                  <div className="go-live-step-main">
                    <span className="go-live-step-label">{row.label}</span>
                    {row.modelEntries.length > 0 || row.detail !== null ? (
                      <span className="go-live-step-meta">
                        {row.modelEntries.slice(0, 3).map((entry) => (
                          <ModelDisplayChip key={entry.key} entry={entry} compact />
                        ))}
                        {row.detail !== null ? (
                          <span className="go-live-step-detail">
                            {row.modelEntries.length > 0 ? "· " : ""}
                            {row.detail}
                          </span>
                        ) : null}
                      </span>
                    ) : null}
                  </div>
                  <span className={"go-live-step-state go-live-step-state-" + row.state}>
                    {STEP_STATE_LABELS[row.state]}
                    {hasSingleThread ? <span className="go-live-step-affordance" aria-hidden="true"> ↗</span> : null}
                    {hasMultiThreads ? (
                      <span className="go-live-step-affordance" aria-hidden="true">
                        {isExpanded ? " ▾" : " ▸"}
                      </span>
                    ) : null}
                  </span>
                </div>
                {isExpanded && navigate !== null ? (
                  <div className="go-live-step-threads" role="group" aria-label={"Чаты этапа: " + row.label}>
                    {row.threads.map((thread) => {
                      const chipState =
                        thread.status === "running"
                          ? "running"
                          : thread.status === "failed" || thread.verdict === "fail" || thread.verdict === "blocked"
                            ? "warn"
                            : "done";
                      const chipDot =
                        chipState === "running" ? "●" : chipState === "warn" ? "!" : "✓";
                      const modelTitle = thread.modelEntry !== null ? " · " + thread.modelEntry.modelLabel : "";
                      return (
                        <button
                          key={thread.threadId}
                          type="button"
                          className={"go-live-thread-chip go-live-thread-chip-" + chipState}
                          onClick={() => navigate.toThread(thread.threadId, { split: true })}
                          title={"Открыть чат: " + thread.label + modelTitle}
                        >
                          {thread.modelEntry !== null ? (
                            <ModelProviderLogo entry={thread.modelEntry} className="go-model-icon" />
                          ) : (
                            <span className="go-live-thread-chip-dot" aria-hidden="true">{chipDot}</span>
                          )}
                          <span>{thread.label}</span>
                          {chipState !== "running" ? (
                            <span className="go-live-thread-chip-dot" aria-hidden="true">{chipDot}</span>
                          ) : null}
                          <span className="go-live-thread-chip-arrow" aria-hidden="true">↗</span>
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>

        {(() => {
          const envId = handoffPipeline.environmentId;
          const changedFiles = envId ? extractStage0ChangedFiles(stageThreads, 5) : [];
          if (envId === null || envId === "" || changedFiles.length === 0 || BbFileLink === undefined) {
            return null;
          }
          return (
            <div className="go-live-files-strip" aria-label="Изменённые файлы">
              <span className="go-live-files-label">Файлы:</span>
              {changedFiles.map((filePath) => {
                const shortName = filePath.split("/").pop() ?? filePath;
                return (
                  <BbFileLink
                    key={filePath}
                    className="go-live-file-chip"
                    target={{ kind: "workspace", environmentId: envId, path: filePath }}
                    title={filePath}
                  >
                    {shortName}
                  </BbFileLink>
                );
              })}
            </div>
          );
        })()}

        <div className="go-live-card-foot">
          <div className="go-live-card-actions">
            {canAdvance && !onlyRepeat && (!machineStopped || checksStopped) ? (
              <button
                type="button"
                className="go-live-btn go-live-btn-primary"
                disabled={busyAction}
                onClick={() => void runPipelineControl("advance")}
              >
                {busyAction ? "Переводим…" : advanceLabel}
              </button>
            ) : null}
            {canAdvance ? (
              <button
                type="button"
                className={onlyRepeat ? "go-live-btn go-live-btn-primary" : "go-live-btn"}
                disabled={busyAction}
                onClick={() => void runPipelineControl("continue")}
              >
                {checksStopped ? "Повторить проверки" : onlyRepeat ? "Продолжить этот этап" : "Доработать и проверить"}
              </button>
            ) : null}
            {canRetry ? (
              <button
                type="button"
                className="go-live-btn go-live-btn-primary"
                disabled={busyAction}
                onClick={() => void runPipelineControl("retry")}
              >
                {busyAction ? "Запускаем…" : "Повторить / Продолжить"}
              </button>
            ) : null}
            {activeThread !== null && navigate !== null ? (
              <button
                type="button"
                className={canAdvance || canRetry ? "go-live-btn" : "go-live-btn go-live-btn-primary"}
                onClick={() => navigate.toThread(activeThread.threadId, { split: true })}
              >
                Открыть чат этапа
              </button>
            ) : null}
            {canPauseOrResume ? (
              <button
                type="button"
                className="go-live-btn"
                disabled={busyAction}
                onClick={() => void runPipelineControl(handoffPipeline.status === "paused" ? "resume" : "pause")}
              >
                {handoffPipeline.status === "paused" ? "Продолжить" : "Пауза"}
              </button>
            ) : null}
            {navigate !== null ? (
              <button
                type="button"
                className="go-live-btn"
                onClick={() => navigate.toPluginPanel("graph-orchestrator")}
              >
                Полная панель
              </button>
            ) : null}
          </div>
          <span className="go-live-card-id" title={handoffPipeline.runId}>
            {loading ? "обновляем…" : shortId(handoffPipeline.runId)}
          </span>
        </div>
      </div>
    );
  }

  // Fallback card for G1 discovery briefs or DAG runs without an autonomous handoff pipeline
  const routeKind = dagRun?.summary.routeKind ?? brief?.routeKind ?? null;
  const specVerificationUnavailable =
    runId !== undefined &&
    routeKind === "feature" &&
    (specArtifactsError !== "" || specArtifacts?.gateStatus === undefined);
  const legacyStates = legacyStepStates(dagRun, brief, specArtifacts);
  if (specVerificationUnavailable) {
    legacyStates[5] = "blocked";
  }
  const allCouncilSessions = specArtifacts === null
    ? []
    : [...(specArtifacts.latestCouncilSessions ?? []), ...specArtifacts.sessions];
  const latestCouncil = allCouncilSessions.reduce<(typeof allCouncilSessions)[number] | null>(
    (best, candidate) => (best === null || candidate.updatedAt > best.updatedAt || (candidate.updatedAt === best.updatedAt && candidate.sessionId > best.sessionId) ? candidate : best),
    null,
  );
  const latestFork = specArtifacts?.latestFork ?? specArtifacts?.forks[specArtifacts.forks.length - 1] ?? null;
  const totalSessions = specArtifacts?.totals?.sessions ?? specArtifacts?.sessions.length ?? 0;
  const totalForks = specArtifacts?.totals?.forks ?? specArtifacts?.forks.length ?? 0;
  const title = dagRun?.summary.title ?? brief?.title ?? "Запуск граф-оркестратора";
  const qualityLabel = qualityAttr === "zero-bug-hunt" ? "Без багов" : "Только блокеры";

  return (
    <div className="go-directive-card go-live-card" data-message-id={props.message.id} role="region" aria-label="Карточка граф-оркестратора">
      <div className="go-live-card-head">
        <div className="go-live-card-brand">
          <span className="go-live-card-mark" aria-hidden="true">
            <BbIcon name="Layers" className="go-sidebar-inline-icon" />
          </span>
          <div className="go-live-card-titles">
            <span className="go-live-card-kicker">Граф · Согласование и план</span>
            <strong className="go-live-card-title">{title}</strong>
          </div>
        </div>
        <div className="go-live-card-pills">
          <span className="go-live-pill">{routeKind === null ? "Маршрут уточняется" : (ROUTE_LABELS[routeKind] ?? routeKind)}</span>
          <span className="go-live-pill">{qualityLabel}</span>
          {specVerificationUnavailable ? <span className="go-live-pill go-live-pill-failed">Verification unavailable</span> : null}
        </div>
      </div>

      {error !== "" ? <div className="go-sidebar-error" role="alert">{error}</div> : null}

      <ol className="go-live-steps" aria-label="Этапы подготовки">
        {LEGACY_PIPELINE_STAGES.map((stage, index) => {
          const state = legacyStates[index] ?? "pending";
          return (
            <li key={stage.id} className={"go-live-step go-pipeline-step go-live-step-" + state + " go-pipeline-step-" + state}>
              <span className="go-live-step-dot" aria-hidden="true">
                {state === "done" ? "✓" : state === "active" ? "●" : state === "blocked" ? "!" : String(index + 1)}
              </span>
              <div className="go-live-step-main">
                <span className="go-live-step-label">{stage.label}</span>
                <span className="go-live-step-meta">{stage.subtitle}</span>
              </div>
              <span className={"go-live-step-state go-live-step-state-" + state}>
                {STEP_STATE_LABELS[state]}
              </span>
            </li>
          );
        })}
      </ol>

      {latestCouncil !== null || latestFork !== null ? (
        <div className="go-sidebar-muted">
          {latestCouncil !== null ? (
            <span>
              Council: {latestCouncil.sessionId} · {totalSessions} sessions
            </span>
          ) : null}
          {latestCouncil !== null && latestFork !== null ? <span> · </span> : null}
          {latestFork !== null ? (
            <span>
              Fork: {latestFork.forkId} · seq {latestFork.forkedAtSeq} · {totalForks} forks
            </span>
          ) : null}
        </div>
      ) : null}

      <div className="go-live-card-foot">
        <div className="go-live-card-actions">
          <button type="button" className="go-live-btn" disabled={loading} onClick={() => void refresh()}>
            {loading ? "Обновляем…" : "Обновить"}
          </button>
          {navigate !== null ? (
            <button type="button" className="go-live-btn go-live-btn-primary" onClick={() => navigate.toPluginPanel("graph-orchestrator")}>
              Открыть панель
            </button>
          ) : null}
        </div>
        {runId !== undefined ? (
          <span className="go-live-card-id" title={runId}>{shortId(runId)}</span>
        ) : briefId !== undefined ? (
          <span className="go-live-card-id" title={briefId}>{shortId(briefId)}</span>
        ) : null}
      </div>
    </div>
  );
}
