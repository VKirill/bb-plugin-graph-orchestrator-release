import { describe, expect, it } from "vitest";
import {
  evaluateArtifactReceipt,
  evaluateClaimLedger,
  stripReceiptAuthorityFields,
  type ArtifactReceiptEvaluation,
  type EvaluateArtifactReceiptInput,
} from "@/src/modules/dag-engine";
import {
  createLogger,
  redactSensitiveValue,
  resolveLogLevel,
  type LogEntry,
} from "@/src/shared/logger";

const ACTIVE_SHA = "aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899";
const OTHER_SHA = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff00";

function verifiedInput(): EvaluateArtifactReceiptInput {
  return {
    route: "feature",
    nodeOwnsPaths: ["src/a"],
    declaredFiles: [{ path: "src/a/file.ts", sha256: ACTIVE_SHA.toUpperCase() }],
    observedDiskFiles: [{ path: "src/a/file.ts", exists: true, sha256: ACTIVE_SHA.toLowerCase() }],
    modifiedRepoPaths: ["src/a/file.ts"],
    checks: [{ checkId: "t1", command: "npm test", required: true, outcome: "measured_zero" }],
    activeContractRef: { version: 1, sha: ACTIVE_SHA },
    receiptContractRef: { version: 1, sha: ACTIVE_SHA },
  };
}

function verifiedReceipt(): ArtifactReceiptEvaluation {
  return evaluateArtifactReceipt(verifiedInput());
}

describe("stripReceiptAuthorityFields", () => {
  it("removes authority fields and reports them without mutating input", () => {
    const raw = {
      nodeId: "n1",
      status: "verified",
      verified: true,
      acceptedBy: "mallory",
      verdict: "ok",
      superseded: false,
    };
    const before = { ...raw };
    const result = stripReceiptAuthorityFields(raw);
    expect(result.strippedAuthorityKeys.sort()).toEqual(
      ["acceptedBy", "status", "superseded", "verdict", "verified"].sort(),
    );
    expect(result.sanitized).toEqual({ nodeId: "n1" });
    expect(raw).toEqual(before);
  });
});

describe("evaluateArtifactReceipt verified path", () => {
  it("verifies when sha matches case-insensitively with measured_zero checks", () => {
    const result = verifiedReceipt();
    expect(result.receiptStatus).toBe("verified");
    expect(result.canCloseFile).toBe(true);
    expect(result.verifiedFilePaths).toEqual(["src/a/file.ts"]);
    expect(result.verifiedCheckIds).toEqual(["t1"]);
  });

  it("accepts mechanical exemptions outside ownsPaths", () => {
    const result = evaluateArtifactReceipt({
      ...verifiedInput(),
      modifiedRepoPaths: ["src/a/file.ts", "README.md"],
      declaredFiles: [
        { path: "src/a/file.ts", sha256: ACTIVE_SHA },
        { path: "README.md", sha256: ACTIVE_SHA },
      ],
      observedDiskFiles: [
        { path: "src/a/file.ts", exists: true, sha256: ACTIVE_SHA },
        { path: "README.md", exists: true, sha256: ACTIVE_SHA },
      ],
    });
    expect(result.receiptStatus).toBe("verified");
  });
});

describe("evaluateArtifactReceipt scope violations", () => {
  it("flags docs route touching package.json", () => {
    const result = evaluateArtifactReceipt({
      ...verifiedInput(),
      route: "docs",
      nodeOwnsPaths: ["docs"],
      declaredFiles: [{ path: "package.json", sha256: ACTIVE_SHA }],
      observedDiskFiles: [{ path: "package.json", exists: true, sha256: ACTIVE_SHA }],
      modifiedRepoPaths: ["package.json"],
    });
    expect(result.receiptStatus).toBe("scope_violation");
    expect(result.canCloseFile).toBe(false);
    expect(result.scopeViolatingPaths).toContain("package.json");
  });

  it("flags research route touching README.md", () => {
    const result = evaluateArtifactReceipt({
      ...verifiedInput(),
      route: "research",
      nodeOwnsPaths: [],
      declaredFiles: [{ path: "README.md", sha256: ACTIVE_SHA }],
      observedDiskFiles: [{ path: "README.md", exists: true, sha256: ACTIVE_SHA }],
      modifiedRepoPaths: ["README.md"],
    });
    expect(result.receiptStatus).toBe("scope_violation");
  });

  it("flags non-owned paths and outsideWorkspace files", () => {
    const nonOwned = evaluateArtifactReceipt({
      ...verifiedInput(),
      modifiedRepoPaths: ["src/other.ts"],
      declaredFiles: [{ path: "src/other.ts", sha256: ACTIVE_SHA }],
      observedDiskFiles: [{ path: "src/other.ts", exists: true, sha256: ACTIVE_SHA }],
    });
    expect(nonOwned.receiptStatus).toBe("scope_violation");
    const outside = evaluateArtifactReceipt({
      ...verifiedInput(),
      observedDiskFiles: [
        { path: "src/a/file.ts", exists: true, sha256: ACTIVE_SHA },
        { path: "etc/passwd", exists: true, sha256: ACTIVE_SHA, outsideWorkspace: true },
      ],
    });
    expect(outside.receiptStatus).toBe("scope_violation");
  });
});

