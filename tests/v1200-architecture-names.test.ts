import { describe, expect, it } from "vitest";
import { architectureRulesSchema } from "@/src/contracts/architecture-schemas";
import { type CodeState, findBreaches } from "@/src/modules/execution-pool";
import { pathsOf } from "@/src/modules/execution-pool/server/host";

const state = (files: Record<string, string>, aliases: CodeState["aliases"] = []): CodeState => ({
  files: new Set(Object.keys(files)), aliases, ownPackages: new Map(),
  imports: Object.entries(files).flatMap(([file, text]) => text.split("\n").map((line, index) => ({ file, line: index + 1, text: line })).filter(({ text: line }) => line !== "")),
});

describe("what a line of Python takes out of a package", () => {
  const rules = architectureRulesSchema.parse({ areas: [{ name: "all", files: ["src/**"], mayImport: [] }], modules: [{ folder: "src/*", entries: ["__init__.py"] }] });
  it.each<[string, string, string, string[]]>([
    ["what the entry hands out under the name of its file", "from .price import price", "from shop import price", []],
    ["the same with the whole name and a list", "from shop.price import (", "from shop import price", []],
    ["a file the entry does not hand out", "from .total import total", "from shop import price", ["src/shop/price.py"]],
    ["the file itself, past the entry", "from .price import price", "from shop.price import price", ["src/shop/price.py"]],
  ])("%s", (_name, entry, line, expected) => {
    const files = { "src/shop/__init__.py": entry, "src/shop/price.py": "", "src/web/cart.py": line };
    expect(findBreaches(rules, state(files)).breaches.map(({ imports }) => imports)).toEqual(expected);
  });
});

describe("which folder a sign such as @/ stands for", () => {
  const rules = architectureRulesSchema.parse({ areas: [{ name: "site", files: ["site/index.ts"], mayImport: [] }, { name: "common", files: ["common/**"], mayImport: [] }, { name: "own", files: ["site/src/**"], mayImport: [] }] });
  const declared = { scope: "", prefix: "@/", folders: ["common"] };
  const guessed = { scope: "site", prefix: "@/", folders: ["site/src"], isGuess: true };
  it.each([
    ["what the settings say, though a guess lies nearer", [guessed, declared], ["common/lib.ts"]],
    ["the guess when nothing is said", [guessed], ["site/src/lib.ts"]],
  ])("%s", (_name, aliases, expected) => {
    const files = { "site/index.ts": 'import "@/lib";', "common/lib.ts": "", "site/src/lib.ts": "" };
    expect(findBreaches(rules, state(files, aliases)).breaches.map(({ imports }) => imports)).toEqual(expected);
  });

  type Settings = NonNullable<ReturnType<Parameters<typeof pathsOf>[1]["get"]>>;
  const shared = { extends: [], compilerOptions: { paths: { "@/*": ["src/*"] } } };
  it.each([
    ["from the app, when it says where names begin", { baseUrl: "." }, "apps/shop"], ["from the shared file, when the app says nothing", undefined, "config"],
  ])("inherited names lead on %s", (_name, compilerOptions, base) => {
    const manifests = new Map<string, Settings>([["config/base.json", shared], ["apps/shop/tsconfig.json", { extends: ["../../config/base.json"], compilerOptions }]]);
    expect(pathsOf("apps/shop/tsconfig.json", manifests, new Map())).toEqual({ base, paths: { "@/*": ["src/*"] } });
  });
});
