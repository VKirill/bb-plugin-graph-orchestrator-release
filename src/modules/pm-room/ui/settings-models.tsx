/** Which models work. Four groups are enough for most people; every role by itself is one press away. */
import { useCallback, useState } from "react";
import { experimental_ProviderModelPicker as ProviderModelPicker, useRpc } from "@get-bb/plugin-sdk/app";
import type { ExperimentalProviderModelPickerValue } from "@get-bb/plugin-sdk/app";
import type { OrchestratorSettings, RoleModelBinding } from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { codeCanBeReadByAnother } from "@/src/shared/model-maker";
import { effortsWanted, MODEL_ROLES, type ModelRole, ROLE_GROUPS, type RoleGroup } from "../models/model-choice";
import { resolveModelDisplay } from "./model-display";
import { useOptionalProviders } from "./optional-bb";
import { Fold, PanelGroup } from "./panel-parts";
import { GROUP_WORDS, ROLE_WORDS } from "./role-words";
import { plural } from "./run-words";
import { OwnMark } from "./settings-parts";
import type { ScreenSettings } from "./settings-store";
import { useTargetData } from "./target-data";

type RoleModels = OrchestratorSettings["roleModels"];

const sameModel = (one: RoleModelBinding | null, other: RoleModelBinding | null): boolean =>
  one?.providerId === other?.providerId && one?.model === other?.model;

function bindingOf({ providerId, model, reasoningLevel, serviceTier }: ExperimentalProviderModelPickerValue): RoleModelBinding | null {
  const [provider, name, level, tier] = [providerId.trim(), model.trim(), reasoningLevel.trim(), serviceTier?.trim() ?? ""];
  return provider === "" || name === "" || level === "" ? null : { providerId: provider, model: name, reasoningLevel: level, ...(tier === "" ? {} : { serviceTier: tier }) };
}

/** One line with the model that works; opened, it can be changed or left to the program again. */
function ModelRow({ name, says, roles, chosen, inUse, isOwn, disabled, onChange }: {
  name: string;
  says?: string;
  roles: readonly ModelRole[];
  chosen: RoleModels;
  inUse: RoleModels | null;
  isOwn: boolean;
  disabled: boolean;
  onChange(binding: RoleModelBinding | null): void;
}): React.JSX.Element {
  const { providers, status } = useOptionalProviders();
  // The stronger repair that nobody chose is another company's on purpose, so it does not make a group mixed.
  const isLeftOut = roles.length > 1 && (chosen["fixer-strong"] ?? null) === null;
  const working = roles.filter((role) => !isLeftOut || role !== "fixer-strong").map((role) => (inUse ?? chosen)[role] ?? null);
  const first = working[0] ?? null;
  const isOne = working.every((binding) => sameModel(binding, first));
  const isChosen = roles.some((role) => (chosen[role] ?? null) !== null);
  const shown = !isOne ? "разные" : first === null ? (inUse === null ? "узнаём…" : "выберет BB") : resolveModelDisplay(first, providers)?.modelLabel ?? first.model;
  const [isOpen, setIsOpen] = useState(false);
  /**
   * The picker of BB also reports a model nobody pressed, as soon as it is shown with one it does not know. Taken at once,
   * that replaced every model of the owner when the tab was opened. So what it says is only looked at until a button is pressed.
   */
  const [draft, setDraft] = useState<RoleModelBinding | null>(null);
  const look = useCallback((next: ExperimentalProviderModelPickerValue) => setDraft(bindingOf(next)), []);
  const save = (binding: RoleModelBinding | null): void => { setDraft(null); onChange(binding); };
  // The picker needs a provider it knows. One that is gone from BB is shown by its name only.
  const start = draft ?? (first !== null && providers.some(({ id }) => id === first.providerId) ? first : null);
  const providerId = start?.providerId ?? providers[0]?.id;
  return (
    <details className="go-set-model" onToggle={(event) => { setIsOpen(event.currentTarget.open); setDraft(null); }}>
      <summary>
        <span><strong>{name} <OwnMark shown={isOwn} /></strong>{says === undefined ? null : <small>{says}</small>}</span>
        <span>{shown}{isChosen || first === null ? null : <small>подобрана</small>}</span>
      </summary>
      {!isOpen ? null : <div className="go-set-model-body">
        {status !== "ready" || providerId === undefined ? <p className="go-sidebar-muted">BB пока не дал список моделей.</p> : (
          <ProviderModelPicker
            align="start" disabled={disabled} className="go-sidebar-model-picker" onChange={look}
            value={{ providerId, model: start?.model ?? "", reasoningLevel: start?.reasoningLevel ?? effortsWanted(roles[0]!)[0]!, ...(start?.serviceTier === undefined ? {} : { serviceTier: start.serviceTier }) }}
          />
        )}
        <div className="go-sidebar-actions-row">
          {draft === null || (isOne && JSON.stringify(draft) === JSON.stringify(first)) ? null : (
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

/** Empty means that the program picks, so nothing is written here that could be out of date tomorrow. */
const forAll = (roles: readonly ModelRole[], binding: RoleModelBinding | null): RoleModels => Object.fromEntries(roles.map((role) => [role, binding]));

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
  const isOwn = (roles: readonly ModelRole[]): boolean => own !== null && roles.some((role) => Object.hasOwn(own.roleModels ?? {}, role));
  const row = (roles: readonly ModelRole[], name: string, says?: string): React.JSX.Element => (
    <ModelRow
      key={name} name={name} {...(says === undefined ? {} : { says })} roles={roles} chosen={chosen} inUse={inUse} isOwn={isOwn(roles)} disabled={disabled}
      onChange={(binding) => save({ roleModels: forAll(roles, binding) })}
    />
  );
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
        {(Object.keys(ROLE_GROUPS) as RoleGroup[]).map((group) => row(ROLE_GROUPS[group], GROUP_WORDS[group].name, GROUP_WORDS[group].says))}
        <Fold title={"Все роли по отдельности: " + String(MODEL_ROLES.length)}>{() => MODEL_ROLES.map((role) => row([role], ROLE_WORDS[role]))}</Fold>
        {count === 0 ? null : isAsked ? (
          <div className="go-sidebar-question" role="group" aria-label="Подобрать модели заново">
            <p>
              Забыть {plural(count, "модель, которую", "модели, которые", "моделей, которые")} вы выбрали{own === null ? " для всех проектов" : ""}, и подобрать по тем
              поставщикам, в которых вы вошли в BB?{own === null ? "" : " Это только для этого проекта. Остальные проекты не изменятся."}
            </p>
            <div className="go-sidebar-actions-row">
              <button type="button" className="go-sidebar-small-btn" disabled={disabled} onClick={() => { setIsAsked(false); save({ roleModels: forAll(MODEL_ROLES, null) }); }}>Да, подобрать</button>
              <button type="button" className="go-sidebar-small-btn" onClick={() => setIsAsked(false)}>Оставить мои</button>
            </div>
          </div>
        ) : <button type="button" className="go-sidebar-small-btn" disabled={disabled} onClick={() => setIsAsked(true)}>Подобрать заново</button>}
      </div>
    </PanelGroup>
  );
}