describe("evaluateArtifactReceipt missing and hash_mismatch", () => {
  it("reports missing when declared file is absent on disk", () => {
    const existsFalse = evaluateArtifactReceipt({
      ...verifiedInput(),
      observedDiskFiles: [{ path: "src/a/file.ts", exists: false, sha256: null }],
    });
    expect(existsFalse.receiptStatus).toBe("missing");
    expect(existsFalse.missingPaths).toEqual(["src/a/file.ts"]);
    const absent = evaluateArtifactReceipt({ ...verifiedInput(), observedDiskFiles: [] });
    expect(absent.receiptStatus).toBe("missing");
  });

  it("reports hash_mismatch on digest difference", () => {
    const result = evaluateArtifactReceipt({
      ...verifiedInput(),
      observedDiskFiles: [{ path: "src/a/file.ts", exists: true, sha256: OTHER_SHA }],
    });
    expect(result.receiptStatus).toBe("hash_mismatch");
    expect(result.mismatchedPaths).toEqual(["src/a/file.ts"]);
  });
});

describe("evaluateArtifactReceipt partial", () => {
  it("holds partial on external-only not_run", () => {
    const result = evaluateArtifactReceipt({
      ...verifiedInput(),
      checks: [
        { checkId: "t1", command: "npm test", required: true, outcome: "measured_zero" },
        { checkId: "sandbox", command: "device-test", required: false, externalOnly: true, outcome: "not_run" },
      ],
    });
    expect(result.receiptStatus).toBe("partial");
    expect(result.canCloseFile).toBe(false);
  });

  it("holds partial on required not_run, absent, failed and non-zero exit", () => {
    for (const outcome of ["not_run", "absent", "failed"] as const) {
      const result = evaluateArtifactReceipt({
        ...verifiedInput(),
        checks: [{ checkId: "t1", command: "npm test", required: true, outcome }],
      });
      expect(result.receiptStatus).toBe("partial");
      expect(result.canCloseFile).toBe(false);
    }
    const badExit = evaluateArtifactReceipt({
      ...verifiedInput(),
      checks: [{ checkId: "t1", command: "npm test", required: true, outcome: "measured_zero", exitCode: 1 }],
    });
    expect(badExit.receiptStatus).toBe("partial");
    expect(badExit.canCloseFile).toBe(false);
  });

  it("holds partial on contract sha mismatch", () => {
    const result = evaluateArtifactReceipt({
      ...verifiedInput(),
      receiptContractRef: { version: 1, sha: OTHER_SHA },
    });
    expect(result.receiptStatus).toBe("partial");
    expect(result.blockingReasons).toContain("contract_sha_mismatch");
  });
});

