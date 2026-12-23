import { useRpc } from "@get-bb/plugin-sdk/app";
import type { PmGetProjectPassportOutput } from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { placeOfTarget, type ScreenTarget } from "./composer-target";
import { keepDrafts } from "@/src/shared/kept-drafts";
import { describeFailure } from "./target-data";

/** What came of saving stands with the text, so a screen that is closed and opened again knows it too. */
interface PlanItemDraft {
  kind: "idea" | "milestone";
  title: string;
  summary: string;
  isSaving: boolean;
  notice: string;
  error: string;
}

/** By the folder it will be saved in: a project of BB may hold several repositories, and an idea for one is none for another. */
const planItems = keepDrafts<PlanItemDraft>({ blank: { kind: "idea", title: "", summary: "", isSaving: false, notice: "", error: "" } });

export interface PlanItem {
  draft: PlanItemDraft;
  /** False until the folder is known. Nothing can be typed before that. */
  isOpen: boolean;
  change(part: Partial<Pick<PlanItemDraft, "kind" | "title" | "summary">>): void;
  save(): void;
}

export function usePlanItem(
  target: ScreenTarget | null, passport: PmGetProjectPassportOutput | null, refresh: () => Promise<void>,
): PlanItem {
  const rpc = useRpc<typeof rpcContract>();
  const place = target === null ? null : placeOfTarget(target, passport);
  const isOpen = passport !== null && place?.workspaceRoot !== undefined && place.hostId !== undefined;
  // The folder that was opened comes first. The machine may call it by another name once it answers, and the text would be gone.
  const key = isOpen ? JSON.stringify([place.projectId, target?.hostId ?? place.hostId, target?.workspaceRoot ?? place.workspaceRoot]) : "";
  const draft = planItems.useDraft(key);
  const put = (part: Partial<PlanItemDraft>): void => { if (isOpen) planItems.keep(key, { ...planItems.of(key), ...part }); };

  const save = async (): Promise<void> => {
    const { kind, title, summary, isSaving } = planItems.of(key);
    if (!isOpen || isSaving) return;
    if (title.trim() === "") return put({ notice: "", error: "Напишите короткое название." });
    put({ isSaving: true, notice: "", error: "" });
    try {
      const result = await rpc.call("pmSaveIdeaOrMilestone", {
        ...place, kind, title: title.trim(), ...(summary.trim() === "" ? {} : { summary: summary.trim() }),
      });
      // The owner may have begun the next one meanwhile.
      const now = planItems.of(key);
      put({
        isSaving: false, notice: (result.kind === "idea" ? "Идея сохранена в " : "Этап сохранён в ") + result.relPath + ".",
        title: now.title === title ? "" : now.title, summary: now.summary === summary ? "" : now.summary,
      });
      await refresh();
    } catch (error) {
      put({ isSaving: false, error: describeFailure(error, "Не удалось сохранить пункт плана") });
    }
  };
  return { draft, isOpen, change: (part) => put({ ...part, notice: "" }), save: () => void save() };
}
