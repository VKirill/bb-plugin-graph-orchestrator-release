import type { PluginContentScriptContext } from "@get-bb/plugin-sdk/app";
import type { StagePrompt, StageVerdict } from "@/src/modules/pm-room";
// The pm-room barrel also re-exports models that transitively use node:crypto.
import { parseStagePrompt, parseStageVerdict } from "../models/stage-message-format";

const previewSelector = "[data-timeline-row-id] [data-message-column] [data-markdown-preview]";
const hidden = "data-go-stage-raw-hidden";
const routes = { feature: "Функция", fix: "Правка", research: "Исследование", docs: "Документы" };
const statuses = { pass: "Готово · PASS", fail: "Ошибка · FAIL", blocked: "Заблокировано · BLOCKED" };
const lanes = { green: "Зелёный", yellow: "Жёлтый · нужно решение", red: "Красный" };

function element<T extends keyof HTMLElementTagNameMap>(tag: T, part?: string, text?: string) {
  const node = document.createElement(tag);
  if (part) node.className = "go-stage-fmt-" + part;
  if (text !== undefined) node.textContent = text;
  return node;
}

function badge(text: string, tone = "neutral") {
  const node = element("span", "badge", text);
  node.dataset.tone = tone;
  return node;
}

function section(label: string, content: HTMLElement) {
  const details = element("details", "section");
  details.append(element("summary", undefined, label), content);
  return details;
}

function promptCard(prompt: StagePrompt, clipped: boolean) {
  const { context, stage, roleBoundary, stageMission } = prompt;
  const card = element("section", "card");
  card.classList.add("go-stage-fmt-card--prompt");
  card.setAttribute("aria-label", "Промпт этапа");
  const header = element("div", "header");
  if (stage) header.append(badge(stage));
  if (context.route) header.append(badge(routes[context.route]));
  if (context.workType) header.append(badge(context.workType));
  if (context.runId) header.append(badge(context.runId));
  if (clipped) header.append(badge("Фрагмент"));
  if (header.childElementCount) card.append(header);

  const goal = element("div", "goal");
  goal.append(element("strong", undefined, "Задача"),
    element("div", undefined, context.goal || context.pipelineTitle || stageMission || "Цель не указана"));
  card.append(goal);
  if (roleBoundary) card.append(section("Границы роли", element("div", "summary", roleBoundary)));
  if (prompt.handoffContext) {
    const metadata = [
      context.pipelineTitle && "Процесс · " + context.pipelineTitle,
      context.workspaceRoot && "Рабочая папка · " + context.workspaceRoot,
      context.recommendedSkills.length > 0 && "Навыки · " + context.recommendedSkills.join(", "),
      context.requirements && "Требования\n" + context.requirements,
      context.remaining,
    ].filter(Boolean).join("\n\n");
    card.append(section("Контекст и требования", element("div", "summary", metadata || prompt.handoffContext)));
  }
  if (stageMission) card.append(section("Инструкция этапа", element("div", "summary", stageMission)));
  card.append(section("Исходный промпт", element("pre", "raw", prompt.raw)));
  return card;
}

function verdictCard(verdict: StageVerdict) {
  const { status, lane, summary, blockers, waveTasks, partial } = verdict;
  const card = element("div", "card");
  card.classList.add("go-stage-fmt-card--verdict");
  const header = element("div", "header");
  header.append(badge(statuses[status], status));
  if (lane) header.append(badge(lanes[lane], lane));
  card.append(header);
  if (summary) card.append(element("p", "summary", summary));
  if (blockers.length) {
    const list = element("ul", "blockers");
    list.setAttribute("aria-label", "Блокеры");
    for (const blocker of blockers) list.append(element("li", undefined, blocker));
    card.append(list);
  } else if (!partial) {
    card.append(element("p", "blockers", "Блокеров нет"));
  }
  if (waveTasks.length || (verdict.waveTasksRaw !== null && !partial)) {
    const list = element("ul", "tasks");
    for (const task of waveTasks) {
      const row = element("li", undefined, "Волна " + task.waveIndex + " · " + task.title);
      for (const path of task.ownsPaths) row.append(element("div", undefined, path));
      list.append(row);
    }
    card.append(section("Задачи волн (" + waveTasks.length + ")", list));
  }
  if (partial) card.append(section("Неполные данные", element("pre", "raw", verdict.footer)));
  return card;
}

