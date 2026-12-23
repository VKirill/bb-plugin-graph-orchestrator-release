import { useCallback, useEffect, useMemo, useState } from "react";
import { experimental_useQuestionFormHost } from "@get-bb/plugin-sdk/app";
import type { PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import {
  abcOptionIdSchema,
  abcOptionSchema,
  appetiteSpecSchema,
  discoveryBriefRecordSchema,
  type AbcOption,
  type AbcOptionId,
  type AppetiteSpec,
} from "@/src/contracts/pm-schemas";
import { plural } from "./run-words";
import { describeFailure } from "./target-data";

const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);

const directPayloadSchema = z.object({
  briefId: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  briefSha: sha256HexSchema.optional(),
  approvedBriefSha: sha256HexSchema.optional(),
  appetite: appetiteSpecSchema,
  noGos: z.array(z.string().min(1)).min(1),
  options: z.array(abcOptionSchema).min(1),
  selectedOptionId: abcOptionIdSchema.nullable().optional(),
});

const abcInteractionPayloadSchema = z.union([
  z.object({ brief: discoveryBriefRecordSchema }),
  directPayloadSchema,
]);

interface NormalizedAbcPayload {
  briefId: string | null;
  title: string;
  approvedBriefSha: string | null;
  appetite: AppetiteSpec;
  noGos: readonly string[];
  options: readonly AbcOption[];
  selectedOptionId: AbcOptionId | null;
}

function normalizePayload(payload: z.infer<typeof abcInteractionPayloadSchema>): NormalizedAbcPayload {
  if ("brief" in payload) {
    const brief = payload.brief;
    return {
      briefId: brief.briefId,
      title: brief.title,
      approvedBriefSha: brief.briefSha,
      appetite: brief.appetite,
      noGos: brief.noGos,
      options: brief.options,
      selectedOptionId: brief.selectedOptionId,
    };
  }
  const recommended = payload.options.find((option) => option.recommended) ?? payload.options[0];
  return {
    briefId: payload.briefId ?? null,
    title: payload.title ?? "Выберите, как делать",
    approvedBriefSha: payload.approvedBriefSha ?? payload.briefSha ?? null,
    appetite: payload.appetite,
    noGos: payload.noGos,
    options: payload.options,
    selectedOptionId: payload.selectedOptionId ?? recommended?.id ?? null,
  };
}

const RISK_WORDS: Record<AbcOption["riskTier"], string> = { low: "риск низкий", medium: "риск средний", high: "риск высокий" };

function formatMinutes(minutes: number): string {
  return minutes >= 60 ? String(Math.round((minutes / 60) * 10) / 10) + " ч" : String(minutes) + " мин";
}

