import { resolveRuntimeMode, type RuntimeMode, type VkCapabilityFlags } from "./capabilities";

export type OrchestratorRole =
  | "pm-readonly"
  | "research-readonly"
  | "docs-writer"
  | "code-worker"
  | "critic";

export type PolicyEnforcementMode = "vk-enforced" | "stock-advisory";

export interface VkLaunchTuning {
  quietChild: boolean;
  role: OrchestratorRole;
}

export interface RequiredSessionPolicy {
  role: OrchestratorRole;
  readOnly: boolean;
  allowCodeEdits: boolean;
  allowRepoWrites: boolean;
  disallowedTools: readonly string[];
  instructions: string;
  quietChild: boolean;
}

export interface RolePolicyProfile {
  readOnly: boolean;
  allowCodeEdits: boolean;
  allowRepoWrites: boolean;
  disallowedTools: readonly string[];
  quietChild: boolean;
  instructions: string;
  launchTuning: VkLaunchTuning;
}

export const ROLE_POLICY_PROFILES: Readonly<Record<OrchestratorRole, RolePolicyProfile>> = {
  "pm-readonly": {
    readOnly: true,
    allowCodeEdits: false,
    allowRepoWrites: false,
    disallowedTools: ["Write", "Edit", "MultiEdit", "Bash", "NotebookEdit"],
    quietChild: false,
    instructions:
      "Read-only coordinator. Inspect state and delegate work. Do not edit files, run commands that change anything, or write to any repository.",
    launchTuning: { quietChild: false, role: "pm-readonly" },
  },
  "research-readonly": {
    readOnly: true,
    allowCodeEdits: false,
    allowRepoWrites: false,
    disallowedTools: ["Write", "Edit", "MultiEdit", "Bash", "NotebookEdit"],
    quietChild: false,
    instructions:
      "Read-only research scout. Gather evidence from code, docs, and history. Do not create, edit, or delete files and do not run mutating commands.",
    launchTuning: { quietChild: false, role: "research-readonly" },
  },
  "docs-writer": {
    readOnly: false,
    allowCodeEdits: false,
    allowRepoWrites: true,
    disallowedTools: ["Bash", "NotebookEdit"],
    quietChild: false,
    instructions:
      "Documentation writer. Edit Markdown and documentation paths only (README, CHANGELOG, docs, wiki). Do not edit source code and use shell commands only to read.",
    launchTuning: { quietChild: false, role: "docs-writer" },
  },
  "code-worker": {
    readOnly: false,
    allowCodeEdits: true,
    allowRepoWrites: true,
    disallowedTools: [],
    quietChild: true,
    instructions:
      "Code worker. Implement the assigned slice with tests. Keep changes inside the assigned paths and receipts.",
    launchTuning: { quietChild: true, role: "code-worker" },
  },
  critic: {
    readOnly: true,
    allowCodeEdits: false,
    allowRepoWrites: false,
    disallowedTools: ["Write", "Edit", "MultiEdit", "Bash", "NotebookEdit"],
    quietChild: true,
    instructions:
      "Cold read-only reviewer. Verify claims against evidence and receipts. Do not edit files and do not run commands that change anything.",
    launchTuning: { quietChild: true, role: "critic" },
  },
};

export interface RoleSessionPolicyDiagnostics {
  role: OrchestratorRole;
  runtimeMode: RuntimeMode;
  policyEnforcement: PolicyEnforcementMode;
  disallowedTools: readonly string[];
  detectedFlags: string[];
}

export interface RoleSessionPolicy {
  role: OrchestratorRole;
  runtimeMode: RuntimeMode;
  policyEnforcement: PolicyEnforcementMode;
  requiredSessionPolicy: RequiredSessionPolicy | undefined;
  launchTuning: VkLaunchTuning;
  quietChild: boolean;
  fallbackInstructions: string;
  fallbackToolFilter: readonly string[];
  diagnostics: RoleSessionPolicyDiagnostics;
}

export interface BuildRoleSessionPolicyOptions {
  instructionsOverride?: string;
  extraDisallowedTools?: readonly string[];
}

function detectedFlagNames(capabilities: VkCapabilityFlags): string[] {
  const names: string[] = [];
  for (const key of Object.keys(capabilities) as Array<keyof VkCapabilityFlags>) {
    if (capabilities[key]) {
      names.push(key);
    }
  }
  return names;
}

