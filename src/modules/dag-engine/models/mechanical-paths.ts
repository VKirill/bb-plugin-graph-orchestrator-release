export type MechanicalMergeStrategy = "union" | "regenerate";

export type MechanicalPathClassification =
  | { exempt: true; strategy: MechanicalMergeStrategy; rule: string }
  | { exempt: false; strategy: null; rule: null };

function stripLeadingDotSlash(input: string): string {
  let out = input;
  while (out.startsWith("./")) {
    out = out.slice(2);
  }
  if (out.startsWith("/")) {
    out = out.slice(1);
  }
  return out;
}

function stripTrailingSlashes(input: string): string {
  let out = input;
  while (out.length > 1 && out.endsWith("/")) {
    out = out.slice(0, -1);
  }
  return out;
}

function normalizeForMatch(repoRelPosixPath: string): string {
  const stripped = stripTrailingSlashes(stripLeadingDotSlash(repoRelPosixPath));
  return stripped.toLowerCase();
}

export function classifyMechanicalPath(repoRelPosixPath: string): MechanicalPathClassification {
  const normalized = normalizeForMatch(repoRelPosixPath);
  if (normalized === "") {
    return { exempt: false, strategy: null, rule: null };
  }
  const segments = normalized.split("/");
  const basename = segments[segments.length - 1] ?? "";
  if (basename === "readme.md") {
    return { exempt: true, strategy: "union", rule: "doc-index-union:readme.md" };
  }
  if (basename === "changelog.md") {
    return { exempt: true, strategy: "union", rule: "doc-index-union:changelog.md" };
  }
  if (basename === "roadmap.md") {
    return { exempt: true, strategy: "union", rule: "doc-index-union:roadmap.md" };
  }
  if (normalized === ".orchestrator/stamps" || normalized.startsWith(".orchestrator/stamps/")) {
    return { exempt: true, strategy: "regenerate", rule: "generated-stamps" };
  }
  if (
    segments.length === 3 &&
    segments[0] === ".orchestrator" &&
    segments[1] === "wiki" &&
    basename.startsWith("index") &&
    basename.endsWith(".md")
  ) {
    return { exempt: true, strategy: "regenerate", rule: "wiki-index-regenerate" };
  }
  return { exempt: false, strategy: null, rule: null };
}
