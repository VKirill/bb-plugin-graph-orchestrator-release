import { expect, it } from "vitest";
import { projectNightReviewModelEnv } from "@/src/modules/night-reviewer/server/host";

it("gives the night model only what it needs, on every system", () => {
  const needed = {
    PATH: "/bin", HOME: "/home/a", TMPDIR: "/tmp", LANG: "C", https_proxy: "http://proxy:1", NODE_EXTRA_CA_CERTS: "/ca.pem",
    Path: "C:\\bin", SystemRoot: "C:\\Windows", "ProgramFiles(x86)": "C:\\P", LOCALAPPDATA: "C:\\L",
    ANTHROPIC_API_KEY: "own", CLAUDE_CODE_OAUTH_TOKEN: "own", AWS_PROFILE: "work",
  };
  const foreign = {
    DATABASE_URL: "postgres://u:p@db", PGPASSFILE: "/home/a/.pgpass", OPENAI_API_KEY: "k", AWS_SECRET_ACCESS_KEY: "k", SSH_AUTH_SOCK: "/s",
    BB_CLI: "/bb", SENTRY_DSN: "https://k@sentry", NODE_OPTIONS: "--require /x.js", ANYTHING_NEW: "x",
  };
  expect(projectNightReviewModelEnv({ ...needed, ...foreign })).toEqual(needed);
});
