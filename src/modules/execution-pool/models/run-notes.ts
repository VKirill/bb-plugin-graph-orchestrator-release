import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import type { StageResult } from "@/src/contracts/stage-result-schemas";
import { handoffOwnsPathsOverlap } from "./route-plan";
import { notedFindings } from "./stage-result";

export interface RunNote {
  runId: string;
  text: string;
  /** The files of the task the finding names, of all tasks when it names no single one. */
  files: string[];
}

export interface RunWithReviews {
  pipeline: Pick<HandoffPipelineRecord, "runId" | "createdAt" | "completedAt" | "waveTasks" | "setAside">;
  /** The forms the reviewers of the run handed in. */
  forms: readonly StageResult[];
}

/** The run that finished last comes first: a long or a resumed run can end after a younger one. */
export function byFinishDesc(a: RunWithReviews["pipeline"], b: RunWithReviews["pipeline"]): number {
  return (b.completedAt ?? b.createdAt) - (a.completedAt ?? a.createdAt);
}

/** What reviewers wrote down that held nothing, last finished run first. A text met again in an earlier run is left out. */
export function collectRunNotes(runs: readonly RunWithReviews[]): RunNote[] {
  const notes = new Map<string, RunNote>();
  for (const { pipeline, forms } of [...runs].sort((a, b) => byFinishDesc(a.pipeline, b.pipeline))) {
    // A task that was set aside has left the plan, but its findings still name it.
    const tasks = [...pipeline.waveTasks, ...(pipeline.setAside ?? []).flatMap(entry => entry.tasks)];
    for (const form of forms) {
      for (const finding of form.findings ?? []) {
        const [text] = notedFindings({ ...form, findings: [finding] });
        if (text === undefined || notes.has(text)) continue;
        const named = tasks.filter(task => task.nodeId === finding.task);
        const files = [...new Set((named.length > 0 ? named : tasks).flatMap(task => task.ownsPaths))];
        notes.set(text, { runId: pipeline.runId, text, files });
      }
    }
  }
  return [...notes.values()];
}

export function notesOnFiles(notes: readonly RunNote[], ownsPaths: readonly string[]): RunNote[] {
  return notes.filter(note => handoffOwnsPathsOverlap(note.files, ownsPaths));
}

const SHOWN_NOTES = 5;
const NOTE_LINE_LIMIT = 200;

/** The part of the answer to a start that names earlier notes; null when there are none. */
export function describeNotesOnFiles(notes: readonly RunNote[]): string | null {
  if (notes.length === 0) return null;
  const lines = notes.slice(0, SHOWN_NOTES).map((note) => {
    const line = "- " + note.runId + ": " + note.text.replace(/\s+/g, " ");
    return line.length <= NOTE_LINE_LIMIT ? line : line.slice(0, NOTE_LINE_LIMIT - 1) + "…";
  });
  const more = notes.length - lines.length;
  return ["Earlier reviews noted on these files:", ...lines, ...(more > 0 ? ["And " + String(more) + " more."] : [])].join("\n");
}
