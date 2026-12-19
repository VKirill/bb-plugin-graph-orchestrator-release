import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { hostWorker } from "@/src/modules/dag-engine/server";
import { evaluateArtifactReceipt } from "@/src/modules/dag-engine";

const SHA_HELPER = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";

function makeWorkspace(): string {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "bb-host-fs-"));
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

describe("host probe", () => {
  it("reports platform, node version, and a ready data dir", async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "bb-host-fs-"));
    const harness = experimental_createHostEntryHarness(hostWorker, {
      experimental_paths: { dataDir: workspaceRoot, tempDir: workspaceRoot },
    });
    try {
      const probe = await harness.experimental_call("probe", null);
      expect(probe.platform).toBe(process.platform);
      expect(probe.nodeVersion.length).toBeGreaterThan(0);
      expect(probe.dataDirReady).toBe(true);
    } finally {
      await harness.experimental_dispose();
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
});

describe("host canonicalizePaths", () => {
  it("canonicalizes an existing file and a non-existent nested new file", async () => {
    const workspaceRoot = makeWorkspace();
    const harness = experimental_createHostEntryHarness(hostWorker, {
      experimental_paths: { dataDir: workspaceRoot, tempDir: workspaceRoot },
    });
    try {
      const output = await harness.experimental_call("canonicalizePaths", {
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
      await harness.experimental_dispose();
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("normalizes Windows backslash input and folds case into an identical collision key", async () => {
    const workspaceRoot = makeWorkspace();
    const harness = experimental_createHostEntryHarness(hostWorker, {
      experimental_paths: { dataDir: workspaceRoot, tempDir: workspaceRoot },
    });
    try {
      const output = await harness.experimental_call("canonicalizePaths", {
        workspaceRoot,
        paths: ["src\\Foo\\bar.ts", "src/Foo/Bar.ts", "src/foo/bar.ts"],
      });
      const windows = output.entries[0];
      expect(windows?.ok).toBe(true);
      expect(windows?.repoRelPosixPath).toBe("src/Foo/bar.ts");
      expect(windows?.collisionKey).toBe("src/foo/bar.ts");
      expect(output.entries[1]?.collisionKey).toBe(output.entries[2]?.collisionKey);
    } finally {
      await harness.experimental_dispose();
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("keeps src/a and src/ab as distinct paths and keys", async () => {
    const workspaceRoot = makeWorkspace();
    const harness = experimental_createHostEntryHarness(hostWorker, {
      experimental_paths: { dataDir: workspaceRoot, tempDir: workspaceRoot },
    });
    try {
      const output = await harness.experimental_call("canonicalizePaths", {
        workspaceRoot,
        paths: ["src/a", "src/ab"],
      });
      expect(output.entries[0]?.ok).toBe(true);
      expect(output.entries[1]?.ok).toBe(true);
      expect(output.entries[0]?.repoRelPosixPath).not.toBe(output.entries[1]?.repoRelPosixPath);
      expect(output.entries[0]?.collisionKey).not.toBe(output.entries[1]?.collisionKey);
    } finally {
      await harness.experimental_dispose();
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("rejects traversal, non-directory ancestors, and empty paths", async () => {
    const workspaceRoot = makeWorkspace();
    const harness = experimental_createHostEntryHarness(hostWorker, {
      experimental_paths: { dataDir: workspaceRoot, tempDir: workspaceRoot },
    });
    try {
      const output = await harness.experimental_call("canonicalizePaths", {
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
      await harness.experimental_dispose();
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("resolves an in-workspace symlink to its canonical repo-relative path", async () => {
    const workspaceRoot = makeWorkspace();
    const harness = experimental_createHostEntryHarness(hostWorker, {
      experimental_paths: { dataDir: workspaceRoot, tempDir: workspaceRoot },
    });
    try {
      writeFileSync(join(workspaceRoot, "real.txt"), "real\n");
      const linked = trySymlink("real.txt", join(workspaceRoot, "link-inside.txt"));
      if (!linked) {
        return;
      }
      const output = await harness.experimental_call("canonicalizePaths", {
        workspaceRoot,
        paths: ["link-inside.txt"],
      });
      expect(output.entries[0]?.ok).toBe(true);
      expect(output.entries[0]?.repoRelPosixPath).toBe("real.txt");
      expect(output.entries[0]?.collisionKey).toBe("real.txt");
    } finally {
      await harness.experimental_dispose();
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("rejects symlinks escaping the workspace and broken symlinks", async () => {
    const workspaceRoot = makeWorkspace();
    const outsideDir = mkdtempSync(join(tmpdir(), "bb-host-fs-outside-"));
    const harness = experimental_createHostEntryHarness(hostWorker, {
      experimental_paths: { dataDir: workspaceRoot, tempDir: workspaceRoot },
    });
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
      const output = await harness.experimental_call("canonicalizePaths", {
        workspaceRoot,
        paths: ["link-outside.txt", "link-broken.txt"],
      });
      expect(output.entries[0]?.ok).toBe(false);
      expect(output.entries[0]?.errorCode).toBe("outside_workspace_root");
      expect(output.entries[1]?.ok).toBe(false);
      expect(output.entries[1]?.errorCode).toBe("broken_symlink");
    } finally {
      await harness.experimental_dispose();
      rmSync(workspaceRoot, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe("host verifyArtifactReceipt", () => {
  it("hashes a real file and exposes the disk digest on declared mismatch", async () => {
    const workspaceRoot = makeWorkspace();
    const harness = experimental_createHostEntryHarness(hostWorker, {
      experimental_paths: { dataDir: workspaceRoot, tempDir: workspaceRoot },
    });
    try {
      const bytes = Buffer.from("hello receipt\n", "utf8");
      writeFileSync(join(workspaceRoot, "hello.txt"), bytes);
      const actualSha = createHash("sha256").update(bytes).digest("hex");
      const matched = await harness.experimental_call("verifyArtifactReceipt", {
        workspaceRoot,
        declaredFiles: [{ path: "hello.txt", sha256: actualSha }],
        modifiedPaths: ["hello.txt"],
      });
      expect(matched.observedDiskFiles[0]?.exists).toBe(true);
      expect(matched.observedDiskFiles[0]?.sha256).toBe(actualSha);
      expect(matched.observedDiskFiles[0]?.sizeBytes).toBe(bytes.byteLength);
      expect(matched.canonicalModifiedPaths).toContain("hello.txt");
      expect(matched.rejectedModifiedPaths).toHaveLength(0);
      const mismatched = await harness.experimental_call("verifyArtifactReceipt", {
        workspaceRoot,
        declaredFiles: [{ path: "hello.txt", sha256: "0".repeat(64) }],
        modifiedPaths: ["hello.txt"],
      });
      expect(mismatched.observedDiskFiles[0]?.exists).toBe(true);
      expect(mismatched.observedDiskFiles[0]?.sha256).toBe(actualSha);
      const evaluation = evaluateArtifactReceipt({
        route: "feature",
        nodeOwnsPaths: ["hello.txt"],
        declaredFiles: [{ path: "hello.txt", sha256: "0".repeat(64) }],
        observedDiskFiles: [{ path: "hello.txt", exists: true, sha256: actualSha }],
        modifiedRepoPaths: ["hello.txt"],
        checks: [],
        activeContractRef: { version: 1, sha: SHA_HELPER },
        receiptContractRef: { version: 1, sha: SHA_HELPER },
      });
      expect(evaluation.receiptStatus).toBe("hash_mismatch");
    } finally {
      await harness.experimental_dispose();
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("reports missing files and escaping modified paths as rejected", async () => {
    const workspaceRoot = makeWorkspace();
    const harness = experimental_createHostEntryHarness(hostWorker, {
      experimental_paths: { dataDir: workspaceRoot, tempDir: workspaceRoot },
    });
    try {
      const output = await harness.experimental_call("verifyArtifactReceipt", {
        workspaceRoot,
        declaredFiles: [{ path: "nope.txt", sha256: "0".repeat(64) }],
        modifiedPaths: ["../escape.txt"],
      });
      expect(output.observedDiskFiles[0]?.exists).toBe(false);
      expect(output.observedDiskFiles[0]?.sha256).toBeNull();
      expect(output.canonicalModifiedPaths).toHaveLength(0);
      expect(output.rejectedModifiedPaths).toHaveLength(1);
      expect(output.rejectedModifiedPaths[0]?.errorCode).toBe("outside_workspace_root");
    } finally {
      await harness.experimental_dispose();
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
});