// BB emits both BR elements and soft newlines. innerText collapses the latter
// and changes when we hide the source. Keep code examples out of marker lines.
function markdownText(node: Node): string {
  if (!(node instanceof Element)) return node.textContent ?? "";
  if (node.tagName === "BR") return "\n";
  if (node.matches("pre, blockquote")) return "\n```\n" + node.textContent + "\n```\n";
  if (node.tagName === "CODE") return "`" + node.textContent + "`";
  const text = Array.from(node.childNodes, markdownText).join("");
  return node.matches("p, li, ul, ol, div, h1, h2, h3, h4, h5, h6") ? "\n" + text + "\n" : text;
}

interface Decoration {
  anchor: Element;
  sources: Element[];
  text: string;
  signature: string;
  injected: HTMLElement[];
}

function isCodeBlock(el: Element): boolean {
  if (el.tagName === "PRE") return true;
  if (el.tagName === "DIV" && el.querySelectorAll("pre").length === 1 &&
      !el.querySelector("p, ul, ol, h1, h2, h3, h4, h5, h6, blockquote, table")) {
    return true;
  }
  return false;
}

function isFooterBlock(el: Element): boolean {
  return el.tagName === "P" || isCodeBlock(el);
}

function footerBlockText(el: Element): string {
  if (el.tagName === "DIV") {
    const pre = el.querySelector("pre");
    if (pre) return markdownText(pre).trim();
  }
  return markdownText(el).trim();
}

function hasTrailingContent(raw: string | null): boolean {
  if (!raw) return false;
  if (raw.startsWith("```") || raw.startsWith("~~~")) {
    const fence = raw.slice(0, 3);
    const firstBreak = raw.indexOf("\n");
    if (firstBreak < 0) return false;
    const rest = raw.slice(firstBreak + 1);
    const close = rest.match(new RegExp("(^|\\r?\\n)[ \\t]*" + fence + "+[ \\t]*(?=\\r?\\n|$)"));
    if (!close || close.index === undefined) return false;
    return rest.slice(close.index + close[0].length).trim().length > 0;
  }
  if (raw.startsWith("[")) {
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (inString) {
        if (escape) escape = false;
        else if (ch === "\\") escape = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "[") {
        depth++;
      } else if (ch === "]") {
        depth--;
        if (depth === 0) return raw.slice(i + 1).trim().length > 0;
      }
    }
    return false;
  }
  return /[\r\n]/.test(raw);
}

function safeCloneElement(el: Element): Element {
  const clone = el.cloneNode(true) as Element;
  clone.removeAttribute("id");
  clone.querySelectorAll("[id]").forEach(node => node.removeAttribute("id"));
  return clone;
}

const mediaSelector = "img, picture, svg, video, audio, canvas";

function hasMediaElement(node: Node): boolean {
  return node instanceof Element && (node.matches(mediaSelector) || node.querySelector(mediaSelector) !== null);
}

function hasLeadingMedia(paragraph: Element): boolean {
  for (const child of Array.from(paragraph.childNodes)) {
    if (hasMediaElement(child)) return true;
    if (markdownText(child).trim() !== "") return false;
  }
  return false;
}

function appendPrefixNodes(source: Node, target: Element, state: { cursor: number; cutAt: number }) {
  for (const child of Array.from(source.childNodes)) {
    const text = markdownText(child);
    if (state.cursor > state.cutAt || (state.cursor === state.cutAt && (text.length > 0 || !hasMediaElement(child)))) break;
    const nextCursor = state.cursor + text.length;
    if (nextCursor <= state.cutAt) {
      if (child.nodeType === Node.TEXT_NODE) {
        target.append(document.createTextNode(child.textContent ?? ""));
      } else if (child instanceof Element) {
        target.append(safeCloneElement(child));
      }
      state.cursor = nextCursor;
      continue;
    }
    const remaining = state.cutAt - state.cursor;
    if (child.nodeType === Node.TEXT_NODE) {
      const slice = (child.textContent ?? "").slice(0, remaining);
      if (slice) target.append(document.createTextNode(slice));
      state.cursor = state.cutAt;
      break;
    }
    if (child instanceof Element && !child.matches("br, pre, blockquote, code")) {
      const wrapper = child.cloneNode(false) as Element;
      wrapper.removeAttribute("id");
      if (child.matches("p, li, ul, ol, div, h1, h2, h3, h4, h5, h6")) state.cursor += 1;
      appendPrefixNodes(child, wrapper, state);
      if (wrapper.childNodes.length > 0) target.append(wrapper);
      break;
    }
    state.cursor = state.cutAt;
    break;
  }
}

