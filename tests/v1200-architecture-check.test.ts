import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type ArchitectureRules, architectureRulesSchema } from "@/src/contracts/architecture-schemas";
import { verdictOnArchitecture } from "@/src/modules/execution-pool";
import { checkArchitectureOnHost } from "@/src/modules/execution-pool/server/host";

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true, maxRetries: 5 })));
});
const temp = (): string => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "go-")));
  folders.push(folder);
  return folder;
};

function project(files: Record<string, string>, folder = "") {
  const top = temp();
  const root = join(top, folder);
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: top, stdio: "pipe" }).toString().trim();
  const write = (changes: Record<string, string>): void => {
    for (const [file, text] of Object.entries(changes)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
  };
  const commit = (): string => {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "x");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "invented@example.invalid");
  git("config", "user.name", "Invented");
  git("config", "core.autocrlf", "false");
  write(files);
  return { root, git, write, commit, start: commit() };
}

const LAYERS: ArchitectureRules = architectureRulesSchema.parse({
  areas: [
    { name: "models", files: ["src/modules/*/models/**"], mayImport: [], mustNotUse: ["node:*", "@prisma/*"] },
    { name: "services", files: ["src/modules/*/services/**"], mayImport: ["models"] },
    { name: "ui", files: ["src/modules/*/ui/**"], mayImport: ["models"] },
  ],
  modules: [{ folder: "src/modules/*", entries: ["index.ts"] }],
});
const CLEAN = {
  "src/modules/orders/models/order.ts": "export const order = 1;\n",
  "src/modules/orders/services/place.ts": 'import {\n  order,\n} from "../models/order";\nexport const place = order;\n',
  "src/modules/orders/index.ts": 'export * from "./services/place";\n',
  "src/modules/billing/services/pay.ts": 'import { place } from "../../orders";\nimport React from "react";\nexport const pay = place;\n',
  "src/modules/orders/ui/Page.vue": '<script setup lang="ts">\nimport { order } from "@/modules/orders/models/order";\n</script>\n',
};
const look = (root: string, rules: ArchitectureRules = LAYERS) => checkArchitectureOnHost({ workspacePath: root, rules });

