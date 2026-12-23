/** Writes down which files of AI Factory the setup skill carries, so that a test can tell when one was changed here. */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../skills/graph-project-setup/references/aif");
const [commit, version] = process.argv.slice(2);
if (!commit || !version) throw new Error("usage: node scripts/aif-origin.mjs <commit> <version>");
const files = readdirSync(root, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
  .filter((file) => file.includes("/"))
  .sort();
const hash = (file) => createHash("sha256").update(readFileSync(path.join(root, file), "utf8").replaceAll("\r\n", "\n")).digest("hex");
writeFileSync(path.join(root, "origin.json"), JSON.stringify({ commit, version, files: Object.fromEntries(files.map((file) => [file, hash(file)])) }, null, 2) + "\n");
