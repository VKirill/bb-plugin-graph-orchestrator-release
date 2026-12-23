import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { settingsReadIn } from "@/src/modules/execution-pool";
import { writeReviewChangeOnHost } from "@/src/modules/execution-pool/server/host";

const patch = (file: string, ...lines: string[]): string => ["diff --git a/x b/x", "--- a/x", "+++ b/" + file, "@@ -0,0 +1 @@", ...lines.map((line) => "+" + line)].join("\n");

describe("the settings a change reads", () => {
  it.each([
    ["src/a.ts", "const key = process.env.SHOP_KEY ?? '';", ["SHOP_KEY"]], ["src/a.ts", "process.env['SHOP_KEY'] || process.env?.OTHER_KEY", ["SHOP_KEY", "OTHER_KEY"]],
    ["src/a.ts", "const { SHOP_KEY, PORT: port = 1, ...rest } = process.env;", ["SHOP_KEY", "PORT"]], ["src/App.vue", "fetch(import.meta.env.VITE_API_URL)", ["VITE_API_URL"]],
    ["app/a.py", "os.environ[\"SHOP_KEY\"], os.environ.get('B_KEY', ''), os.getenv(\"C_KEY\")", ["SHOP_KEY", "B_KEY", "C_KEY"]],
    ["config/shop.php", "'key' => env('SHOP_KEY'), getenv('B_KEY'), $_ENV['C_KEY']", ["B_KEY", "C_KEY", "SHOP_KEY"]], ["main.go", "os.Getenv(\"SHOP_KEY\")", ["SHOP_KEY"]],
    [".env.example", "SHOP_KEY=", ["SHOP_KEY"]], [".env.example", "export SHOP_KEY=", ["SHOP_KEY"]],
    ["app/a.py", "os.environ[\"BASE_URL\"]", ["BASE_URL"]],
  ])("in %s: %s", (file, line, names) => {
    expect(settingsReadIn(patch(file, line)).sort()).toEqual([...names].sort());
  });

  it.each([
    ["what the system gives", "src/a.ts", "process.env.NODE_ENV === 'test' || import.meta.env.DEV || import.meta.env['BASE_URL'] || import.meta.env?.[\"MODE\"]"], ["a test", "tests/a.test.ts", "process.env.SHOP_KEY = 'x'"],
    ["a document", "README.md", "Set process.env.SHOP_KEY"], ["another function of that name", "src/a.ts", "env('SHOP_KEY')"], ["a shell variable", "deploy.sh", "SHOP_KEY=1"],
  ])("not %s", (_name, file, line) => {
    expect(settingsReadIn(patch(file, line))).toEqual([]);
  });

  it("also in a list of names over several lines", () => {
    expect(settingsReadIn(patch("src/a.ts", "const {", "  SHOP_KEY, // the shop", "  PORT: port,", "} = process.env;"))).toEqual(["SHOP_KEY", "PORT"]);
    expect(settingsReadIn(patch("src/a.ts", "const { BASE_URL, VITE_KEY } = import.meta.env;"))).toEqual(["VITE_KEY"]);
    expect(settingsReadIn(patch("src/a.ts", 'const { API_URL = "https://example.invalid", SHOP_URL } = process.env;'))).toEqual(["API_URL", "SHOP_URL"]);
  });

  it("not in a line that went away", () => {
    expect(settingsReadIn(patch("src/a.ts").concat("\n-process.env.SHOP_KEY"))).toEqual([]);
  });
});

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 5 }); });

it("only names the start does not know are noted with the change, and never a value", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "go-"));
  folders.push(root);
  const git = (...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" }).trim();
  const put = (file: string, text: string): void => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  git("init", "-q");
  put(".env.example", "KNOWN_KEY=\n");
  put("src/a.ts", "export const a = 1;\n");
  git("add", "-A");
  git("commit", "-qm", "start");
  const change = async (round: string) => (await writeReviewChangeOnHost({ workspacePath: root, baseCommit: git("rev-parse", "HEAD"), round })).change!;
  put("src/a.ts", "export const a = process.env.KNOWN_KEY;\n");
  expect(await change("r0")).not.toHaveProperty("newSettings");
  put("src/b.ts", "export const b = process.env.NEW_KEY ?? 'invented value';\n");
  put("deploy/.env.example", "export SITE_KEY=\n");
  // Whatever the owner likes to see in a diff, names of files are read from it.
  git("config", "diff.noprefix", "true");
  const found = await change("r1");
  expect(found.newSettings?.sort()).toEqual(["NEW_KEY", "SITE_KEY"]);
  expect(JSON.stringify(found)).not.toContain("invented value");
});