export function PmAbcInteractionForm(props: PluginPendingInteractionProps): React.JSX.Element {
  const formHost = experimental_useQuestionFormHost();
  const parsed = useMemo(() => abcInteractionPayloadSchema.safeParse(props.interaction.payload), [props.interaction.payload]);
  const payload = useMemo(() => (parsed.success ? normalizePayload(parsed.data) : null), [parsed]);
  const [selectedOptionId, setSelectedOptionId] = useState<AbcOptionId | null>(payload?.selectedOptionId ?? null);
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setSelectedOptionId(payload?.selectedOptionId ?? null);
  }, [payload]);

  const submitSelection = useCallback(async () => {
    if (payload === null || selectedOptionId === null || payload.approvedBriefSha === null || submitting) {
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      await props.submit({
        selectedOptionId,
        approveG1: true,
        approvedBriefSha: payload.approvedBriefSha,
      });
    } catch (err) {
      const message = describeFailure(err, "Не удалось отправить решение");
      setError(message);
      console.warn("[PmAbcInteractionForm.submit]", { message });
    } finally {
      setSubmitting(false);
    }
  }, [payload, props, selectedOptionId, submitting]);

  const cancelRequest = useCallback(async () => {
    if (cancelling) {
      return;
    }
    setCancelling(true);
    setError("");
    try {
      await props.cancel();
    } catch (err) {
      const message = describeFailure(err, "Не удалось отменить запрос");
      setError(message);
      console.warn("[PmAbcInteractionForm.cancel]", { message });
    } finally {
      setCancelling(false);
    }
  }, [cancelling, props]);

  const moveSelection = useCallback(
    (direction: 1 | -1) => {
      if (payload === null || payload.options.length === 0) {
        return;
      }
      const currentIndex = payload.options.findIndex((option) => option.id === selectedOptionId);
      const nextIndex = currentIndex < 0
        ? 0
        : (currentIndex + direction + payload.options.length) % payload.options.length;
      setSelectedOptionId(payload.options[nextIndex]?.id ?? null);
    },
    [payload, selectedOptionId],
  );

  useEffect(() => {
    if (payload === null) {
      return undefined;
    }
    return formHost.registerChoiceHandler((index) => {
      const option = payload.options[index];
      if (option === undefined) {
        return false;
      }
      setSelectedOptionId(option.id);
      return true;
    });
  }, [formHost, payload]);

  useEffect(() => {
    if (payload === null) {
      return undefined;
    }
    return formHost.registerActionHandler((action) => {
      if (action === "submit") {
        void submitSelection();
        return true;
      }
      if (action === "cancel") {
        void cancelRequest();
        return true;
      }
      if (action === "next") {
        moveSelection(1);
        return true;
      }
      if (action === "previous") {
        moveSelection(-1);
        return true;
      }
      return false;
    });
  }, [cancelRequest, formHost, moveSelection, payload, submitSelection]);

  if (payload === null) {
    return (
      <div className="go-abc-form go-abc-form-compact" data-question-form>
        <div className="go-error" role="alert">
          Варианты пришли с ошибкой, поэтому одобрить их нельзя. Попросите агента предложить их снова.
        </div>
        <div className="go-action-row">
          <button type="button" className="go-btn" onClick={() => void cancelRequest()}>
            Закрыть запрос
          </button>
        </div>
      </div>
    );
  }

  const densityClass = formHost.density === "compact" ? " go-abc-form-compact" : "";
  const submitShortcut = formHost.actionShortcuts.get("submit")?.label;
  const cancelShortcut = formHost.actionShortcuts.get("cancel")?.label;
  const canSubmit = selectedOptionId !== null && payload.approvedBriefSha !== null && !submitting && !cancelling;

  return (
    <section className={"go-abc-form" + densityClass} data-question-form aria-label="Выбор варианта">
      <header className="go-abc-head">
        {formHost.promptShownAbove === null ? <p className="go-directive-kicker">{props.interaction.title}</p> : null}
        <h3 className="go-directive-title">{payload.title}</h3>
        <div className="go-abc-appetite" aria-label="Размер работы и запреты">
          <span className="go-badge go-badge-quality">
            Не больше {formatMinutes(payload.appetite.maxMinutes)} · {plural(payload.appetite.maxWaves, "очередь", "очереди", "очередей")} задач
          </span>
          {payload.noGos.map((noGo) => (
            <span key={noGo} className="go-badge go-badge-nogo">
              Нельзя: {noGo}
            </span>
          ))}
        </div>
      </header>

      <div className="go-abc-grid" role="radiogroup" aria-label="Варианты">
        {payload.options.map((option, index) => {
          const selected = option.id === selectedOptionId;
          const shortcut = formHost.shortcuts.get(String(index))?.label;
          return (
            <div
              key={option.id}
              role="radio"
              aria-checked={selected}
              tabIndex={0}
              className={selected ? "go-abc-card go-abc-card-selected" : "go-abc-card"}
              onClick={() => setSelectedOptionId(option.id)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  setSelectedOptionId(option.id);
                }
              }}
            >
              <span className="go-abc-card-head">
                <span className="go-abc-option-id">{option.id}</span>
                <strong>{option.title}</strong>
                {option.recommended ? <span className="go-badge go-badge-recommended">советуем</span> : null}
                {shortcut !== undefined ? <kbd className="go-shortcut">{shortcut}</kbd> : null}
              </span>
              <span className="go-abc-summary">{option.summary}</span>
              <span className="go-badge-row">
                <span className="go-badge">{formatMinutes(option.estimatedMinutes)}</span>
                <span className="go-badge">{plural(option.estimatedWaves, "очередь", "очереди", "очередей")} задач</span>
                <span className={"go-badge go-risk-" + option.riskTier}>{RISK_WORDS[option.riskTier]}</span>
              </span>
              <span className="go-abc-tradeoffs">
                <strong>Чем придётся поступиться</strong>
                <ul>
                  {option.tradeOffs.map((tradeOff) => (
                    <li key={tradeOff}>{tradeOff}</li>
                  ))}
                </ul>
              </span>
            </div>
          );
        })}
      </div>

      {payload.approvedBriefSha === null ? (
        <p className="go-inline-error" role="alert">
          В запросе нет отметки о версии предложения, поэтому одобрить его нельзя. Попросите агента предложить варианты снова.
        </p>
      ) : null}
      {error !== "" ? (
        <div className="go-error" role="alert">
          {error}
        </div>
      ) : null}

      <div className="go-action-row go-abc-actions">
        <button type="button" className="go-btn go-btn-primary" disabled={!canSubmit} onClick={() => void submitSelection()}>
          {submitting ? "Одобряем…" : selectedOptionId === null ? "Выберите вариант" : "Одобрить вариант " + selectedOptionId}
          {submitShortcut !== undefined ? <kbd className="go-shortcut">{submitShortcut}</kbd> : null}
        </button>
        <button
          type="button"
          className="go-btn"
          disabled={submitting || cancelling}
          onClick={() => void cancelRequest()}
        >
          {cancelling ? "Отменяем…" : "Отмена"}
          {cancelShortcut !== undefined ? <kbd className="go-shortcut">{cancelShortcut}</kbd> : null}
        </button>
      </div>
    </section>
  );
}
