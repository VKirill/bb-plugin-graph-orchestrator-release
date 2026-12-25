/** Which models work for the four v2 roles: План, Кодер, Проверяющий, Сильный ремонт. */
import { useCallback, useState } from "react";
import { experimental_ProviderModelPicker as ProviderModelPicker, useRpc } from "@get-bb/plugin-sdk/app";
import type { ExperimentalProviderModelPickerValue } from "@get-bb/plugin-sdk/app";
import type { ModelRole, OrchestratorSettings, RoleModelBinding } from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { codeCanBeReadByAnother } from "@/src/shared/model-maker";
import { effortsWanted, MODEL_ROLES } from "../models/model-choice";
import { resolveModelDisplay } from "./model-display";
import { useOptionalProviders } from "./optional-bb";
import { PanelGroup } from "./panel-parts";
import { ROLE_WORDS } from "./role-words";
import { plural } from "./run-words";
import { OwnMark } from "./settings-parts";
import type { ScreenSettings } from "./settings-store";
import { useTargetData } from "./target-data";

type RoleModels = OrchestratorSettings["roleModels"];

function bindingOf({ providerId, model, reasoningLevel, serviceTier }: ExperimentalProviderModelPickerValue): RoleModelBinding | null {
  const [provider, name, level, tier] = [providerId.trim(), model.trim(), reasoningLevel.trim(), serviceTier?.trim() ?? ""];
  return provider === "" || name === "" || level === "" ? null : { providerId: provider, model: name, reasoningLevel: level, ...(tier === "" ? {} : { serviceTier: tier }) };
}

function ModelRow({ role, chosen, inUse, isOwn, disabled, onChange }: {
  role: ModelRole;
  chosen: RoleModels;
  inUse: RoleModels | null;
  isOwn: boolean;
  disabled: boolean;
  onChange(binding: RoleModelBinding | null): void;
}): React.JSX.Element {
  const { providers, status } = useOptionalProviders();
  const { name, says } = ROLE_WORDS[role];
  const current = (inUse ?? chosen)[role] ?? null;
  const isChosen = (chosen[role] ?? null) !== null;
  const shown = current === null ? (inUse === null ? "узнаём…" : "выберет BB") : resolveModelDisplay(current, providers)?.modelLabel ?? current.model;
  const [isOpen, setIsOpen] = useState(false);
  const [draft, setDraft] = useState<RoleModelBinding | null>(null);
  const look = useCallback((next: ExperimentalProviderModelPickerValue) => setDraft(bindingOf(next)), []);
  const save = (binding: RoleModelBinding | null): void => { setDraft(null); onChange(binding); };
  const start = draft ?? (current !== null && providers.some(({ id }) => id === current.providerId) ? current : null);
  const providerId = start?.providerId ?? providers[0]?.id;

  return (
    <details className="go-set-model" onToggle={(event) => { setIsOpen(event.currentTarget.open); setDraft(null); }}>
      <summary>
        <span><strong>{name} <OwnMark shown={isOwn} /></strong><small>{says}</small></span>
        <span>{shown}{isChosen || current === null ? null : <small>подобрана</small>}</span>
      </summary>
      {!isOpen ? null : <div className="go-set-model-body">
        {status !== "ready" || providerId === undefined ? <p className="go-sidebar-muted">BB пока не дал список моделей.</p> : (
          <ProviderModelPicker
            align="start" disabled={disabled} className="go-sidebar-model-picker" onChange={look}
            value={{ providerId, model: start?.model ?? "", reasoningLevel: start?.reasoningLevel ?? effortsWanted(role)[0]!, ...(start?.serviceTier === undefined ? {} : { serviceTier: start.serviceTier }) }}
          />
        )}
        <div className="go-sidebar-actions-row">
          {draft === null || JSON.stringify(draft) === JSON.stringify(current) ? null : (
            <button type="button" className="go-sidebar-primary-btn" disabled={disabled} onClick={() => save(draft)}>
              Выбрать {resolveModelDisplay(draft, providers)?.modelLabel ?? draft.model}
            </button>
          )}
          {isChosen ? <button type="button" className="go-sidebar-small-btn" disabled={disabled} onClick={() => save(null)}>Пусть подберёт сам</button> : null}
        </div>
      </div>}
    </details>
  );
}

const clearAllRoles = (): RoleModels => ({ planner: null, coder: null, critic: null, "fixer-strong": null });

export function ModelSettings({ screen, settings, disabled }: { screen: ScreenSettings; settings: OrchestratorSettings; disabled: boolean }): React.JSX.Element {
  const rpc = useRpc<typeof rpcContract>();
  const { own, hostId, save } = screen;
  const chosen = settings.roleModels;
  const reading = useTargetData(
    "models in use", JSON.stringify([hostId, chosen]), () => rpc.call("modelsInUse", { hostId, roleModels: chosen }), "Не удалось узнать, какие модели подключены",
  );
  const [isAsked, setIsAsked] = useState(false);
  const inUse = reading.data;
  const count = MODEL_ROLES.filter((role) => (chosen[role] ?? null) !== null).length;
  const isOwn = (role: ModelRole): boolean => own !== null && Object.hasOwn(own.roleModels ?? {}, role);

  return (
    <PanelGroup title="Модели" side={count === 0 ? "подобраны сами" : count === MODEL_ROLES.length ? "выбраны вами" : "часть выбрана вами"}>
      <div className="go-panel-card go-set-card">
        {reading.error === "" ? null : <p className="go-sidebar-error" role="alert">{reading.error}</p>}
        {inUse === null || codeCanBeReadByAnother(inUse) ? null : (
          <p className="go-sidebar-error" role="alert">
            Код пишет и проверяет одна компания, а своих ошибок она не видит. Подключите в BB ещё одного поставщика моделей или выберите для проверки другого.
          </p>
        )}
        {inUse !== null && MODEL_ROLES.every((role) => (inUse[role] ?? null) === null) ? (
          <p className="go-sidebar-muted">BB не назвал поставщиков, в которых вы вошли, поэтому модель он выберет сам.</p>
        ) : null}
        {MODEL_ROLES.map((role) => (
          <ModelRow
            key={role} role={role} chosen={chosen} inUse={inUse} isOwn={isOwn(role)} disabled={disabled}
            onChange={(binding) => save({ roleModels: { [role]: binding } })}
          />
        ))}
        {count === 0 ? null : isAsked ? (
          <div className="go-sidebar-question" role="group" aria-label="Подобрать модели заново">
            <p>
              Забыть {plural(count, "модель, которую", "модели, которые", "моделей, которые")} вы выбрали{own === null ? " для всех проектов" : ""}, и подобрать по тем
              поставщикам, в которых вы вошли в BB?{own === null ? "" : " Это только для этого проекта. Остальные проекты не изменятся."}
            </p>
            <div className="go-sidebar-actions-row">
              <button type="button" className="go-sidebar-small-btn" disabled={disabled} onClick={() => { setIsAsked(false); save({ roleModels: clearAllRoles() }); }}>Да, подобрать</button>
              <button type="button" className="go-sidebar-small-btn" onClick={() => setIsAsked(false)}>Оставить мои</button>
            </div>
          </div>
        ) : <button type="button" className="go-sidebar-small-btn" disabled={disabled} onClick={() => setIsAsked(true)}>Подобрать заново</button>}
      </div>
    </PanelGroup>
  );
}