function trimPrefixEdges(el: Element) {
  while (el.firstChild?.nodeType === Node.TEXT_NODE) {
    const trimmed = (el.firstChild.textContent ?? "").replace(/^[ \t\r\n]+/, "");
    if (trimmed === "") el.firstChild.remove();
    else {
      el.firstChild.textContent = trimmed;
      break;
    }
  }
  while (el.lastChild) {
    const last = el.lastChild;
    if (last instanceof Element && last.tagName === "BR") {
      last.remove();
      continue;
    }
    if (last.nodeType === Node.TEXT_NODE) {
      const trimmed = (last.textContent ?? "").replace(/[ \t\r\n]+$/, "");
      if (trimmed === "") {
        last.remove();
        continue;
      }
      last.textContent = trimmed;
    }
    break;
  }
}

function buildBodyPrefix(paragraph: Element, prefixLength: number): HTMLParagraphElement | null {
  const rawInner = Array.from(paragraph.childNodes, markdownText).join("");
  const leadingTrim = rawInner.length - rawInner.trimStart().length;
  const prefix = element("p", "body");
  appendPrefixNodes(paragraph, prefix, { cursor: 0, cutAt: leadingTrim + prefixLength });
  trimPrefixEdges(prefix);
  if ((prefix.textContent ?? "").trim() === "" && prefix.childElementCount === 0) return null;
  if (prefix.querySelector("a, button")) {
    prefix.addEventListener("click", event => {
      const clicked = event.target instanceof Element ? event.target.closest("a, button") : null;
      if (!clicked || !prefix.contains(clicked)) return;
      const clonedInteractives = Array.from(prefix.querySelectorAll("a, button"));
      const index = clonedInteractives.indexOf(clicked);
      if (index < 0) return;
      const original = paragraph.querySelectorAll("a, button")[index];
      if (original instanceof HTMLElement) {
        event.preventDefault();
        original.click();
      }
    });
  }
  return prefix;
}

function readMessage(preview: Element) {
  const content = preview.textContent ?? "";
  if (content.trimStart().startsWith("<")) {
    const wrapper = preview.parentElement;
    const clipped = wrapper?.hasAttribute("data-image-gallery-clipped") ?? false;
    const text = markdownText(preview).trim();
    let prompt = parseStagePrompt(text);
    // BB only mounts a prefix until Show more. Complete the context for
    // metadata extraction only. The raw disclosure must show the exact prefix.
    if (clipped && prompt?.roleBoundary && !prompt.handoffContext && text.includes("<handoff_context>")) {
      const prefix = parseStagePrompt(text + "\n</handoff_context>");
      if (prefix) prompt = { ...prefix, raw: text };
    }
    if (prompt) {
      const anchor = clipped && wrapper ? wrapper : preview;
      return { anchor, sources: [anchor], text, signature: text, render: () => [promptCard(prompt, clipped)] };
    }
  }

  if (!/HANDOFF_STATUS:/i.test(content)) return null;
  // Collect trailing paragraphs and fenced code blocks belonging to the verdict footer.
  const blocks: Element[] = [];
  for (let el = preview.lastElementChild; el && isFooterBlock(el); el = el.previousElementSibling) {
    blocks.push(el);
  }
  blocks.reverse();
  const lines = blocks.map(footerBlockText);
  const text = lines.join("\n");
  const verdict = parseStageVerdict(text);
  if (!verdict) return null;
  const offset = text.length - verdict.footer.length;
  let position = 0;
  let first = -1;
  let prefixLength = 0;
  for (let i = 0; i < lines.length; i++) {
    const end = position + lines[i].length;
    if (offset >= position && offset < end) {
      first = i;
      prefixLength = offset - position;
      break;
    }
    position = end + 1;
  }
  if (first < 0) return null;
  if (prefixLength > 0 && blocks[first].tagName !== "P") return null;
  // Never bury prose streamed after a completed array or in subsequent paragraphs
  // inside the collapsed partial-data disclosure.
  if (hasTrailingContent(verdict.blockersRaw) || hasTrailingContent(verdict.waveTasksRaw)) return null;
  if (verdict.partial) {
    for (let i = first + 1; i < blocks.length; i++) {
      if (/^HANDOFF_/i.test(lines[i])) continue;
      if (isCodeBlock(blocks[i]) && /(?:^|\n)HANDOFF_(?:BLOCKERS|WAVE_TASKS):\s*$/i.test(lines[i - 1])) continue;
      return null;
    }
  }
  const mixedParagraph = blocks[first].tagName === "P" && (prefixLength > 0 || hasLeadingMedia(blocks[first]))
    ? blocks[first]
    : null;
  const signature = mixedParagraph ? text + "\0" + mixedParagraph.innerHTML : text;
  return {
    anchor: preview,
    sources: blocks.slice(first),
    text,
    signature,
    render: () => {
      const card = verdictCard(verdict);
      const prefix = mixedParagraph ? buildBodyPrefix(mixedParagraph, prefixLength) : null;
      return prefix ? [prefix, card] : [card];
    },
  };
}

