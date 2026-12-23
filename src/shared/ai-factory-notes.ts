/** For the machine of the project only: it needs node:fs. */
import { parse } from "yaml";
import type { AiFactoryConfig } from "@/src/contracts/ai-factory-config";
import { readContainedText } from "@/src/shared/contained-file";
import { redactForProject } from "@/src/shared/redaction";

export const AI_FACTORY_CONFIG_FILE = ".ai-factory/config.yaml";
const USUAL_PATHS: AiFactoryConfig["paths"] = {
  description: ".ai-factory/DESCRIPTION.md",
  architecture: ".ai-factory/ARCHITECTURE.md",
  roadmap: ".ai-factory/ROADMAP.md",
  rules: ".ai-factory/RULES.md",
  baseRules: ".ai-factory/rules/base.md",
};

/** One wrong value costs that value, not the file. */
function textAt(content: unknown, ...keys: readonly string[]): string | null {
  let value = content;
  for (const key of keys) value = typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function readConfig(canonicalRoot: string): AiFactoryConfig | null {
  const text = readContainedText(canonicalRoot, AI_FACTORY_CONFIG_FILE);
  if (text === null) return null;
  let problem: string | null = null;
  let content: unknown = null;
  try {
    content = parse(text);
    if (typeof content !== "object" || content === null || Array.isArray(content)) problem = AI_FACTORY_CONFIG_FILE + " holds no settings";
  } catch (error) {
    problem = AI_FACTORY_CONFIG_FILE + " is no valid YAML: " + (error instanceof Error ? error.message.split("\n")[0]! : String(error));
  }
  return {
    problem,
    chatLanguage: textAt(content, "language", "ui"),
    docsLanguage: textAt(content, "language", "artifacts"),
    baseBranch: textAt(content, "git", "base_branch"),
    paths: {
      description: textAt(content, "paths", "description") ?? USUAL_PATHS.description,
      architecture: textAt(content, "paths", "architecture") ?? USUAL_PATHS.architecture,
      roadmap: textAt(content, "paths", "roadmap") ?? USUAL_PATHS.roadmap,
      rules: textAt(content, "paths", "rules_file") ?? USUAL_PATHS.rules,
      baseRules: textAt(content, "rules", "base") ?? USUAL_PATHS.baseRules,
    },
  };
}

export interface AiFactoryNotes {
  config: AiFactoryConfig | null;
  descriptionMarkdown: string | null;
  architectureMarkdown: string | null;
  roadmapMarkdown: string | null;
  /** What the owner wrote down first, then what was found in the code. */
  rules: { file: string; markdown: string }[];
}

/** What AI Factory wrote about a project, wherever its settings put it. */
export function readAiFactoryNotes(canonicalRoot: string): AiFactoryNotes {
  const config = readConfig(canonicalRoot);
  const paths = config?.paths ?? USUAL_PATHS;
  // These texts leave for the hub and for agents. Nothing of them is ever written back.
  const read = (file: string): string | null => {
    const text = readContainedText(canonicalRoot, file);
    return text === null ? null : redactForProject(text);
  };
  return {
    config,
    descriptionMarkdown: read(paths.description),
    architectureMarkdown: read(paths.architecture),
    roadmapMarkdown: read(paths.roadmap),
    rules: [...new Set([paths.rules, paths.baseRules])].flatMap((file) => {
      const markdown = read(file);
      return markdown === null || markdown.trim() === "" ? [] : [{ file, markdown }];
    }),
  };
}
