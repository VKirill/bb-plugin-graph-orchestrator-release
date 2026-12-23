/** The settings a screen shows: the common ones or those of one folder. It alone knows where a change has to go. */
import { useCallback, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type {
  OrchestratorSettings,
  ProjectSettingsChanges,
  ProjectSettingsOutput,
  ProjectSettingsUpdateInput,
  SettingsUpdateInput,
} from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { withChanges } from "../models/settings-changes";
import { keyOfTarget, placeOfTarget, type ScreenTarget } from "./composer-target";
import { useAction, useTargetData } from "./target-data";

export interface ScreenSettings {
  /** What the fields show. Null until it is known whose settings these are: a change of the common ones reaches every project. */
  settings: OrchestratorSettings | null;
  /** Null while the common settings hold here. */
  own: ProjectSettingsChanges | null;
  /** The machine of that folder. Null outside of a project: BB takes one by itself then. */
  hostId: string | null;
  /** The folder the own settings are for. Null when nobody could say it: own ones cannot be changed then. */
  folder: string | null;
  /** They were made for the whole project of BB, before each of its folders could have its own. */
  isOfWholeProject: boolean;
  /** How many values the project has of its own, also while they do not hold. */
  ownCount: number;
  /** A setup has marked costly places here. They hold whichever settings do, and go with the project's own values. */
  hasCostlyPlaces: boolean;
  loading: boolean;
  saving: boolean;
  /** The latest reading failed, so these may be the settings of somebody else by now. */
  isStale: boolean;
  error: string;
  savedNotice: string;
  refresh(): void;
  /** Into the settings that are shown. Whatever a project cannot have of its own goes through `saveCommon`. */
  save(changes: ProjectSettingsChanges): void;
  saveCommon(changes: SettingsUpdateInput): void;
  choose(isOwn: boolean): void;
  forgetOwn(): void;
}

function countOf({ roleModels, gitDelivery, ...fields }: ProjectSettingsChanges): number {
  return [roleModels ?? {}, gitDelivery ?? {}, fields].reduce((count, part) => count + Object.keys(part).length, 0);
}

export function useScreenSettings(target: ScreenTarget | null): ScreenSettings {
  const rpc = useRpc<typeof rpcContract>();
  const common = useTargetData("settings", () => rpc.call("settingsGet", null), "Не удалось загрузить общие настройки");
  const targetKey = keyOfTarget(target);
  const project = useTargetData(
    targetKey, () => rpc.call("projectSettingsGet", placeOfTarget(target!)), "Не удалось узнать, какие настройки действуют в этом проекте",
  );
  const action = useAction(targetKey ?? "settings", "Не удалось сохранить настройки");
  /** Shown while it is being saved; gone when the server refuses. */
  const [pending, setPending] = useState<OrchestratorSettings | null>(null);
  const { busy, run } = action;
  const { refresh: refreshCommon } = common;
  const { refresh: refreshProject } = project;

  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    const { type, projectId: changed } = (payload ?? {}) as { type?: unknown; projectId?: unknown };
    if (type !== "settings.updated") return;
    if (changed === undefined) void refreshCommon();
    // Whichever project of BB it was changed from: the settings belong to the folder, and several may hold the same one.
    void refreshProject();
  }, [refreshCommon, refreshProject]));

  const isStale = project.error !== "" || common.error !== "";
  const own = project.data?.isOwn === true ? project.data.changes : null;
  const section = project.data?.section ?? null;
  const stored = target !== null && project.data === null ? null : own === null ? common.data : project.data!.settings;

  const change = (id: string, act: () => Promise<string>, changes: SettingsUpdateInput = {}): void => {
    if (stored === null || busy !== null || isStale) return;
    setPending(withChanges(stored, changes));
    void run(id, async () => ({ ok: true, notice: await act() })).finally(() => setPending(null));
  };
  const changeProject = (id: string, input: Omit<ProjectSettingsUpdateInput, "section">, noticeOf: (now: ProjectSettingsOutput) => string): void => {
    if (section === null) return;
    change(id, async () => {
      const now = await rpc.call("projectSettingsUpdate", { section, ...input });
      project.put(now);
      return noticeOf(now);
    }, input.changes);
  };
  const saveCommon = (changes: SettingsUpdateInput): void => change("save", async () => {
    common.put({ ...await rpc.call("settingsUpdate", changes), envCatalogStatus: common.data?.envCatalogStatus ?? {} });
    return "Сохранено для всех проектов.";
  }, changes);

  return {
    settings: pending ?? stored,
    own,
    hostId: section?.hostId ?? null,
    folder: section?.folder ?? null,
    isOfWholeProject: project.data?.isOfWholeProject ?? false,
    ownCount: countOf(project.data?.changes ?? {}),
    hasCostlyPlaces: (project.data?.carefulPaths.length ?? 0) > 0,
    loading: stored === null && (common.loading || project.loading),
    saving: busy !== null,
    isStale,
    error: [action.error, project.error, common.error].find((text) => text !== "") ?? "",
    savedNotice: action.notice,
    refresh: () => { void refreshCommon(); void refreshProject(); },
    save: own === null ? saveCommon : (changes) => changeProject("save", { changes }, ({ isOwn }) => (isOwn
      ? "Сохранено только для этого проекта."
      : "Значение сохранено на будущее, но сейчас здесь действуют общие настройки: их включили в другом месте.")),
    saveCommon,
    choose: (isOwn) => changeProject("choose", { isOwn }, (now) => (now.isOwn ? "Теперь здесь действуют свои настройки." : "Теперь здесь действуют общие настройки.")),
    forgetOwn: () => changeProject("forget", { reset: true }, () => "Свои значения забыты, везде стоят общие."),
  };
}
