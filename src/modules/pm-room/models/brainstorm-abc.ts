import type { RouteKind } from "@/src/contracts/common-schemas";
import type {
  AbcOption,
  AbcOptionId,
  AppetitePreset,
  AppetiteSpec,
  ScreenSketchSection,
} from "@/src/contracts/pm-schemas";

export const APPETITE_PRESET_DEFAULTS: Record<AppetitePreset, AppetiteSpec> = {
  small: { preset: "small", maxMinutes: 15, maxWaves: 1, tokenBudget: 60_000 },
  medium: { preset: "medium", maxMinutes: 60, maxWaves: 3, tokenBudget: 240_000 },
  large: { preset: "large", maxMinutes: 180, maxWaves: 6, tokenBudget: 750_000 },
};

const VALID_OPTION_IDS = new Set<string>(["A", "B", "C"]);

function optionFitsAppetite(option: AbcOption, appetite: AppetiteSpec): boolean {
  return option.estimatedMinutes <= appetite.maxMinutes && option.estimatedWaves <= appetite.maxWaves;
}

export function validateAbcBrainstorm(params: {
  routeKind: RouteKind;
  appetite: AppetiteSpec;
  noGos: readonly string[];
  options: readonly AbcOption[];
}): { valid: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const addReason = (reason: string): void => {
    if (!reasons.includes(reason)) {
      reasons.push(reason);
    }
  };

  if (params.noGos.filter(item => item.trim().length > 0).length < 1) {
    addReason("missing_no_gos");
  }

  const seenOptionIds = new Set<string>();
  let hasOptionIdProblem = false;
  for (const option of params.options) {
    if (!VALID_OPTION_IDS.has(option.id) || seenOptionIds.has(option.id)) {
      hasOptionIdProblem = true;
    }
    seenOptionIds.add(option.id);
  }
  if (hasOptionIdProblem) {
    addReason("duplicate_option_ids");
  }

  if (params.routeKind === "feature") {
    if (params.options.length < 2 || params.options.length > 3) {
      addReason("invalid_option_count");
    }
    if (params.options.filter(option => option.recommended === true).length !== 1) {
      addReason("invalid_recommended_count");
    }
    if (!params.options.some(option => optionFitsAppetite(option, params.appetite))) {
      addReason("all_options_exceed_appetite");
    }
  } else if (params.options.length > 0) {
    if (params.options.length > 3) {
      addReason("invalid_option_count");
    }
    if (
      params.options.length >= 2 &&
      !params.options.some(option => optionFitsAppetite(option, params.appetite))
    ) {
      addReason("all_options_exceed_appetite");
    }
  }

  return { valid: reasons.length === 0, reasons };
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderList(items: readonly string[], emptyLabel: string): string {
  if (items.length === 0) {
    return '<p class="go-empty">' + escapeHtml(emptyLabel) + "</p>";
  }
  return "<ul>" + items.map(item => "<li>" + escapeHtml(item) + "</li>").join("") + "</ul>";
}

export function renderHtmlScreenSketch(input: {
  briefId: string;
  title: string;
  selectedOptionId: AbcOptionId | null;
  routeKind: RouteKind;
  screens: readonly ScreenSketchSection[];
  noGos: readonly string[];
}): string {
  const storagePrefix = "go-sketch:" + input.briefId;
  const tabs = input.screens
    .map((screen, index) => {
      const activeClass = index === 0 ? " is-active" : "";
      const selected = index === 0 ? "true" : "false";
      const tabIndex = index === 0 ? "0" : "-1";
      return (
        '<button type="button" role="tab" id="go-tab-' + String(index) + '" class="go-screen-tab' + activeClass +
        '" data-screen-target="' + escapeHtml(screen.id) + '" aria-selected="' + selected +
        '" tabindex="' + tabIndex + '">' +
        escapeHtml(screen.heading) +
        "</button>"
      );
    })
    .join("\n");
  const panels = input.screens
    .map((screen, index) => {
      const activeClass = index === 0 ? " is-active" : "";
      return (
        '<section role="tabpanel" aria-labelledby="go-tab-' + String(index) + '" class="go-screen-panel' +
        activeClass + '" data-screen-panel="' + escapeHtml(screen.id) + '"' +
        (index === 0 ? "" : " hidden") + ">\n" +
        "  <h2>" + escapeHtml(screen.heading) + "</h2>\n" +
        '  <p class="go-purpose">' + escapeHtml(screen.purpose) + "</p>\n" +
        '  <div class="go-screen-grid">\n' +
        "    <div>\n" +
        "      <h3>Components</h3>\n" +
        renderList(screen.components, "No components listed.") + "\n" +
        "    </div>\n" +
        "    <div>\n" +
        "      <h3>States</h3>\n" +
        renderList(screen.states, "No states listed.") + "\n" +
        "    </div>\n" +
        "  </div>\n" +
        '  <label class="go-note-label" for="go-note-' + String(index) + '">Owner note for this block</label>\n' +
        '  <textarea id="go-note-' + String(index) + '" data-note-block data-screen-id="' +
        escapeHtml(screen.id) + '" rows="4" placeholder="Write a note; it stays in this browser."></textarea>\n' +
        '  <p class="go-note-status" data-note-status aria-live="polite"></p>\n' +
        "</section>"
      );
    })
    .join("\n");
  const screensMarkup = input.screens.length === 0
    ? '<p class="go-empty">No screen sections were provided for this sketch.</p>'
    : '<div class="go-screen-tabs" role="tablist" aria-label="Screen sections">' + tabs + "</div>\n" + panels;
  const selectedOption = input.selectedOptionId === null ? "Not selected" : input.selectedOptionId;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(input.title)} — Screen sketch</title>
<style>
:root {
  color-scheme: light dark;
  --pk-bg: #f6f1e8;
  --pk-panel: #fffaf1;
  --pk-accent: #b94424;
  --pk-text: #2d2924;
  --pk-border: #d8ccbb;
}
@media (prefers-color-scheme: dark) {
  :root {
    --pk-bg: #171512;
    --pk-panel: #24211d;
    --pk-accent: #f0835f;
    --pk-text: #f3ede3;
    --pk-border: #51483e;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 32px;
  background: var(--pk-bg);
  color: var(--pk-text);
  font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  line-height: 1.5;
}
main { max-width: 1060px; margin: 0 auto; }
.go-panel {
  border: 1px solid var(--pk-border);
  border-radius: 18px;
  background: var(--pk-panel);
  padding: 24px;
  box-shadow: 0 16px 42px rgba(0, 0, 0, 0.08);
}
.go-kicker {
  color: var(--pk-accent);
  font-size: 0.78rem;
  font-weight: 700;
  letter-spacing: 0.11em;
  text-transform: uppercase;
}
h1 { margin: 6px 0 8px; font-size: clamp(1.8rem, 4vw, 3rem); line-height: 1.08; }
h2 { margin: 0; font-size: 1.35rem; }
h3 { margin: 0 0 8px; font-size: 0.96rem; }
.go-meta { display: flex; flex-wrap: wrap; gap: 8px; margin: 16px 0 24px; padding: 0; list-style: none; }
.go-meta li {
  border: 1px solid var(--pk-border);
  border-radius: 999px;
  padding: 4px 10px;
  font-size: 0.84rem;
}
.go-screen-tabs {
  display: flex;
  gap: 8px;
  margin: 22px 0 14px;
  overflow-x: auto;
  scroll-padding-inline: 8px;
}
.go-screen-tab {
  position: relative;
  flex: none;
  min-height: 48px;
  border: 1px solid var(--pk-border);
  border-radius: 999px;
  background: transparent;
  color: var(--pk-text);
  cursor: pointer;
  padding: 8px 14px;
  font: inherit;
}
.go-screen-tab[aria-selected="true"] {
  border-color: var(--pk-accent);
  color: var(--pk-accent);
}
.go-screen-tab[aria-selected="true"]::after {
  content: "";
  position: absolute;
  inset: auto 14px 4px;
  border-block-end: 3px solid var(--pk-accent);
  border-radius: 999px;
}
.go-screen-panel {
  border: 1px solid var(--pk-border);
  border-radius: 14px;
  padding: 18px;
}
.go-screen-panel[hidden] { display: none; }
.go-purpose { margin: 8px 0 18px; opacity: 0.82; }
.go-screen-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 18px; }
ul { margin: 0; padding-left: 20px; }
li { margin: 5px 0; }
textarea {
  width: 100%;
  margin-top: 6px;
  border: 1px solid var(--pk-border);
  border-radius: 10px;
  background: var(--pk-bg);
  color: var(--pk-text);
  font: inherit;
  padding: 10px;
  resize: vertical;
}
textarea:focus { outline: 2px solid var(--pk-accent); outline-offset: 2px; }
.go-note-label { display: block; margin-top: 16px; font-weight: 700; }
.go-note-status { min-height: 1.2em; margin: 5px 0 0; color: var(--pk-accent); font-size: 0.82rem; }
.go-section { margin-top: 24px; }
.go-empty { opacity: 0.72; }
.go-footer { margin-top: 22px; font-size: 0.78rem; opacity: 0.68; }
code { overflow-wrap: anywhere; }
</style>
</head>
<body data-storage-prefix="${escapeHtml(storagePrefix)}">
<main>
  <div class="go-panel">
    <div class="go-kicker">Graph Orchestrator discovery sketch</div>
    <h1>${escapeHtml(input.title)}</h1>
    <ul class="go-meta">
      <li>Brief <code>${escapeHtml(input.briefId)}</code></li>
      <li>Route <code>${escapeHtml(input.routeKind)}</code></li>
      <li>Selected option <code>${escapeHtml(selectedOption)}</code></li>
    </ul>
    ${screensMarkup}
    <section class="go-section" aria-labelledby="no-gos-heading">
      <h2 id="no-gos-heading">No-Gos</h2>
      ${renderList(input.noGos, "No No-Gos listed.")}
    </section>
    <p class="go-footer">Self-contained sketch. Owner notes are stored only in this browser's local storage.</p>
  </div>
</main>
<script>
(function () {
  "use strict";
  var storagePrefix = document.body.getAttribute("data-storage-prefix") || "go-sketch:unknown";
  function readNote(key) {
    try {
      return window.localStorage.getItem(key) || "";
    } catch (error) {
      return "";
    }
  }
  function writeNote(key, value) {
    try {
      window.localStorage.setItem(key, value);
      return true;
    } catch (error) {
      return false;
    }
  }
  function activateScreen(screenId) {
    var tabs = document.querySelectorAll("[data-screen-target]");
    var panels = document.querySelectorAll("[data-screen-panel]");
    Array.prototype.forEach.call(tabs, function (tab) {
      var active = tab.getAttribute("data-screen-target") === screenId;
      tab.classList.toggle("is-active", active);
      tab.setAttribute("aria-selected", active ? "true" : "false");
      tab.setAttribute("tabindex", active ? "0" : "-1");
      if (active && typeof tab.scrollIntoView === "function") {
        try {
          tab.scrollIntoView({ block: "nearest", inline: "nearest" });
        } catch (error) {
        }
      }
    });
    Array.prototype.forEach.call(panels, function (panel) {
      var active = panel.getAttribute("data-screen-panel") === screenId;
      panel.classList.toggle("is-active", active);
      if (active) {
        panel.removeAttribute("hidden");
      } else {
        panel.setAttribute("hidden", "");
      }
    });
  }
  var screenTabs = Array.prototype.slice.call(document.querySelectorAll("[data-screen-target]"));
  screenTabs.forEach(function (tab, index) {
    tab.addEventListener("click", function () {
      activateScreen(tab.getAttribute("data-screen-target") || "");
    });
    tab.addEventListener("keydown", function (event) {
      var nextIndex = null;
      if (event.key === "ArrowRight") {
        nextIndex = (index + 1) % screenTabs.length;
      } else if (event.key === "ArrowLeft") {
        nextIndex = (index - 1 + screenTabs.length) % screenTabs.length;
      } else if (event.key === "Home") {
        nextIndex = 0;
      } else if (event.key === "End") {
        nextIndex = screenTabs.length - 1;
      }
      if (nextIndex !== null) {
        event.preventDefault();
        var nextTab = screenTabs[nextIndex];
        activateScreen(nextTab.getAttribute("data-screen-target") || "");
        nextTab.focus();
      }
    });
  });
  Array.prototype.forEach.call(document.querySelectorAll("[data-note-block]"), function (textarea) {
    var screenId = textarea.getAttribute("data-screen-id") || "block";
    var key = storagePrefix + ":" + screenId;
    var status = textarea.parentElement ? textarea.parentElement.querySelector("[data-note-status]") : null;
    textarea.value = readNote(key);
    textarea.addEventListener("input", function () {
      var saved = writeNote(key, textarea.value);
      if (status) {
        status.textContent = saved ? "Saved locally" : "Unable to save in this browser";
      }
    });
  });
}());
</script>
</body>
</html>`;
}
