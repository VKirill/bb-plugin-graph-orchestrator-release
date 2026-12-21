// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, mountPluginContentScripts } from "@get-bb/plugin-sdk/testing/app";
import pluginApp from "@/app";
import { mountStageMessageFormatter } from "@/src/modules/pm-room/ui";

const hidden = "data-go-stage-raw-hidden";
const card = ".go-stage-fmt-card";
const payload = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
const prompt = [
  "<role_boundary>", "You are one isolated wave_exec stage in the pipeline.", "</role_boundary>",
  "<handoff_context>", "Pipeline title: Demo", "Run ID: run-123", "Route: feature",
  "Active workType: frontend-design", "Recommended skills for this workType: ui-review",
  "Shared workspace root: /workspace", "Goal:", "Добавить карточку " + payload,
  "Requirements:", "Keep text", "Assigned wave task: T2", "</handoff_context>",
  "<stage_mission>", "Проверить", "</stage_mission>",
].join("\n");
const footer = "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Проверено\nHANDOFF_BLOCKERS: []";

function element(tag: string, text?: string) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}

// BB renders user line breaks as BRs, and assistant soft breaks as newlines.
function message(...paragraphs: string[]) {
  const row = element("div");
  row.dataset.timelineRowId = "thread:message";
  const column = element("div");
  column.dataset.messageColumn = "";
  const preview = element("div");
  preview.dataset.markdownPreview = "";
  preview.append(...paragraphs.map(text => element("p", text)));
  column.append(preview);
  row.append(column);
  document.body.append(row);
  return preview;
}

let mounted: Awaited<ReturnType<typeof mountPluginContentScripts>> | undefined;
async function mount() {
  const app = await loadPluginApp(pluginApp);
  mounted = await mountPluginContentScripts(app, { pluginId: "graph-orchestrator" });
  expect(mounted.inspection.mountedIds).toContain("stage-message-format");
  return mounted;
}

afterEach(async () => {
  await mounted?.lifecycle.dispose();
  mounted = undefined;
  document.body.replaceChildren();
});

