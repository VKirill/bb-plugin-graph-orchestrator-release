import { useCallback } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { PmGetProjectPassportOutput } from "@/src/contracts/pm-schemas";
import type { rpcContract } from "@/src/contracts/rpc";
import { isShelfOfProjects } from "../models/project-folder";
import { keyOfTarget, placeOfTarget, type ScreenTarget } from "./composer-target";
import { PROJECT_AUDIT_PROMPT, PROJECT_CONNECT_PROMPT } from "../models/ready-requests";
import { type TargetData, useTargetData } from "./target-data";

/**
 * "checking" and "unknown" are not "not-connected": only a passport that was read says whether a project is connected.
 * "several-projects" is a folder above them: there is nothing to connect, only a section to choose.
 */
export type Connection = "no-project" | "checking" | "unknown" | "several-projects" | "not-connected" | "connected";

export const CONNECTION_WORDS: Record<Connection, string> = {
  "no-project": "Нет проекта",
  checking: "Проверяем…",
  unknown: "Не удалось проверить",
  "several-projects": "Выберите раздел",
  "not-connected": "Не подключён",
  connected: "Подключён",
};

/** The button that sets a project up or looks at its setup again, and what it writes into the chat. The same on every screen. */
export function setupOf(connection: Connection): { label: string; prompt: string } {
  return connection === "connected"
    ? { label: "Проверить настройку", prompt: PROJECT_AUDIT_PROMPT } : { label: "Подключить проект", prompt: PROJECT_CONNECT_PROMPT };
}

export interface ProjectPassport extends TargetData<PmGetProjectPassportOutput> {
  connection: Connection;
  /** Why the project could not be read, or "". */
  problem: string;
}

/** The reason comes from the hub in English and names folders and machines, so it follows the Russian sentence. */
export function unreadProject(problem: string | undefined): string {
  return problem === undefined ? "" : "Папку проекта не удалось прочитать, поэтому о нём ничего не известно. Подробности: " + problem;
}

function connectionOf(target: ScreenTarget | null, reading: TargetData<PmGetProjectPassportOutput>): Connection {
  if (target === null) return "no-project";
  if (reading.data !== null && isShelfOfProjects(reading.data.projectsInside)) return "several-projects";
  if (reading.data !== null) return reading.data.connected && reading.data.onboarded !== false ? "connected" : "not-connected";
  return reading.error !== "" && !reading.loading ? "unknown" : "checking";
}

export function useProjectPassport(target: ScreenTarget | null): ProjectPassport {
  const rpc = useRpc<typeof rpcContract>();
  const reading = useTargetData(
    keyOfTarget(target),
    () => rpc.call("pmGetProjectPassport", placeOfTarget(target!)),
    "Не удалось загрузить паспорт проекта",
  );
  const { refresh } = reading;
  useRealtime("graph-orchestrator", useCallback((payload: unknown) => {
    const kind = (payload as { kind?: unknown } | null)?.kind;
    if (kind === "project-onboarded" || kind === "wiki-synced" || kind === "setup-step-changed" || kind === "project-card-changed") void refresh();
  }, [refresh]));
  return { ...reading, connection: connectionOf(target, reading), problem: unreadProject(reading.data?.problem) };
}
