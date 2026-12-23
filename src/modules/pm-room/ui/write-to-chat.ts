import { useEffect, useSyncExternalStore } from "react";
import type { BbNavigate, PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { type ActionResult, describeFailure } from "./target-data";

/** The field needs a moment to take over the new text before it can be sent. */
const FIELD_TAKES_TEXT_MS = 80;

const unsent = new Map<string, string>();
const listeners = new Set<() => void>();

function noteUnsent(composerKey: string, reason: string | null): void {
  if (reason === null) unsent.delete(composerKey);
  else unsent.set(composerKey, reason);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * Why the last request was not sent. It is shown beside the field, because the window it came from is closed by then.
 * Once the field is empty the text was sent or given up.
 */
export function useUnsentReason(composer: Pick<PluginComposerApi, "key" | "isEmpty">): string {
  const reason = useSyncExternalStore(subscribe, () => unsent.get(composer.key) ?? "");
  return composer.isEmpty ? "" : reason;
}

/**
 * Writes a request into the message field and sends it when asked to and when the field was empty. The result is known
 * only once BB has taken the message or refused it.
 */
export async function writeToChat(
  composer: PluginComposerApi,
  text: string,
  options: { send: boolean; onWritten?: () => void },
): Promise<ActionResult> {
  noteUnsent(composer.key, null);
  const wasEmpty = composer.isEmpty;
  try {
    if (wasEmpty) composer.replace({ text, mentions: [] });
    else composer.insert(text, { at: "end", block: true });
    options.onWritten?.();
    composer.focus();
  } catch (error) {
    return { ok: false, error: describeFailure(error, "Не удалось вставить текст в поле ввода") };
  }
  if (!options.send) return { ok: true, notice: "Текст вставлен в поле ввода." };
  if (!wasEmpty) {
    return { ok: true, notice: "В поле ввода уже был ваш текст. Запрос добавлен ниже, проверьте и отправьте сами." };
  }
  await new Promise((resolve) => setTimeout(resolve, FIELD_TAKES_TEXT_MS));
  try {
    await composer.submit();
    return { ok: true, notice: "Запрос отправлен в чат." };
  } catch (error) {
    const reason = describeFailure(error, "Запрос не отправлен, он остался в поле ввода");
    noteUnsent(composer.key, reason);
    return { ok: false, error: reason };
  }
}

/** The page of a new chat is there within a moment. A text nobody took by then must not turn up in a later chat. */
const NEW_CHAT_OPENS_MS = 15_000;
let onItsWay: { projectId: string; text: string; until: number } | null = null;

/** Every ready text given out since the page was loaded. Only these may be replaced: one more word in it is the owner's. */
const handedOut = new Set<string>();

/** Opens a new chat of a project with a ready text. BB writes it into an empty field only; `useReadyText` sees to the rest. */
export function openChatWith(
  navigate: Pick<BbNavigate, "toCompose">, place: { projectId: string; workspaceRoot: string | null; hostId: string | null }, prompt: string,
): void {
  const { projectId, workspaceRoot, hostId } = place;
  // A project of BB may hold several repositories, so the text names the one it was asked about.
  const text = workspaceRoot === null ? prompt : prompt + "\n\nПапка проекта: " + workspaceRoot;
  handedOut.add(text);
  onItsWay = { projectId, text, until: Date.now() + NEW_CHAT_OPENS_MS };
  navigate.toCompose({ projectId, ...(hostId === null ? {} : { hostId }), initialPrompt: text, focusPrompt: true });
}

/** For the control inside the message field: a draft of the owner stays, and the ready text goes below it. */
export function useReadyText(composer: PluginComposerApi): void {
  const { scope, selection, isEmpty, text } = composer;
  const projectId = scope.kind === "new-thread" ? selection?.projectId ?? scope.projectId : null;
  useEffect(() => {
    if (onItsWay === null || projectId !== onItsWay.projectId || isEmpty) return;
    const { text: ready, until } = onItsWay;
    onItsWay = null;
    if (Date.now() > until || text.trim() === ready) return;
    if (handedOut.has(text.trim())) composer.replace({ text: ready, mentions: [] });
    else composer.insert(ready, { at: "end", block: true });
  }, [composer, isEmpty, projectId, text]);
}