describe("evaluateClaimLedger", () => {
  it("passes measured and checked claims with verified evidence", () => {
    const receipt = verifiedReceipt();
    const result = evaluateClaimLedger(
      [
        { claimId: "c1", statement: "covered", classification: "measured", requiredInvariant: true, evidenceRef: "src/a/file.ts" },
        { claimId: "c2", statement: "tested", classification: "checked", requiredInvariant: true, evidenceRef: "check:t1" },
      ],
      receipt,
    );
    expect(result.canCloseFile).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.unprovenClaimIds).toEqual([]);
  });

  it("promotes inferred with evidence but blocks without evidence", () => {
    const receipt = verifiedReceipt();
    const promoted = evaluateClaimLedger(
      [{ claimId: "c1", statement: "s", classification: "inferred", requiredInvariant: true, evidenceRef: "src/a/file.ts" }],
      receipt,
    );
    expect(promoted.canCloseFile).toBe(true);
    expect(promoted.claims[0]?.effectiveClassification).toBe("checked");
    const blocked = evaluateClaimLedger(
      [{ claimId: "c1", statement: "s", classification: "inferred", requiredInvariant: true }],
      receipt,
    );
    expect(blocked.canCloseFile).toBe(false);
    expect(blocked.blockingReasons).toContain("claim_unproven");
    expect(blocked.unprovenClaimIds).toEqual(["c1"]);
  });

  it("always blocks assumed required invariants", () => {
    const receipt = verifiedReceipt();
    const result = evaluateClaimLedger(
      [
        {
          claimId: "c1",
          statement: "guess",
          classification: "assumed",
          requiredInvariant: true,
          evidenceRef: "src/a/file.ts",
        },
      ],
      receipt,
    );
    expect(result.canCloseFile).toBe(false);
    expect(result.claims[0]?.effectiveClassification).toBe("assumed");
    expect(result.blockingReasons).toContain("claim_unproven");
  });

  it("downgrades measured without evidence to inferred", () => {
    const receipt = verifiedReceipt();
    const result = evaluateClaimLedger(
      [{ claimId: "c1", statement: "s", classification: "measured", requiredInvariant: true, evidenceRef: "missing.ts" }],
      receipt,
    );
    expect(result.claims[0]?.effectiveClassification).toBe("inferred");
    expect(result.canCloseFile).toBe(false);
  });

  it("never clears a failed receipt", () => {
    const failed: ArtifactReceiptEvaluation = {
      ...verifiedReceipt(),
      receiptStatus: "partial",
      canCloseFile: false,
      blockingReasons: ["required_check_not_run:t1"],
    };
    const result = evaluateClaimLedger(
      [{ claimId: "c1", statement: "s", classification: "measured", requiredInvariant: false, evidenceRef: "src/a/file.ts" }],
      failed,
    );
    expect(result.canCloseFile).toBe(false);
    expect(result.blockingReasons).toContain("required_check_not_run:t1");
  });
});

describe("shared logger", () => {
  it("resolves level with GRAPH_ORCHESTRATOR_LOG_LEVEL first", () => {
    expect(resolveLogLevel({ GRAPH_ORCHESTRATOR_LOG_LEVEL: "warn", LOG_LEVEL: "debug" })).toBe("warn");
    expect(resolveLogLevel({ LOG_LEVEL: "error" })).toBe("error");
    expect(resolveLogLevel({ NODE_ENV: "production" })).toBe("info");
    expect(resolveLogLevel({})).toBe("debug");
    expect(resolveLogLevel({ NODE_ENV: "test" })).toBe("debug");
  });

  it("suppresses below-level entries via custom sink", () => {
    const seen: LogEntry[] = [];
    const logger = createLogger("Scope", {
      level: "warn",
      sink: (entry) => {
        seen.push(entry);
      },
    });
    logger.debug("m", "detailed");
    logger.info("m", "info");
    logger.warn("m", "careful");
    logger.error("m", "broken");
    expect(seen.map((e) => e.level)).toEqual(["warn", "error"]);
  });

  it("redacts secrets deeply including arrays, circular refs and errors", () => {
    const circular: Record<string, unknown> = { name: "loop" };
    circular["self"] = circular;
    const redacted = redactSensitiveValue({
      apiKey: "secret-1",
      secretToken: "secret-2",
      nested: { password: "secret-3", ok: "visible" },
      authorization: "Bearer secret-4",
      items: [{ apiKey: "secret-5" }],
      circular,
      failure: Object.assign(new Error("boom"), { apiKey: "secret-6" }),
    }) as Record<string, unknown>;
    expect(redacted["apiKey"]).toBe("[REDACTED]");
    expect(redacted["secretToken"]).toBe("[REDACTED]");
    expect(redacted["authorization"]).toBe("[REDACTED]");
    expect((redacted["nested"] as Record<string, unknown>)["password"]).toBe("[REDACTED]");
    expect((redacted["nested"] as Record<string, unknown>)["ok"]).toBe("visible");
    expect(((redacted["items"] as Array<Record<string, unknown>>)[0] as Record<string, unknown>)["apiKey"]).toBe(
      "[REDACTED]",
    );
    expect((redacted["circular"] as Record<string, unknown>)["self"]).toBe("[Circular]");
    expect((redacted["failure"] as Record<string, unknown>)["apiKey"]).toBe("[REDACTED]");
    const lines: string[] = [];
    const logger = createLogger("Scope", {
      level: "debug",
      sink: (_entry, line) => {
        lines.push(line);
      },
    });
    logger.info("method", "message", { apiKey: "secret-1" });
    expect(lines[0]).toContain("[REDACTED]");
    expect(lines[0]).not.toContain("secret-1");
  });
});
