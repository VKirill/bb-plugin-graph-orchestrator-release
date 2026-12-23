import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { replaceFile } from "@/src/shared/replace-file";

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

it("keeps the old file when the new one cannot take its place", () => {
  const folder = mkdtempSync(join(tmpdir(), "go-replace-"));
  folders.push(folder);
  const page = join(folder, "page.md");
  writeFileSync(page, "old");
  expect(() => replaceFile(join(folder, "never-written.md"), page)).toThrow();
  expect(readFileSync(page, "utf8")).toBe("old");
  writeFileSync(join(folder, "new.md"), "new");
  replaceFile(join(folder, "new.md"), page);
  expect(readFileSync(page, "utf8")).toBe("new");
  // Something that cannot be replaced at all stays too.
  mkdirSync(join(folder, "full"));
  writeFileSync(join(folder, "full", "a.md"), "a");
  writeFileSync(join(folder, "other.md"), "other");
  expect(() => replaceFile(join(folder, "other.md"), join(folder, "full"))).toThrow();
  expect(readFileSync(join(folder, "full", "a.md"), "utf8")).toBe("a");
});

it("is the only way files of a project are replaced by a sync write", () => {
  const files = readdirSync(join(__dirname, "../src"), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts")).map((entry) => join(entry.parentPath, entry.name));
  expect(files.filter((file) => /\brenameSync\(/.test(readFileSync(file, "utf8"))).map((file) => basename(file)).sort()).toEqual(["replace-file.ts"]);
});