describe("stage-message-format content script", () => {
  it("renders native disclosures from BB markdown, keeping the React subtree intact", async () => {
    const preview = message();
    const paragraph = element("p");
    prompt.split("\n").forEach((line, i) => {
      if (i) paragraph.append(element("br"));
      paragraph.append(line);
    });
    preview.append(paragraph);
    const original = document.body.outerHTML;
    const script = await mount();
    const formatted = preview.nextElementSibling!;
    expect(preview.getAttribute(hidden)).toBe("1");
    expect(formatted.matches(card + ".go-stage-fmt-card--prompt")).toBe(true);
    expect(Array.from(formatted.querySelectorAll(".go-stage-fmt-badge"), b => b.textContent))
      .toEqual(["wave_exec", "Функция", "frontend-design", "run-123"]);
    expect(formatted.querySelector(":scope > .go-stage-fmt-goal")?.textContent).toContain("Добавить карточку " + payload);
    expect(Array.from(formatted.querySelectorAll("details > summary"), s => s.textContent))
      .toEqual(["Границы роли", "Контекст и требования", "Инструкция этапа", "Исходный промпт"]);
    expect(formatted.querySelector("details[open], script, img, [onerror]")).toBeNull();
    expect(formatted.querySelector("details:last-child pre")?.textContent).toBe(prompt);
    const context = formatted.querySelectorAll("details")[1].textContent;
    for (const value of ["Demo", "ui-review", "/workspace", "Keep text", "Assigned wave task: T2"]) {
      expect(context).toContain(value);
    }
    await script.lifecycle.dispose();
    expect(script.inspection.signal.aborted).toBe(true);
    expect(document.body.outerHTML).toBe(original);
    expect(preview.firstChild).toBe(paragraph);
  });

  it("keeps BB's expansion control usable and picks up the full prompt after expansion", async () => {
    const preview = message(prompt.split("Requirements:")[0]);
    const clipped = element("div");
    clipped.dataset.imageGalleryClipped = "true";
    const more = element("button", "Show more");
    preview.after(clipped, more);
    clipped.append(preview);
    await mount();
    expect(clipped.nextElementSibling?.matches(card)).toBe(true);
    expect(document.querySelector(".go-stage-fmt-goal")?.textContent).toContain("Добавить карточку");
    expect(more.closest("[" + hidden + "]")).toBeNull();
    delete clipped.dataset.imageGalleryClipped;
    preview.firstChild!.textContent = prompt;
    await vi.waitFor(() => expect(document.querySelector(card)?.textContent).toContain("Проверить"));
    expect(document.querySelectorAll(card)).toHaveLength(1);
  });

  it("keeps body links and actions, hides only the trailing paragraphs and lists wave tasks safely", async () => {
    const preview = message("", "HANDOFF_LANE: yellow\nHANDOFF_STATUS: blocked", "HANDOFF_SUMMARY: " + payload,
      'HANDOFF_BLOCKERS: ["Нужен доступ"]', "HANDOFF_WAVE_TASKS: " + JSON.stringify([
        { waveIndex: 2, title: payload, ownsPaths: ["src/app.ts", "app.css"] },
      ]));
    const body = preview.firstElementChild!;
    const link = element("a", "Отчёт");
    body.append(link);
    const action = element("button", "Copy");
    preview.after(action);
    const original = document.body.outerHTML;
    const script = await mount();
    const verdict = document.querySelector(".go-stage-fmt-card--verdict")!;
    expect(link.closest("[" + hidden + "]")).toBeNull();
    expect(body.firstChild).toBe(link);
    expect(preview.querySelectorAll("p[" + hidden + "]")).toHaveLength(4);
    expect(action.hasAttribute(hidden)).toBe(false);
    expect(verdict.querySelector('[data-tone="blocked"]')?.textContent).toBe("Заблокировано · BLOCKED");
    expect(verdict.querySelector('[data-tone="yellow"]')?.textContent).toBe("Жёлтый · нужно решение");
    expect(verdict.querySelector(".go-stage-fmt-summary")?.textContent).toBe(payload);
    expect(verdict.querySelector(".go-stage-fmt-blockers li")?.textContent).toBe("Нужен доступ");
    expect(verdict.querySelector("details:not([open]) > summary")?.textContent).toBe("Задачи волн (1)");
    const task = verdict.querySelector(".go-stage-fmt-tasks li")?.textContent;
    for (const value of ["Волна 2", payload, "src/app.ts", "app.css"]) expect(task).toContain(value);
    expect(verdict.querySelector("img, script, [onerror]")).toBeNull();
    await script.lifecycle.dispose();
    expect(document.body.outerHTML).toBe(original);
  });

  it("updates streaming and recycled rows, including identical React paragraph replacements", async () => {
    await mount();
    const preview = message("Готово", "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Проверено\nHANDOFF_BLOCKERS: [");
    const paragraph = preview.lastElementChild!;
    await vi.waitFor(() => expect(document.querySelector(card)).toBeTruthy());
    expect(document.querySelector(card)?.textContent).not.toContain("Блокеров нет");
    paragraph.firstChild!.nodeValue = footer;
    await vi.waitFor(() => expect(document.querySelector(card)?.textContent).toContain("Блокеров нет"));
    expect(document.querySelector('[data-tone="pass"]')?.textContent).toBe("Готово · PASS");
    const next = element("p", footer);
    paragraph.replaceWith(next);
    await vi.waitFor(() => expect(next.getAttribute(hidden)).toBe("1"));
    expect(paragraph.hasAttribute(hidden)).toBe(false);
    expect(document.querySelectorAll(card)).toHaveLength(1);
    next.textContent = "Обычное сообщение";
    await vi.waitFor(() => expect(document.querySelector(card)).toBeNull());
    expect(next.hasAttribute(hidden)).toBe(false);
  });

  it("keeps an open disclosure across observer ticks and restores detached messages on abort", async () => {
    const preview = message(prompt);
    const script = await mount();
    const details = document.querySelector("details")!;
    details.open = true;
    preview.firstChild!.textContent = prompt;
    const second = message("HANDOFF_STATUS: fail\nHANDOFF_LANE: red\nHANDOFF_SUMMARY: Ошибка\nHANDOFF_BLOCKERS: []");
    await vi.waitFor(() => expect(document.querySelectorAll(card)).toHaveLength(2));
    expect(document.querySelector("details")).toBe(details);
    expect(details.open).toBe(true);
    expect(document.querySelector('[data-tone="fail"]')?.textContent).toBe("Ошибка · FAIL");
    expect(document.querySelector('[data-tone="red"]')?.textContent).toBe("Красный");
    second.closest("[data-timeline-row-id]")!.remove();
    await script.lifecycle.dispose();
    expect(second.firstElementChild!.hasAttribute(hidden)).toBe(false);
    expect(document.querySelector(card)).toBeNull();
    expect(preview.hasAttribute(hidden)).toBe(false);
  });

  it("does not swallow a subsequent ordinary paragraph as malformed blockers", async () => {
    const preview = message("До", footer, "После");
    const original = preview.outerHTML;
    await mount();
    expect(preview.outerHTML).toBe(original);
    expect(document.querySelector(card)).toBeNull();
  });

  it("keeps prose streamed after HANDOFF_BLOCKERS: [] in the same paragraph visible", async () => {
    const preview = message(footer + "\nПродолжение текста после вердикта");
    const original = document.body.outerHTML;
    await mount();
    expect(document.body.outerHTML).toBe(original);
    expect(document.querySelector(card)).toBeNull();

    // Streaming transition: once prose arrives after a completed [], restore the raw paragraph.
    const streamed = message(footer);
    await vi.waitFor(() => expect(document.querySelector(card)).toBeTruthy());
    streamed.firstChild!.textContent = footer + "\nДополнительное пояснение";
    await vi.waitFor(() => expect(document.querySelector(card)).toBeNull());
    expect(streamed.firstElementChild!.hasAttribute(hidden)).toBe(false);
    expect(streamed.textContent).toContain("Дополнительное пояснение");
  });

  it("renders a verdict card when ordinary body text and footer are separated by one newline", async () => {
    const soft = message("Обычный ответ " + payload + "\n" + footer);
    const withInline = message();
    const mixedP = element("p");
    const link = element("a", "отчёт");
    link.setAttribute("href", "https://example.com");
    mixedP.append("См. ", link, " и ", element("code", "app.ts"), ".", element("br"),
      "HANDOFF_STATUS: pass", element("br"), "HANDOFF_SUMMARY: " + payload, element("br"), "HANDOFF_BLOCKERS: []");
    withInline.append(mixedP);
    const original = document.body.outerHTML;
    const script = await mount();

    expect(document.querySelectorAll(".go-stage-fmt-card--verdict")).toHaveLength(2);
    expect(soft.firstElementChild!.getAttribute(hidden)).toBe("1");
    expect(soft.nextElementSibling?.className).toBe("go-stage-fmt-body");
    expect(soft.nextElementSibling?.textContent).toBe("Обычный ответ " + payload);
    expect(soft.nextElementSibling?.nextElementSibling?.matches(".go-stage-fmt-card--verdict")).toBe(true);

    expect(mixedP.getAttribute(hidden)).toBe("1");
    expect(withInline.nextElementSibling?.className).toBe("go-stage-fmt-body");
    expect(withInline.nextElementSibling?.querySelector("a")?.getAttribute("href")).toBe("https://example.com");
    expect(withInline.nextElementSibling?.querySelector("code")?.textContent).toBe("app.ts");
    expect(withInline.nextElementSibling?.textContent).toBe("См. отчёт и app.ts.");
    expect(document.querySelector("img, script, [onerror]")).toBeNull();

    await script.lifecycle.dispose();
    expect(document.body.outerHTML).toBe(original);
    expect(mixedP.contains(link)).toBe(true);
  });

  it("renders a verdict card when fenced HANDOFF_WAVE_TASKS is a trailing pre element", async () => {
    const tasksJson = JSON.stringify([
      { waveIndex: 1, title: "Оформить карточки", ownsPaths: ["src/modules/pm-room/ui/stage-message-formatter.ts", "app.css"] },
    ], null, 2);
    const preview = message("Отчёт готов.\nHANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Задачи собраны\nHANDOFF_BLOCKERS: []\nHANDOFF_WAVE_TASKS:");
    const pre = element("pre");
    pre.append(element("code", tasksJson));
    preview.append(pre);

    const wrappedPreview = message("HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Обёртка\nHANDOFF_BLOCKERS: []\nHANDOFF_WAVE_TASKS:");
    const codeWrap = element("div");
    const pre2 = element("pre");
    pre2.append(element("code", tasksJson));
    codeWrap.append(element("span", "json"), pre2);
    wrappedPreview.append(codeWrap);

    const original = document.body.outerHTML;
    const script = await mount();

    const cards = document.querySelectorAll(".go-stage-fmt-card--verdict");
    expect(cards).toHaveLength(2);
    expect(preview.firstElementChild!.getAttribute(hidden)).toBe("1");
    expect(pre.getAttribute(hidden)).toBe("1");
    expect(preview.nextElementSibling?.className).toBe("go-stage-fmt-body");
    expect(preview.nextElementSibling?.textContent).toBe("Отчёт готов.");
    expect(cards[0].querySelector("details:not([open]) > summary")?.textContent).toBe("Задачи волн (1)");
    expect(cards[0].querySelector(".go-stage-fmt-tasks li")?.textContent).toContain("Оформить карточки");
    expect(cards[0].querySelector(".go-stage-fmt-tasks li")?.textContent).toContain("stage-message-formatter.ts");

    expect(codeWrap.getAttribute(hidden)).toBe("1");
    expect(cards[1].querySelector("details:not([open]) > summary")?.textContent).toBe("Задачи волн (1)");

    await script.lifecycle.dispose();
    expect(document.body.outerHTML).toBe(original);
  });

  it("preserves image-only bodies before a verdict and delegates clicks / updates href on mixed links", async () => {
    const imgPreview = message();
    const imgP = element("p");
    const img = document.createElement("img");
    img.src = "https://example.test/shot.png";
    img.alt = "Снимок";
    imgP.append(img, document.createElement("br"), document.createTextNode(footer));
    imgPreview.append(imgP);

    const linkPreview = message();
    const linkP = element("p");
    const link = document.createElement("a");
    link.href = "https://example.test/old";
    link.textContent = "Открыть файл";
    let clicks = 0;
    link.addEventListener("click", event => {
      event.preventDefault();
      clicks += 1;
    });
    linkP.append(document.createTextNode("См. "), link, document.createElement("br"), document.createTextNode(footer));
    linkPreview.append(linkP);

    const script = await mount();

    const imgBody = imgPreview.nextElementSibling;
    expect(imgBody?.className).toBe("go-stage-fmt-body");
    expect(imgBody?.querySelector("img")?.getAttribute("src")).toBe("https://example.test/shot.png");
    expect(imgBody?.nextElementSibling?.classList.contains("go-stage-fmt-card--verdict")).toBe(true);

    const linkBody = linkPreview.nextElementSibling;
    expect(linkBody?.className).toBe("go-stage-fmt-body");
    const clonedLink = linkBody?.querySelector("a");
    expect(clonedLink?.getAttribute("href")).toBe("https://example.test/old");
    clonedLink?.click();
    expect(clicks).toBe(1);

    link.href = "https://example.test/new";
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(linkPreview.nextElementSibling?.querySelector("a")?.getAttribute("href")).toBe("https://example.test/new");

    await script.lifecycle.dispose();
  });

  it("handles standalone abort and dispose before pending scans run", async () => {
    const preview = message(footer);
    const original = document.body.outerHTML;
    for (const abort of [true, false]) {
      const controller = new AbortController();
      const dispose = mountStageMessageFormatter({
        signal: controller.signal, generation: 1, pluginId: "graph-orchestrator",
      });
      expect(document.querySelector(card)).toBeTruthy();
      preview.firstChild!.textContent = footer;
      await Promise.resolve();
      if (abort) controller.abort();
      else dispose?.();
      expect(document.body.outerHTML).toBe(original);
      dispose?.();
    }
  });

  it("leaves ordinary messages, quoted examples and non-timeline previews alone", async () => {
    message("HANDOFF_STATUS: awaiting", "Текст <role_boundary>пример</role_boundary>");
    message().append(element("pre", footer), element("blockquote", prompt));
    message(prompt).closest("[data-timeline-row-id]")!.removeAttribute("data-timeline-row-id");
    message(footer).parentElement!.removeAttribute("data-message-column");
    const original = document.body.outerHTML;
    await mount();
    expect(document.body.outerHTML).toBe(original);
  });
});
