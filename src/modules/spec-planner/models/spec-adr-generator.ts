import { createHash } from "node:crypto";
import {
  containsInlineSecretArgv,
  findInlineSecretInUnknown,
  validateApprovedTddCommand,
} from "./tdd-fail-first";
import type {
  AdrRef,
  ChairmanScopeTiers,
  ScopeTier,
  ValidationPromise,
} from "@/src/contracts/spec-schemas";

export interface SpecGateG2Validation {
  passed: boolean;
  errors: string[];
}

export interface ValidateSpecGateG2Params {
  runId: string;
  scopeTier: ScopeTier;
  synthesis: ChairmanScopeTiers;
  title?: string;
  summary?: string;
  discoveryBriefRef?: string;
  validationContract?: readonly ValidationPromise[];
  adrs?: readonly AdrRef[];
}

export interface RenderSpecMarkdownParams {
  runId: string;
  title: string;
  scopeTier: ScopeTier;
  synthesis: ChairmanScopeTiers;
  generatedAtIso: string;
}

export interface RenderAdrMarkdownParams {
  adr: AdrRef;
  runId: string;
  generatedAtIso: string;
  projectScope?: string;
}

export interface ComputeCanonicalSpecSha256Params {
  specMarkdown: string;
  validationContract: readonly ValidationPromise[];
  adrRefs: readonly AdrRef[];
}

type SpecDomain = "data" | "api" | "behavior" | "ui" | "general";

const SPEC_DOMAIN_ORDER: readonly SpecDomain[] = ["data", "api", "behavior", "ui", "general"];

function pushUniqueError(errors: string[], error: string): void {
  if (!errors.includes(error)) {
    errors.push(error);
  }
}

function isBlank(value: string): boolean {
  return value.trim() === "";
}

function isSubsetOf(childIds: readonly string[], parentIds: readonly string[]): boolean {
  const parentSet = new Set(parentIds);
  return childIds.every(id => parentSet.has(id));
}

function scopeTierLabel(scopeTier: ScopeTier): string {
  if (scopeTier === "S1_MVP") {
    return "s1Mvp";
  }
  if (scopeTier === "S2_V1") {
    return "s2V1";
  }
  return "s3FullDod";
}

export function validateSpecGateG2(params: ValidateSpecGateG2Params): SpecGateG2Validation {
  const errors: string[] = [];
  const { synthesis } = params;

  if (isBlank(params.runId)) {
    pushUniqueError(errors, "empty_run_id");
  }

  const secretScannedInputs = [
    ["validationContract", synthesis.validationContract],
    ["validationContract", params.validationContract],
    ["adrs", synthesis.adrRefs],
    ["adrs", params.adrs],
    ["title", params.title],
    ["summary", params.summary],
    ["discoveryBriefRef", params.discoveryBriefRef],
    ["scopeTier", params.scopeTier],
    ["tierSummaries", [synthesis.s1Mvp.summary, synthesis.s2V1.summary, synthesis.s3FullDod.summary]],
    ["noGos", synthesis.noGos],
  ] as const;
  for (const [fieldName, value] of secretScannedInputs) {
    if (findInlineSecretInUnknown(value) !== null) {
      pushUniqueError(errors, "inline_secret_in_g2_input:" + fieldName);
    }
  }

  if (synthesis.validationContract.length === 0) {
    pushUniqueError(errors, "empty_validation_contract");
  }

  if (synthesis.noGos.length === 0) {
    pushUniqueError(errors, "empty_no_gos");
  }

  const contractIds = new Set<string>();
  const duplicateIds = new Set<string>();
  synthesis.validationContract.forEach((promise, index) => {
    const promiseRef = isBlank(promise.promiseId) ? "index_" + String(index) : promise.promiseId;
    if (isBlank(promise.promiseId)) {
      pushUniqueError(errors, "empty_promise_id:" + String(index));
    }
    if (isBlank(promise.earsOrGwt)) {
      pushUniqueError(errors, "empty_ears_or_gwt:" + promiseRef);
    }
    if (isBlank(promise.checkCommand)) {
      pushUniqueError(errors, "empty_check_command:" + promiseRef);
    }
    if (
      promise.checkArgv.length === 0 ||
      promise.checkArgv.some(argument => isBlank(argument))
    ) {
      pushUniqueError(errors, "empty_check_argv:" + promiseRef);
    }
    if (containsInlineSecretArgv([promise.checkCommand, ...promise.checkArgv]) !== null) {
      pushUniqueError(errors, "inline_secret_in_validation_contract: " + promise.promiseId);
    } else if (
      promise.checkArgv.length > 0 &&
      !promise.checkArgv.some(argument => isBlank(argument))
    ) {
      const approved = validateApprovedTddCommand([promise.checkCommand, ...promise.checkArgv]);
      if (!approved.ok) {
        pushUniqueError(errors, "invalid_tdd_command:" + promiseRef + ":" + approved.reason);
      }
    }

    if (!isBlank(promise.promiseId)) {
      if (contractIds.has(promise.promiseId)) {
        duplicateIds.add(promise.promiseId);
      } else {
        contractIds.add(promise.promiseId);
      }
    }
  });
  for (const promiseId of [...duplicateIds].sort()) {
    pushUniqueError(errors, "duplicate_promise_id:" + promiseId);
  }

  const tiers = [
    ["s1Mvp", synthesis.s1Mvp],
    ["s2V1", synthesis.s2V1],
    ["s3FullDod", synthesis.s3FullDod],
  ] as const;
  for (const [tierName, tier] of tiers) {
    for (const promiseId of tier.promiseIds) {
      if (!contractIds.has(promiseId)) {
        pushUniqueError(errors, "unknown_tier_promise_id:" + tierName + ":" + promiseId);
      }
    }
  }

  if (!isSubsetOf(synthesis.s1Mvp.promiseIds, synthesis.s2V1.promiseIds)) {
    pushUniqueError(errors, "scope_ladder_subset_violation:s1Mvp_not_subset_s2V1");
  }
  if (!isSubsetOf(synthesis.s2V1.promiseIds, synthesis.s3FullDod.promiseIds)) {
    pushUniqueError(errors, "scope_ladder_subset_violation:s2V1_not_subset_s3FullDod");
  }

  const s3Ids = new Set(synthesis.s3FullDod.promiseIds);
  for (const promiseId of [...contractIds].sort()) {
    if (!s3Ids.has(promiseId)) {
      pushUniqueError(errors, "scope_ladder_missing_contract_promise:s3FullDod:" + promiseId);
    }
  }

  const selectedTier = params.scopeTier === "S1_MVP"
    ? synthesis.s1Mvp
    : params.scopeTier === "S2_V1"
      ? synthesis.s2V1
      : synthesis.s3FullDod;
  if (selectedTier.promiseIds.length === 0) {
    pushUniqueError(errors, "empty_selected_scope_tier:" + scopeTierLabel(params.scopeTier));
  }

  return {
    passed: errors.length === 0,
    errors,
  };
}

