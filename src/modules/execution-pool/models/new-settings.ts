/** Which environment variables a change reads for the first time. All checks can be green while the product lacks one. */

/** For `git diff -G`: only files whose changed lines may read a setting are looked at. */
export const READS_A_SETTING = "(process|Bun|Deno|import\\.meta)\\.env|environ|[gG]etenv|LookupEnv|env::var|_ENV|(^|[^A-Za-z_])env\\(|^(export +)?[A-Z][A-Z0-9_]*=";

const NAME = "([A-Z][A-Z0-9_]*)";
const QUOTED = "\\s*[\"'`]" + NAME + "[\"'`]";
const READS: readonly RegExp[] = [
  new RegExp("\\b(?:process|Bun|import\\.meta)\\.env\\??\\." + NAME + "\\b", "g"),
  new RegExp("\\b(?:process|Bun|import\\.meta)\\.env(?:\\?\\.)?\\[" + QUOTED, "g"),
  new RegExp("\\benviron(?:\\.get\\(|\\[)" + QUOTED, "g"),
  new RegExp("\\b(?:getenv|Getenv|LookupEnv|env::var(?:_os)?|Deno\\.env\\.get)\\(" + QUOTED, "g"),
  new RegExp("\\$_ENV\\[" + QUOTED, "g"),
];
const READS_IN_PHP = new RegExp("(?<![\\w>:$])env\\(" + QUOTED, "g");
const TAKEN_APART = /\{([^{}]*)\}\s*=\s*(process|Bun|import\.meta)\.env\b/g;
/** The list a project keeps for exactly this; it also names what the code reads through a schema. */
const EXAMPLE_FILE = /(?:^|\/)\.env(?:\.[\w-]+)*\.(?:example|sample|template|dist)$/;
const IN_EXAMPLE = new RegExp("^\\s*(?:export\\s+)?" + NAME + "=");
/** Nothing the running product reads. */
const NOT_THE_PRODUCT = /(?:^|\/)(?:tests?|__tests__|e2e|spec|fixtures?|docs?|examples?|\.github|\.orchestrator|\.ai-factory)\/|\.(?:test|spec|stories)\.|(?:^|\/)(?:test_[^/]*|[^/]*_test)\.\w+$|\.(?:md|mdx|txt|rst)$/i;
/** Set by the system, the runtime or the build and never by the owner. */
const GIVEN = new Set([
  "NODE_ENV", "CI", "PATH", "HOME", "USER", "USERNAME", "USERPROFILE", "SHELL", "LANG", "LC_ALL", "TZ", "PWD", "TMPDIR", "TMP", "TEMP", "TERM", "HOSTNAME",
  "APPDATA", "LOCALAPPDATA", "PROGRAMFILES", "SYSTEMROOT", "PATHEXT", "NO_COLOR", "FORCE_COLOR", "VITEST", "JEST_WORKER_ID",
]);
/** Vite gives these to every page. Elsewhere they are settings like any other. */
const GIVEN_BY_VITE = /\bimport\.meta\.env(?:\??\.|(?:\?\.)?\[\s*["'`])(?:MODE|DEV|PROD|SSR|BASE_URL)\b/g;
const NAMES_OF_VITE = new Set(["MODE", "DEV", "PROD", "SSR", "BASE_URL"]);
const MOST_NAMES = 40;

/** Names in the added lines of a patch made with `--unified=0`. */
export function settingsReadIn(patch: string): string[] {
  const found = new Set<string>();
  let file = "";
  /** Lines that were added together: a list of names may go over several of them. A name put into a list that was there is not seen. */
  let block: string[] = [];
  const readBlock = (): void => {
    for (const [, names, source] of block.join("\n").matchAll(TAKEN_APART)) {
      for (const part of names!.replace(/(^|[^:])\/\/.*$/gm, "$1").split(",")) {
        const name = /^\s*([A-Z][A-Z0-9_]*)\s*(?:[:=]|$)/.exec(part)?.[1];
        if (name !== undefined && !(source === "import.meta" && NAMES_OF_VITE.has(name))) found.add(name);
      }
    }
    block = [];
  };
  for (const line of patch.split("\n")) {
    if (!line.startsWith("+") || line.startsWith("+++ ")) {
      readBlock();
      if (line.startsWith("+++ ")) file = line.slice(4).replace(/^"?b\//, "").replace(/"?\s*$/, "");
      continue;
    }
    const text = line.slice(1).replace(GIVEN_BY_VITE, "");
    if (EXAMPLE_FILE.test(file)) {
      const name = IN_EXAMPLE.exec(text)?.[1];
      if (name !== undefined) found.add(name);
    } else if (file !== "" && !NOT_THE_PRODUCT.test(file)) {
      block.push(text);
      for (const pattern of file.endsWith(".php") ? [...READS, READS_IN_PHP] : READS) for (const [, name] of text.matchAll(pattern)) found.add(name!);
    }
  }
  readBlock();
  return [...found].filter((name) => !GIVEN.has(name)).slice(0, MOST_NAMES);
}
