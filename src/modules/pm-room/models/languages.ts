/** What the language settings mean, said once for the agent of the chat and once for the agents of a run. */
import type { OrchestratorSettings } from "@/src/contracts/pm-schemas";

export type LanguageSettings = Partial<Pick<OrchestratorSettings, "docsLanguage" | "chatLanguage" | "technicalTerms">>;

const DOCS_BY_THE_CHAT = {
  en: "Write ALL repository and system artifacts (AGENTS.md, .orchestrator/wiki/*.md, .orchestrator/patches/*.md, .agents/skills/*/SKILL.md, specs, ADRs, commit messages, code comments, and tool arguments like primaryGoal/noGos/initialMilestones) strictly in concise English (~2x fewer tokens than Cyrillic). Never create or change AGENTS.md without the owner's yes: show a draft or a list of corrections first.",
  ru: "Write repository and system docs (AGENTS.md, .orchestrator/wiki/*.md, specs, ADRs) in concise Russian.",
  auto: "Match repository and system docs to the repository's existing language (defaulting to concise English when unspecified to save tokens).",
} as const;

const CHAT = {
  ru: "Reply to the human operator in plain Russian (unless writing requested copy in another target language).",
  en: "Reply to the human operator in plain English.",
  auto: "Reply to the human operator in the language they use in chat.",
} as const;

/** Only the words of the talk. A name in code, a command or a file keeps its spelling whatever is chosen. */
const TERMS = {
  translate: "Say technical things in everyday words of that language, without the English term; only names, commands and paths stay as they are.",
  mixed: "Say technical things in everyday words of that language and put the usual English term in brackets the first time.",
  keep: "Keep the usual English technical terms (API, deploy, commit) as they are; the owner knows them.",
} as const;

/** Settings from before a language could be chosen lack it. */
export const languagesOf = ({ docsLanguage = "en", chatLanguage = "ru", technicalTerms = "translate" }: LanguageSettings = {}): Required<LanguageSettings> =>
  ({ docsLanguage, chatLanguage, technicalTerms });

export function languagePolicy(settings: LanguageSettings = {}): string {
  const { docsLanguage, chatLanguage, technicalTerms } = languagesOf(settings);
  return ["Language & token-efficiency policy:", DOCS_BY_THE_CHAT[docsLanguage], CHAT[chatLanguage], TERMS[technicalTerms]].join(" ");
}

/** Said when only the machine of the chat can tell whose settings hold in its folder. */
export const ASK_FOR_THE_LANGUAGE =
  "This folder may have languages of its own. Call graph_orchestrator_pm_passport before your first reply: `languages` in its answer goes before the policy above " +
  "(chatLanguage for your replies, docsLanguage for documents, auto as they are written already; technicalTerms: translate them, mixed with the English term in brackets, or keep them).";

const DOCS_IN_A_RUN = {
  en: "in English", ru: "in Russian", auto: "in the language this repository already uses for them",
} as const;

/** What a run writes beside the code. The rules of the project and the text its visitors read come first. */
export function docsLanguageOfRun(settings: LanguageSettings): string {
  return "Write documents, code comments and commit messages " + DOCS_IN_A_RUN[languagesOf(settings).docsLanguage] +
    " unless the rules of the project say otherwise. What its users see stays in the language of the product.";
}