function normalizeLf(value: string): string {
  return value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function inlineText(value: string): string {
  return normalizeLf(value).replace(/\s+/g, " ").trim();
}

function inlineCode(value: string): string {
  return "`" + inlineText(value).replace(/`/g, "'") + "`";
}

function renderPromiseIdList(promiseIds: readonly string[]): string {
  if (promiseIds.length === 0) {
    return "none";
  }
  return promiseIds.map(inlineCode).join(", ");
}

function renderScopeTierBlock(
  heading: string,
  tier: ChairmanScopeTiers["s1Mvp"],
  selected: boolean,
): string {
  return [
    "### " + heading + (selected ? " (selected)" : ""),
    "",
    "- Summary: " + inlineText(tier.summary),
    "- Appetite: " + String(tier.appetiteTurns) + " turns",
    "- Promise IDs: " + renderPromiseIdList(tier.promiseIds),
  ].join("\n");
}

function inferSpecDomain(promise: ValidationPromise): SpecDomain {
  const promiseId = promise.promiseId.trim().toLowerCase();
  if (/^(data|db|database|schema|migration)(?:[-_:/.]|$)/.test(promiseId)) {
    return "data";
  }
  if (/^(api|rpc|endpoint|contract)(?:[-_:/.]|$)/.test(promiseId)) {
    return "api";
  }
  if (/^(behavior|behaviour|workflow|user)(?:[-_:/.]|$)/.test(promiseId)) {
    return "behavior";
  }
  if (/^(ui|ux|visual|screen|frontend)(?:[-_:/.]|$)/.test(promiseId)) {
    return "ui";
  }
  return "general";
}

function specDomainHeading(domain: SpecDomain): string {
  if (domain === "api") {
    return "API";
  }
  if (domain === "ui") {
    return "UI";
  }
  return domain.charAt(0).toUpperCase() + domain.slice(1);
}

function renderValidationPromise(promise: ValidationPromise): string {
  const commandParts = [promise.checkCommand, ...promise.checkArgv].map(inlineCode).join(" ");
  return [
    "- " + inlineCode(promise.promiseId) + " — " + inlineText(promise.earsOrGwt),
    "  - Check: " + commandParts,
    "  - Must fail before work: " + (promise.mustFailBeforeWork ? "yes" : "no"),
    "  - Risk: " + inlineCode(promise.riskTag),
  ].join("\n");
}

function renderValidationContract(promises: readonly ValidationPromise[]): string {
  if (promises.length === 0) {
    return "_No validation promises declared._";
  }

  const grouped = new Map<SpecDomain, ValidationPromise[]>();
  for (const domain of SPEC_DOMAIN_ORDER) {
    grouped.set(domain, []);
  }
  for (const promise of promises) {
    const domain = inferSpecDomain(promise);
    const bucket = grouped.get(domain);
    if (bucket !== undefined) {
      bucket.push(promise);
    }
  }

  return SPEC_DOMAIN_ORDER
    .map(domain => {
      const bucket = grouped.get(domain) ?? [];
      if (bucket.length === 0) {
        return null;
      }
      return [
        "### " + specDomainHeading(domain),
        "",
        bucket.map(renderValidationPromise).join("\n\n"),
      ].join("\n");
    })
    .filter((section): section is string => section !== null)
    .join("\n\n");
}

export function renderSpecMarkdown(params: RenderSpecMarkdownParams): string {
  const { synthesis } = params;
  const noGos = synthesis.noGos.length === 0
    ? "_No non-goals declared._"
    : synthesis.noGos.map(noGo => "- " + inlineText(noGo)).join("\n");
  const adrReferences = synthesis.adrRefs.length === 0
    ? "_No architecture decision references declared._"
    : synthesis.adrRefs.map(adr => [
      "- " + inlineCode(adr.adrId) + " — " + inlineText(adr.title),
      "  - Decision: " + inlineText(adr.decision),
    ].join("\n")).join("\n");

  return normalizeLf([
    "# Executable Specification",
    "",
    "- Run ID: " + inlineCode(params.runId),
    "- Title: " + inlineText(params.title),
    "- Selected scope tier: " + inlineCode(params.scopeTier),
    "- Generated at: " + inlineCode(params.generatedAtIso),
    "",
    "## Scope Ladder (S1 MVP / S2 V1 / S3 Full DoD)",
    "",
    renderScopeTierBlock("S1 MVP", synthesis.s1Mvp, params.scopeTier === "S1_MVP"),
    "",
    renderScopeTierBlock("S2 V1", synthesis.s2V1, params.scopeTier === "S2_V1"),
    "",
    renderScopeTierBlock("S3 Full DoD", synthesis.s3FullDod, params.scopeTier === "S3_FULL"),
    "",
    "## Non-Goals (No-Gos)",
    "",
    noGos,
    "",
    "## Validation Contract (EARS / GWT)",
    "",
    renderValidationContract(synthesis.validationContract),
    "",
    "## Architecture Decision References",
    "",
    adrReferences,
    "",
  ].join("\n"));
}

function serializeYamlString(value: string): string {
  return JSON.stringify(value) ?? "\"\"";
}

function renderAdrWikiFrontmatter(params: RenderAdrMarkdownParams): string {
  const projectScope = params.projectScope ?? "run:" + params.runId;
  return [
    "---",
    "canonical_id: " + serializeYamlString(params.adr.adrId),
    "title: " + serializeYamlString(params.adr.title),
    "entity_type: \"adr\"",
    "scope_paths:",
    "  - \".orchestrator/wiki/adrs\"",
    "supersedes: null",
    "source_run: " + serializeYamlString(params.runId),
    "fetched_at: " + serializeYamlString(params.generatedAtIso),
    "project_scope: " + serializeYamlString(projectScope),
    "author_kind: \"synthesizer\"",
    "raw_trace_ptr: " + serializeYamlString("run://" + params.runId + "/g2/adr/" + params.adr.adrId),
    "version: 1",
    "invalidation_rule:",
    "  git_blob_shas: {}",
    "  max_age_days: 1",
    "---",
  ].join("\n");
}

export function renderAdrMarkdown(params: RenderAdrMarkdownParams): string {
  const rejectedAlternatives = params.adr.rejectedAlternatives.length === 0
    ? "_None declared._"
    : params.adr.rejectedAlternatives.map(alternative => "- " + inlineText(alternative)).join("\n");

  const body = normalizeLf([
    "# " + inlineText(params.adr.adrId) + ": " + inlineText(params.adr.title),
    "",
    "## Status",
    "",
    "- Status: accepted",
    "",
    "## Context",
    "",
    "This decision was synthesized for run " + inlineCode(params.runId) + " during G2 executable specification generation.",
    "",
    "- Generated at: " + inlineCode(params.generatedAtIso),
    "",
    "## Decision",
    "",
    inlineText(params.adr.decision),
    "",
    "## Rejected Alternatives",
    "",
    rejectedAlternatives,
    "",
  ].join("\n"));
  return renderAdrWikiFrontmatter(params) + "\n" + body;
}

function canonicalJsonStringify(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  const kind = typeof value;
  if (kind === "string") {
    return JSON.stringify(value) ?? '""';
  }
  if (kind === "number") {
    if (!Number.isFinite(value as number)) {
      return "null";
    }
    return JSON.stringify(value) ?? "null";
  }
  if (kind === "boolean") {
    return value === true ? "true" : "false";
  }
  if (Array.isArray(value)) {
    return "[" + value.map(item => canonicalJsonStringify(item)).join(",") + "]";
  }
  if (kind === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter(key => record[key] !== undefined && typeof record[key] !== "function")
      .sort();
    const parts = keys.map(key => {
      const encodedKey = JSON.stringify(key) ?? '"' + key + '"';
      return encodedKey + ":" + canonicalJsonStringify(record[key]);
    });
    return "{" + parts.join(",") + "}";
  }
  return "null";
}

export function computeCanonicalSpecSha256(
  params: ComputeCanonicalSpecSha256Params,
): string {
  const canonicalContract = canonicalJsonStringify({
    adrRefs: params.adrRefs,
    validationContract: params.validationContract,
  });
  return createHash("sha256")
    .update(canonicalContract, "utf8")
    .update("\n", "utf8")
    .update(normalizeLf(params.specMarkdown), "utf8")
    .digest("hex");
}
