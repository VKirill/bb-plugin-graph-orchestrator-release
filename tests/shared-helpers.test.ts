import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { shaOfContent } from "@/src/shared/content-sha";
import { pathsCollideOnSegments } from "@/src/shared/path-collision";
import { canonicalizeWorkspacePaths } from "@/src/shared/workspace-paths";

function makeWorkspace(): string {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "go-paths-"));
  mkdirSync(join(workspaceRoot, "src", "Foo"), { recursive: true });
  writeFileSync(join(workspaceRoot, "src", "Foo", "bar.ts"), "export const bar = 1;\n");
  writeFileSync(join(workspaceRoot, "src", "Foo", "Bar.ts"), "export const Bar = 2;\n");
  mkdirSync(join(workspaceRoot, "src", "a"), { recursive: true });
  mkdirSync(join(workspaceRoot, "src", "ab"), { recursive: true });
  writeFileSync(join(workspaceRoot, "src", "a", "index.ts"), "export const a = 1;\n");
  writeFileSync(join(workspaceRoot, "src", "ab", "index.ts"), "export const ab = 1;\n");
  writeFileSync(join(workspaceRoot, "existing-file.txt"), "plain\n");
  return workspaceRoot;
}

function trySymlink(target: string, linkPath: string): boolean {
  try {
    symlinkSync(target, linkPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") {
      return false;
    }
    throw error;
  }
}

describe("pathsCollideOnSegments", () => {
  it("does not collide on strict segment boundary", () => {
    expect(pathsCollideOnSegments("src/a", "src/ab")).toBe(false);
  });

  it("collides on equality and directory containment", () => {
    expect(pathsCollideOnSegments("src/a", "src/a")).toBe(true);
    expect(pathsCollideOnSegments("src/a", "src/a/file.ts")).toBe(true);
    expect(pathsCollideOnSegments("src/a/file.ts", "src/a")).toBe(true);
  });

  it("folds case for cross-OS determinism", () => {
    expect(pathsCollideOnSegments("SRC/A", "src/a/file.ts")).toBe(true);
    expect(pathsCollideOnSegments("src/Foo/Bar.ts", "src/foo/bar.ts")).toBe(true);
  });
});

describe("paths of a project on its machine", () => {
  it("canonicalizes an existing file and a non-existent nested new file", () => {
    const workspaceRoot = makeWorkspace();
    try {
      const output = canonicalizeWorkspacePaths({
        workspaceRoot,
        paths: ["src/Foo/bar.ts", "src/Foo/new/nested.ts"],
      });
      const existing = output.entries[0];
      expect(existing?.ok).toBe(true);
      expect(existing?.repoRelPosixPath).toBe("src/Foo/bar.ts");
      expect(existing?.collisionKey).toBe("src/foo/bar.ts");
      const nested = output.entries[1];
      expect(nested?.ok).toBe(true);
      expect(nested?.repoRelPosixPath).toBe("src/Foo/new/nested.ts");
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("normalizes Windows backslash input and folds case into an identical collision key", () => {
    const workspaceRoot = makeWorkspace();
    try {
      const output = canonicalizeWorkspacePaths({
        workspaceRoot,
        paths: ["src\\Foo\\bar.ts", "src/Foo/Bar.ts", "src/foo/bar.ts"],
      });
      const windows = output.entries[0];
      expect(windows?.ok).toBe(true);
      expect(windows?.repoRelPosixPath).toBe("src/Foo/bar.ts");
      expect(windows?.collisionKey).toBe("src/foo/bar.ts");
      expect(output.entries[1]?.collisionKey).toBe(output.entries[2]?.collisionKey);
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("keeps src/a and src/ab as distinct paths and keys", () => {
    const workspaceRoot = makeWorkspace();
    try {
      const output = canonicalizeWorkspacePaths({
        workspaceRoot,
        paths: ["src/a", "src/ab"],
      });
      expect(output.entries[0]?.ok).toBe(true);
      expect(output.entries[1]?.ok).toBe(true);
      expect(output.entries[0]?.repoRelPosixPath).not.toBe(output.entries[1]?.repoRelPosixPath);
      expect(output.entries[0]?.collisionKey).not.toBe(output.entries[1]?.collisionKey);
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("rejects traversal, non-directory ancestors, and empty paths", () => {
    const workspaceRoot = makeWorkspace();
    try {
      const output = canonicalizeWorkspacePaths({
        workspaceRoot,
        paths: ["../outside.txt", "existing-file.txt/child.ts", ""],
      });
      expect(output.entries[0]?.ok).toBe(false);
      expect(output.entries[0]?.errorCode).toBe("outside_workspace_root");
      expect(output.entries[1]?.ok).toBe(false);
      expect(output.entries[1]?.errorCode).toBe("non_directory_ancestor");
      expect(output.entries[2]?.ok).toBe(false);
      expect(output.entries[2]?.errorCode).toBe("empty_path");
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("resolves an in-workspace symlink to its canonical repo-relative path", () => {
    const workspaceRoot = makeWorkspace();
    try {
      writeFileSync(join(workspaceRoot, "real.txt"), "real\n");
      const linked = trySymlink("real.txt", join(workspaceRoot, "link-inside.txt"));
      if (!linked) {
        return;
      }
      const output = canonicalizeWorkspacePaths({
        workspaceRoot,
        paths: ["link-inside.txt"],
      });
      expect(output.entries[0]?.ok).toBe(true);
      expect(output.entries[0]?.repoRelPosixPath).toBe("real.txt");
      expect(output.entries[0]?.collisionKey).toBe("real.txt");
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("rejects symlinks escaping the workspace and broken symlinks", () => {
    const workspaceRoot = makeWorkspace();
    const outsideDir = mkdtempSync(join(tmpdir(), "bb-host-fs-outside-"));
    try {
      writeFileSync(join(outsideDir, "secret.txt"), "secret\n");
      const escaped = trySymlink(
        join(outsideDir, "secret.txt"),
        join(workspaceRoot, "link-outside.txt"),
      );
      const broken = trySymlink("does-not-exist.txt", join(workspaceRoot, "link-broken.txt"));
      if (!escaped || !broken) {
        return;
      }
      const output = canonicalizeWorkspacePaths({
        workspaceRoot,
        paths: ["link-outside.txt", "link-broken.txt"],
      });
      expect(output.entries[0]?.ok).toBe(false);
      expect(output.entries[0]?.errorCode).toBe("outside_workspace_root");
      expect(output.entries[1]?.ok).toBe(false);
      expect(output.entries[1]?.errorCode).toBe("broken_symlink");
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

it("the number of a content is the same whatever order its fields have, and never changes", () => {
  const sha = shaOfContent({ b: [1, { d: null, c: "x" }], a: true });
  expect(shaOfContent({ a: true, b: [1, { c: "x", d: null }] })).toBe(sha);
  // Approvals are stored under such numbers.
  expect(sha).toBe("f124912702a4df295dd1287de9a38d9144a0910b9ffde3ff7be7b830370ad065");
});