export function buildRoleSessionPolicy(
  role: OrchestratorRole,
  capabilities: VkCapabilityFlags,
  options?: BuildRoleSessionPolicyOptions,
): RoleSessionPolicy {
  const profile = ROLE_POLICY_PROFILES[role];
  const runtimeMode = resolveRuntimeMode(capabilities);
  const policyEnforcement: PolicyEnforcementMode =
    runtimeMode === "vk-fork-0.52" && capabilities.requiredSessionPolicy
      ? "vk-enforced"
      : "stock-advisory";
  const extra = options?.extraDisallowedTools ?? [];
  const disallowedTools: readonly string[] = [...profile.disallowedTools, ...extra];
  const fallbackInstructions = options?.instructionsOverride ?? profile.instructions;
  const launchTuning: VkLaunchTuning = {
    quietChild: profile.quietChild,
    role,
  };
  const requiredSessionPolicy: RequiredSessionPolicy | undefined =
    policyEnforcement === "vk-enforced"
      ? {
          role,
          readOnly: profile.readOnly,
          allowCodeEdits: profile.allowCodeEdits,
          allowRepoWrites: profile.allowRepoWrites,
          disallowedTools,
          instructions: fallbackInstructions,
          quietChild: profile.quietChild,
        }
      : undefined;
  return {
    role,
    runtimeMode,
    policyEnforcement,
    requiredSessionPolicy,
    launchTuning,
    quietChild: profile.quietChild,
    fallbackInstructions,
    fallbackToolFilter: disallowedTools,
    diagnostics: {
      role,
      runtimeMode,
      policyEnforcement,
      disallowedTools,
      detectedFlags: detectedFlagNames(capabilities),
    },
  };
}

export interface BuildRoleSpawnOptionsParams {
  role: OrchestratorRole;
  capabilities: VkCapabilityFlags;
  title: string;
  prompt: string;
  threadKey: string;
  environmentId?: string;
  projectId?: string;
  extraMetadata?: Record<string, unknown>;
}

export type VkEnforcedSpawnOptions = {
  title: string;
  prompt: string;
  threadKey: string;
  environmentId?: string;
  projectId?: string;
  metadata: Record<string, unknown>;
  experimental_vkRequiredSessionPolicy: RequiredSessionPolicy;
  experimental_vkQuietChild: boolean;
  experimental_vkLaunchTuning: VkLaunchTuning;
};

export type StockSpawnOptions = {
  title: string;
  prompt: string;
  threadKey: string;
  environmentId?: string;
  projectId?: string;
  metadata: Record<string, unknown>;
};

export interface RoleSpawnDiagnostics {
  role: OrchestratorRole;
  runtimeMode: RuntimeMode;
  policyEnforcement: PolicyEnforcementMode;
  detectedFlags: string[];
}

export interface RoleSpawnResult {
  policyEnforcement: PolicyEnforcementMode;
  spawnOptions: VkEnforcedSpawnOptions | StockSpawnOptions;
  diagnostics: RoleSpawnDiagnostics;
}

function sanitizedExtraMetadata(extra: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!extra) {
    return {};
  }
  const clean: Record<string, unknown> = {};
  for (const key of Object.keys(extra)) {
    if (key.startsWith("experimental_vk")) {
      continue;
    }
    clean[key] = extra[key];
  }
  return clean;
}

export function buildRoleSpawnOptions(params: BuildRoleSpawnOptionsParams): RoleSpawnResult {
  const policy = buildRoleSessionPolicy(params.role, params.capabilities);
  const diagnostics: RoleSpawnDiagnostics = {
    role: params.role,
    runtimeMode: policy.runtimeMode,
    policyEnforcement: policy.policyEnforcement,
    detectedFlags: policy.diagnostics.detectedFlags,
  };
  if (policy.policyEnforcement === "vk-enforced" && policy.requiredSessionPolicy) {
    const spawnOptions: VkEnforcedSpawnOptions = {
      title: params.title,
      prompt: params.prompt,
      threadKey: params.threadKey,
      metadata: {
        ...sanitizedExtraMetadata(params.extraMetadata),
        role: params.role,
        policyEnforcement: policy.policyEnforcement,
      },
      experimental_vkRequiredSessionPolicy: policy.requiredSessionPolicy,
      experimental_vkQuietChild: policy.quietChild,
      experimental_vkLaunchTuning: policy.launchTuning,
    };
    if (params.environmentId !== undefined) {
      spawnOptions.environmentId = params.environmentId;
    }
    if (params.projectId !== undefined) {
      spawnOptions.projectId = params.projectId;
    }
    return { policyEnforcement: policy.policyEnforcement, spawnOptions, diagnostics };
  }
  const spawnOptions: StockSpawnOptions = {
    title: params.title,
    prompt: params.prompt,
    threadKey: params.threadKey,
    metadata: {
      ...sanitizedExtraMetadata(params.extraMetadata),
      role: params.role,
      policyEnforcement: policy.policyEnforcement,
      fallbackInstructions: policy.fallbackInstructions,
      fallbackToolFilter: policy.fallbackToolFilter,
    },
  };
  if (params.environmentId !== undefined) {
    spawnOptions.environmentId = params.environmentId;
  }
  if (params.projectId !== undefined) {
    spawnOptions.projectId = params.projectId;
  }
  return { policyEnforcement: policy.policyEnforcement, spawnOptions, diagnostics };
}
