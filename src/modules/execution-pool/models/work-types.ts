import type {
  HandoffPipelineRecord,
  HandoffRouteKind,
  HandoffWaveTask,
  HandoffWorkType,
} from "@/src/contracts/handoff-schemas";

export interface WorkTypeProfile {
  workerModelRole: string;
  criticModelRoles: readonly string[];
  recommendedSkills: readonly string[];
  requiresStage0Build: boolean;
}

export const WORK_TYPE_PROFILES: Readonly<Record<HandoffWorkType, WorkTypeProfile>> = {
  backend: {
    workerModelRole: "code-worker",
    criticModelRoles: ["spec-critic", "code-critic", "security-critic"],
    recommendedSkills: ["ast-grep-outline", "ci-testing"],
    requiresStage0Build: true,
  },
  "frontend-design": {
    workerModelRole: "frontend-worker",
    criticModelRoles: ["spec-critic", "code-critic", "visual-critic"],
    recommendedSkills: ["modern-web-guidance", "ui-review"],
    requiresStage0Build: true,
  },
  "content-post": {
    workerModelRole: "content-writer",
    criticModelRoles: ["content-editor"],
    recommendedSkills: ["writing-in-style", "ru-text"],
    requiresStage0Build: false,
  },
  "marketing-ads": {
    workerModelRole: "marketing-strategist",
    criticModelRoles: ["spec-critic", "content-editor"],
    recommendedSkills: ["google", "writing-in-style", "ru-text"],
    requiresStage0Build: false,
  },
  "research-docs": {
    workerModelRole: "pm-readonly",
    criticModelRoles: ["spec-critic"],
    recommendedSkills: ["ast-grep-outline"],
    requiresStage0Build: false,
  },
};

export function resolveWorkerModelRoleForWorkType(workType: HandoffWorkType): string {
  return WORK_TYPE_PROFILES[workType].workerModelRole;
}

export function resolveCriticModelRolesForPipeline(
  routeKind: HandoffRouteKind,
  workType: HandoffWorkType,
): string[] {
  if (routeKind === "feature") {
    return [...WORK_TYPE_PROFILES[workType].criticModelRoles];
  }
  if (routeKind === "fix") {
    return workType === "frontend-design"
      ? ["code-critic", "visual-critic"]
      : ["code-critic", "spec-critic"];
  }
  if (routeKind === "docs") {
    return workType === "marketing-ads"
      ? ["spec-critic", "content-editor"]
      : ["spec-critic"];
  }
  return [];
}

export function effectiveWorkType(
  pipeline: HandoffPipelineRecord,
  task?: HandoffWaveTask,
): HandoffWorkType {
  return task?.workType ?? pipeline.workType ?? "backend";
}