function isMountedAfter(anchor: Element, nodes: HTMLElement[]): boolean {
  let cursor: Element | null = anchor;
  for (const node of nodes) {
    cursor = cursor?.nextElementSibling ?? null;
    if (cursor !== node) return false;
  }
  return nodes.length > 0;
}

function restore(decoration: Decoration) {
  for (const node of decoration.injected) node.remove();
  for (const source of decoration.sources) source.removeAttribute(hidden);
}

export function mountStageMessageFormatter({ signal }: PluginContentScriptContext) {
  if (signal.aborted || typeof document === "undefined") return;
  const active = new Map<Element, Decoration>();
  const pending = new Set<Element>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const debug = document.documentElement.hasAttribute("data-go-stage-debug");

  function scan() {
    timer = undefined;
    for (const [preview, previous] of active) {
      if (!preview.isConnected || !preview.matches(previewSelector)) {
        restore(previous);
        active.delete(preview);
      } else if (!isMountedAfter(previous.anchor, previous.injected)) {
        pending.add(preview);
      }
    }
    for (const preview of pending) {
      if (!preview.isConnected || !preview.matches(previewSelector)) continue;
      const next = readMessage(preview);
      const previous = active.get(preview);
      if (previous) {
        if (next && previous.signature === next.signature && previous.anchor === next.anchor &&
            isMountedAfter(previous.anchor, previous.injected) &&
            previous.sources.length === next.sources.length &&
            previous.sources.every((source, i) => source === next.sources[i])) continue;
        restore(previous);
        active.delete(preview);
      }
      if (!next) continue;
      const { anchor, sources, text, signature } = next;
      const injected = next.render();
      anchor.after(...injected);
      for (const source of sources) source.setAttribute(hidden, "1");
      active.set(preview, { anchor, sources, text, signature, injected });
    }
    if (debug) console.debug("[stage-message-format] scan", { pending: pending.size, active: active.size });
    pending.clear();
  }

  const observer = new MutationObserver(records => {
    for (const record of records) {
      const target = record.target instanceof Element ? record.target : record.target.parentElement;
      const preview = target?.closest(previewSelector);
      if (preview) pending.add(preview);
      for (const node of Array.from(record.addedNodes)) {
        if (!(node instanceof Element) || node.matches(".go-stage-fmt-card, .go-stage-fmt-body")) continue;
        if (node.matches(previewSelector)) pending.add(node);
        node.querySelectorAll(previewSelector).forEach(item => pending.add(item));
      }
    }
    const removed = active.size > 0 && records.some(record => record.removedNodes.length > 0);
    if (timer === undefined && (pending.size > 0 || removed)) {
      timer = setTimeout(scan, 40);
    }
  });
  document.querySelectorAll(previewSelector).forEach(preview => pending.add(preview));
  scan();
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["href", "src", "title", "alt"],
  });

  function dispose() {
    signal.removeEventListener("abort", dispose);
    observer.disconnect();
    clearTimeout(timer);
    pending.clear();
    active.forEach(restore);
    active.clear();
    if (debug) console.debug("[stage-message-format] dispose");
  }
  signal.addEventListener("abort", dispose, { once: true });
  return dispose;
}
