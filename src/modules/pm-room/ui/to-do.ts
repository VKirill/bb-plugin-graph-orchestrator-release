/** What a project still has to do: the stages of its plan and the ideas nobody has begun, as one list. Pure. */
import type { PmGetProjectPassportOutput } from "@/src/contracts/pm-schemas";

export interface ToDo {
  id: string;
  title: string;
  /** What it is, or more about it. */
  says: string;
  /** What the button writes into the chat. The owner reads it before sending it. */
  request: string;
}

const ASK_FIRST = " Сначала скажи простыми словами, что получится, и спроси, если чего-то не хватает.";
const ORDER = { in_progress: 0, pending: 1, done: 2 } as const;

export function toDoOf({ roadmapMilestones, ideas }: Pick<PmGetProjectPassportOutput, "roadmapMilestones" | "ideas">): { ahead: ToDo[]; done: string[] } {
  const milestones = roadmapMilestones.filter(({ status }) => status !== "done").sort((one, other) => ORDER[one.status] - ORDER[other.status]);
  return {
    ahead: [
      ...milestones.map(({ id, title, status }): ToDo => ({
        id, title, says: status === "in_progress" ? "Этап плана, уже начат" : "Этап плана",
        request: (status === "in_progress" ? "Продолжи этап" : "Возьми в работу этап") + " плана проекта «" + title + "» (" + id + ")." + ASK_FIRST,
      })),
      // An idea that became a stage stands above already, and one that was put away is not wanted.
      ...ideas.filter(({ status }) => status === "backlog").map(({ id, title, summary }): ToDo => ({
        id, title, says: summary.trim() === "" ? "Идея" : "Идея: " + summary.trim(),
        request: "Возьми в работу идею «" + title + "» (" + id + ")." + (summary.trim() === "" ? "" : " Суть: " + summary.trim()) + ASK_FIRST,
      })),
    ],
    done: roadmapMilestones.filter(({ status }) => status === "done").map(({ title }) => title),
  };
}