describe("the rules of an architecture", () => {
  it("pass a project that keeps them, and name every place that does not", async () => {
    const { root, write, commit } = project(CLEAN);
    expect(await look(root)).toMatchObject({ state: "checked", count: 0, emptyAreas: [], uncoveredFiles: 1 });
    write({
      "src/modules/orders/models/bad.ts": 'import { place } from "../services/place.js";\nimport fs from "node:fs";\nexport { PrismaClient } from "@prisma/client";\n// import x from "../services/place";\n',
      "src/modules/billing/ui/Bad.tsx": 'const page = import("@/modules/orders/models/order");\nconst other = require("../services/pay");\n',
    });
    commit();
    const { added, count } = await look(root);
    expect(count).toBe(added.length);
    expect(added.map(({ file, line, imports, rule }) => [file.split("/").at(-1), line, imports, rule])).toEqual([
      ["Bad.tsx", 1, "src/modules/orders/models/order.ts", "the module orders is entered only through index.ts"],
      ["Bad.tsx", 2, "src/modules/billing/services/pay.ts", "ui must not import services; it may import models"],
      ["bad.ts", 1, "src/modules/orders/services/place.ts", "models must not import services; it may import no other area"],
      ["bad.ts", 2, "node:fs", "models must not use node:*"],
      ["bad.ts", 3, "@prisma/client", "models must not use @prisma/*"],
    ]);
  });

  it("know the packages of a repository by name, the paths of its settings, a project in a subfolder, and Python", async () => {
    const { root } = project({
      "tsconfig.json": '{\n  // comment\n  "compilerOptions": { "paths": { "#core/*": ["./packages/core/src/*"], }, },\n}\n',
      "packages/core/package.json": '{ "name": "@shop/core" }',
      "packages/core/src/index.ts": 'import { page } from "@shop/web/page";\n',
      "packages/core/src/other.ts": "export const a = 1;\n",
      "packages/web/package.json": '{ "name": "@shop/web" }',
      "packages/web/src/page.ts": 'import { a } from "#core/other";\nimport { b } from "@shop/core";\n',
      "tools/api/routes.py": "from tools.db import models\nimport os\n",
      "tools/db/__init__.py": "",
      "tools/db/models.py": "from ..api import routes\nimport tools.api.routes\n",
    }, "inner");
    const rules = architectureRulesSchema.parse({ areas: [
      { name: "core", files: ["packages/core/**"], mayImport: [] }, { name: "web", files: ["packages/web/**"], mayImport: [] },
      { name: "db", files: ["tools/db/**"], mayImport: [] }, { name: "api", files: ["tools/api/"], mayImport: ["db"], mustNotUse: ["os"] }, { name: "later", files: ["src/**"], mayImport: [] },
    ] });
    const { added, emptyAreas } = await look(root, rules);
    expect(added.map(({ file, line }) => file + ":" + String(line))).toEqual([
      "packages/core/src/index.ts:1", "packages/web/src/page.ts:1", "packages/web/src/page.ts:2", "tools/api/routes.py:2", "tools/db/models.py:1",
    ]);
    expect(emptyAreas).toEqual(["later"]);
  });

  it("mean by a sign what the package of the file means by it, whatever order git answers in", async () => {
    const app = (name: string) => ({
      ["apps/" + name + "/package.json"]: JSON.stringify({ name }),
      ["apps/" + name + "/tsconfig.json"]: '{ "extends": "../../config/ts.json" }',
      ["apps/" + name + "/src/page.ts"]: 'import { a } from "@/part";\nimport { b } from "#own/part"; // import { x } from "../../../other/src/part"\n',
      ["apps/" + name + "/src/part.ts"]: "export const a = 1;\n",
    });
    const { root, commit, write } = project({ ...app("blog"), ...app("shop"), "config/ts.json": '{ "compilerOptions": { "paths": { "@db/*": ["../db/*"] /* all */ } } } // end\n', "db/a.ts": "export {};\n" });
    write({ "apps/blog/tsconfig.json": '{ "compilerOptions": { "paths": { "#own/*": ["./src/*"], "@/*": ["./src/*"] } } }', "apps/shop/tsconfig.json": '{ "compilerOptions": { "paths": { "#own/*": ["./src/*"], "@/*": ["./src/*"] } } }', "apps/shop/src/bad.ts": 'import "@/part";\n' });
    commit();
    const rules = architectureRulesSchema.parse({ areas: [{ name: "blog", files: ["apps/blog/**"], mayImport: [] }, { name: "shop", files: ["apps/shop/**"], mayImport: [] }, { name: "db", files: ["db/**"], mayImport: [] }] });
    expect(await look(root, rules)).toMatchObject({ count: 0 });
    write({ "apps/shop/tsconfig.json": '{ "extends": "../../config/ts.json" }', "apps/shop/src/bad.ts": 'import "@db/a";\n' });
    commit();
    expect((await look(root, rules)).added).toMatchObject([{ file: "apps/shop/src/bad.ts", imports: "db/a.ts" }]);
  });

  it("find every module a line of Python names", async () => {
    const { root } = project({
      "shop/__init__.py": "", "shop/storage.py": "", "shop/models/__init__.py": "",
      "shop/models/a.py": "from shop import storage\n", "shop/models/b.py": "from .. import storage as s\n",
      "shop/models/c.py": "import os, requests\n", "shop/models/d.py": "import os  # import requests\n",
    });
    const rules = architectureRulesSchema.parse({ areas: [{ name: "models", files: ["shop/models/**"], mayImport: [], mustNotUse: ["requests"] }, { name: "storage", files: ["shop/storage.py"], mayImport: [] }] });
    expect((await look(root, rules)).added.map(({ file, imports }) => file + " " + imports)).toEqual([
      "shop/models/a.py shop/storage.py", "shop/models/b.py shop/storage.py", "shop/models/c.py requests",
    ]);
  });

  it("know an old breach again after its module got another name", async () => {
    const { root, git, commit } = project({
      ...CLEAN, ".orchestrator/architecture.json": JSON.stringify(LAYERS),
      "src/modules/payment/services/secret.ts": "export const secret = 1;\n", "src/modules/billing/services/old.ts": 'import { secret } from "../../payment/services/secret";\n',
    });
    const start = commit();
    git("mv", "src/modules/payment", "src/modules/payments");
    writeFileSync(join(root, "src/modules/billing/services/old.ts"), 'import { secret } from "../../payments/services/secret";\n');
    expect(await checkArchitectureOnHost({ workspacePath: root, baseCommit: start, tree: commit() })).toMatchObject({ countBefore: 1, count: 1, addedCount: 0 });
  });

  it("are not taken for missing when they cannot be read", async () => {
    const { root, start } = project(CLEAN);
    mkdirSync(join(root, ".orchestrator/architecture.json"), { recursive: true });
    const found = await checkArchitectureOnHost({ workspacePath: root, baseCommit: start, tree: start });
    expect(found.state).toBe("unreadable");
    expect(verdictOnArchitecture(found).line).toContain("not-checked=architecture");
  });

  it("hold a change only for what is new: old places and moved files stay, even when others were repaired", async () => {
    const { root, write, commit } = project({
      ...CLEAN, ".orchestrator/architecture.json": JSON.stringify(LAYERS),
      "src/modules/orders/models/old.ts": 'import { place } from "../services/place";\n',
      "src/modules/orders/models/old2.ts": 'import { place } from "../services/place";\nexport const long = "enough text to be recognised after the move";\n',
    });
    const start = commit();
    const against = async (tree: string) => checkArchitectureOnHost({ workspacePath: root, baseCommit: start, tree });
    write({ "src/modules/orders/models/old.ts": 'export const long = 2;\n\n\nimport { place } from "../services/place";\n' });
    renameSync(join(root, "src/modules/orders/models/old2.ts"), join(root, "src/modules/orders/models/renamed.ts"));
    expect(await against(commit())).toMatchObject({ count: 2, countBefore: 2, addedCount: 0 });
    // One gone and one new is one new.
    rmSync(join(root, "src/modules/orders/models/old.ts"));
    write({ "src/modules/billing/models/new.ts": 'import { pay } from "../services/pay";\n' });
    const found = await against(commit());
    expect(found).toMatchObject({ count: 2, countBefore: 2, addedCount: 1 });
    const { blockers, line } = verdictOnArchitecture(found);
    expect(blockers).toHaveLength(1);
    expect(blockers[0]).toContain("src/modules/billing/models/new.ts:1 imports src/modules/billing/services/pay.ts, but models must not import services");
    expect(line).toContain("architecture: fail, 2 places");
  });

  it("come from the commit a run started from, or from the folder of the owner when git does not know them", async () => {
    const { root, write, commit } = project({ ...CLEAN, ".orchestrator/architecture.json": JSON.stringify(LAYERS) });
    const start = commit();
    write({ ".orchestrator/architecture.json": JSON.stringify({ areas: [{ name: "all", files: ["**"], mayImport: [] }] }), "src/modules/orders/models/bad.ts": 'import "../services/place";\n' });
    expect(await checkArchitectureOnHost({ workspacePath: root, baseCommit: start, tree: commit() })).toMatchObject({ addedCount: 1 });

    const without = project(CLEAN);
    expect(await checkArchitectureOnHost({ workspacePath: without.root })).toMatchObject({ state: "none", count: 0 });
    expect(verdictOnArchitecture(await checkArchitectureOnHost({ workspacePath: without.root }))).toEqual({ blockers: [], line: null });
    const owner = temp();
    mkdirSync(join(owner, ".orchestrator"));
    writeFileSync(join(owner, ".orchestrator/architecture.json"), JSON.stringify(LAYERS));
    expect(await checkArchitectureOnHost({ workspacePath: without.root, sourcePath: owner })).toMatchObject({ state: "checked", count: 0 });
    // Rules nobody can read are no pass.
    writeFileSync(join(owner, ".orchestrator/architecture.json"), JSON.stringify({ areas: [{ name: "a", files: ["a/**"], mayImport: ["b"] }] }));
    const unreadable = verdictOnArchitecture(await checkArchitectureOnHost({ workspacePath: without.root, sourcePath: owner }));
    expect(unreadable.line).toContain("b is no area");
    expect(unreadable.line).not.toContain("pass");
  });
});
