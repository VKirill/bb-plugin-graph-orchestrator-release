export interface ProjectLocalSkillSpec {
  skillId: string;
  stack: string;
  relPath: string;
  title: string;
  content: string;
}

export interface ProjectSkillSecurityCheck {
  safe: boolean;
  reasons: string[];
}

interface StackSkillTemplate {
  skillId: string;
  title: string;
  description: string;
  guidelines: readonly string[];
  checks: readonly string[];
}

const STACK_SKILL_CATALOG: Readonly<Record<string, StackSkillTemplate>> = {
  nuxt: {
    skillId: "project-nuxt-vue",
    title: "Project Nuxt & Vue Conventions",
    description: "Project-local Nuxt/Vue architecture, SSR hydration safety, composables, and responsive UI standards.",
    guidelines: [
      "Keep Vue components thin; move API calls and state orchestration into composables or server routes.",
      "Preserve SSR hydration consistency: avoid non-deterministic Date.now()/Math.random() during initial template render.",
      "Verify desktop and 390px mobile viewports for overflow, clipping, and touch targets before closing UI slices.",
    ],
    checks: ["npm run typecheck", "npm run lint", "npm test"],
  },
  nextjs: {
    skillId: "project-nextjs-react",
    title: "Project Next.js & React Conventions",
    description: "Project-local Next.js App Router boundaries, Server/Client Component separation, and safe state updates.",
    guidelines: [
      "Keep Server Components default and mark only interactive leaves with 'use client'.",
      "Validate all route handler inputs with schemas and never leak server-only secrets to client bundles.",
      "Check desktop and mobile layouts plus loading/error states for every user-facing route.",
    ],
    checks: ["npm run typecheck", "npm run lint", "npm test"],
  },
  fastify: {
    skillId: "project-fastify-api",
    title: "Project Fastify API Conventions",
    description: "Project-local Fastify route validation, structured error handling, and repository isolation.",
    guidelines: [
      "Keep route handlers thin: parse inputs with strict schemas and delegate business logic to services.",
      "Never swallow exceptions silently; map domain errors to explicit HTTP status codes and structured logs.",
      "Add regression tests covering invalid payloads, auth boundaries, and edge-case responses.",
    ],
    checks: ["npm run typecheck", "npm test"],
  },
  typescript: {
    skillId: "project-typescript-strict",
    title: "Project TypeScript & Testing Standards",
    description: "Project-local strict TypeScript typing, module boundaries, and empirical verification discipline.",
    guidelines: [
      "Avoid `any` and unsafe casts; model contracts explicitly with Zod or discriminated unions.",
      "Keep pure domain logic decoupled from filesystem/network/database I/O for fast deterministic unit tests.",
      "Write or update a targeted regression test before marking any bug fix or feature slice complete.",
    ],
    checks: ["npm run typecheck", "npm test"],
  },
  python: {
    skillId: "project-python-backend",
    title: "Project Python Engineering Standards",
    description: "Project-local Python typing, pytest verification, and clean module boundaries.",
    guidelines: [
      "Use explicit type hints, small pure functions, and parameterized queries for database operations.",
      "Keep external I/O behind thin repository adapters so business logic runs deterministically in pytest.",
      "Run pytest and linter checks before closing any change.",
    ],
    checks: ["pytest"],
  },
  vitest: {
    skillId: "project-vitest-testing",
    title: "Project Vitest Testing Conventions",
    description: "Project-local Vitest isolation, temporary workspace hygiene, and deterministic assertions.",
    guidelines: [
      "Clean up temporary directories in finally blocks and never mutate live user profiles or shared state.",
      "Test real behavior and edge cases rather than duplicating implementation details in brittle mocks.",
      "Keep unit tests fast and independent so parallel Vitest workers remain deterministic.",
    ],
    checks: ["npm test"],
  },
  tailwindcss: {
    skillId: "project-responsive-ui",
    title: "Project Responsive UI & CSS Standards",
    description: "Project-local responsive layout rules, mobile viewport discipline, and accessible contrast/focus states.",
    guidelines: [
      "Ensure flex/grid scroll containers set min-height: 0 and explicit overflow boundaries.",
      "Prevent horizontal overflow on 320px-390px screens and keep interactive bars on clean single rows.",
      "Preserve focus-visible outlines and light/dark theme contrast tokens.",
    ],
    checks: ["npm run lint", "npm run build"],
  },
};

const NODE_FALLBACK_SKILL_TEMPLATE: StackSkillTemplate = {
  skillId: "project-node-js",
  title: "Project Node.js & Testing Standards",
  description: "Project-local Node.js module hygiene, strict input validation, and deterministic test verification.",
  guidelines: [
    "Validate boundary inputs explicitly (TypeError/RangeError) and avoid lossy floating-point math for money or exact decimals.",
    "Keep domain logic in pure exported modules separated from CLI/network/filesystem I/O.",
    "Add targeted unit and regression tests for every bug fix and verify exact test command exit codes.",
  ],
  checks: ["npm test"],
};

const FORBIDDEN_SKILL_PATTERNS: readonly { label: string; regex: RegExp }[] = [
  { label: "Remote shell pipe execution", regex: /\b(?:curl|wget)\b[^|\n]*\|\s*(?:sh|bash|zsh)\b/i },
  { label: "Destructive root wipe command", regex: /\brm\s+-rf\s+(?:\/|~|\$HOME)\b/i },
  { label: "Dynamic eval execution", regex: /\beval\s*\(/i },
  { label: "Secret exfiltration instruction", regex: /(?:send|post|upload|exfiltrate)\s+(?:secrets?|api[_\s-]?keys?|\.env)/i },
];

export function validateProjectLocalSkillContent(content: string): ProjectSkillSecurityCheck {
  const reasons: string[] = [];
  if (content.trim().length < 40) {
    reasons.push("Skill content is unexpectedly empty or truncated.");
  }
  for (const rule of FORBIDDEN_SKILL_PATTERNS) {
    if (rule.regex.test(content)) {
      reasons.push(`Blocked unsafe pattern in generated skill: ${rule.label}`);
    }
  }
  return {
    safe: reasons.length === 0,
    reasons,
  };
}

export function recommendProjectLocalSkills(
  detectedStacks: readonly string[],
  existingSkillNames: readonly string[] = [],
  maxSkills = 4,
): ProjectLocalSkillSpec[] {
  const existing = new Set(existingSkillNames.map((name) => name.trim().toLowerCase()));
  const selectedIds = new Set<string>();
  const specs: ProjectLocalSkillSpec[] = [];

  for (const rawStack of detectedStacks) {
    const stack = rawStack.trim().toLowerCase();
    const template = STACK_SKILL_CATALOG[stack];
    if (template === undefined) {
      continue;
    }
    if (existing.has(template.skillId) || selectedIds.has(template.skillId)) {
      continue;
    }
    selectedIds.add(template.skillId);
    const content = [
      "---",
      `name: ${template.skillId}`,
      `description: ${template.description}`,
      "scope: project-local",
      "---",
      "",
      `# ${template.title}`,
      "",
      "> Generated strictly inside this project's `.agents/skills/` folder by Graph Orchestrator so global BB hub skills stay clean.",
      "",
      "## Core Guidelines",
      "",
      ...template.guidelines.map((line) => `- ${line}`),
      "",
      "## Verification Commands",
      "",
      ...template.checks.map((cmd) => `- \`${cmd}\``),
      "",
    ].join("\n");

    const check = validateProjectLocalSkillContent(content);
    if (!check.safe) {
      continue;
    }
    specs.push({
      skillId: template.skillId,
      stack,
      relPath: `.agents/skills/${template.skillId}/SKILL.md`,
      title: template.title,
      content,
    });
    if (specs.length >= maxSkills) {
      break;
    }
  }

  const normalizedStacks = new Set(detectedStacks.map((item) => item.trim().toLowerCase()));
  if (
    specs.length === 0 &&
    normalizedStacks.has("node") &&
    !existing.has(NODE_FALLBACK_SKILL_TEMPLATE.skillId) &&
    maxSkills > 0
  ) {
    const content = [
      "---",
      `name: ${NODE_FALLBACK_SKILL_TEMPLATE.skillId}`,
      `description: ${NODE_FALLBACK_SKILL_TEMPLATE.description}`,
      "scope: project-local",
      "---",
      "",
      `# ${NODE_FALLBACK_SKILL_TEMPLATE.title}`,
      "",
      "> Generated strictly inside this project's `.agents/skills/` folder by Graph Orchestrator so global BB hub skills stay clean.",
      "",
      "## Core Guidelines",
      "",
      ...NODE_FALLBACK_SKILL_TEMPLATE.guidelines.map((line) => `- ${line}`),
      "",
      "## Verification Commands",
      "",
      ...NODE_FALLBACK_SKILL_TEMPLATE.checks.map((cmd) => `- \`${cmd}\``),
      "",
    ].join("\n");
    if (validateProjectLocalSkillContent(content).safe) {
      specs.push({
        skillId: NODE_FALLBACK_SKILL_TEMPLATE.skillId,
        stack: "node",
        relPath: `.agents/skills/${NODE_FALLBACK_SKILL_TEMPLATE.skillId}/SKILL.md`,
        title: NODE_FALLBACK_SKILL_TEMPLATE.title,
        content,
      });
    }
  }

  return specs;
}

export function buildDefaultProjectRulesMarkdown(input: {
  productTitle: string;
  detectedStacks: readonly string[];
  noGos: readonly string[];
  targetArchitecture?: string | null;
}): string {
  const stackLine = input.detectedStacks.length > 0 ? input.detectedStacks.join(", ") : "unspecified";
  const archLine = input.targetArchitecture ?? "preserve existing module boundaries";
  const noGoLines = input.noGos.length > 0
    ? input.noGos.map((item) => `- NEVER: ${item}`)
    : ["- NEVER commit secrets, API keys, or unverified speculative changes."];

  return [
    `# Project Engineering Rules — ${input.productTitle}`,
    "",
    `> Standing project-local rules loaded automatically before every Graph Orchestrator stage.`,
    `> Detected stack: \`${stackLine}\` · Target architecture: \`${archLine}\`.`,
    "",
    "## Standing Boundaries",
    "",
    ...noGoLines,
    "- Keep all system docs (AGENTS.md, .orchestrator/wiki/*, .orchestrator/patches/*, .agents/skills/*, specs, ADRs) and code comments in concise English to minimize token spend; reply to the owner in their configured chat language.",
    "- Always run narrow empirical verification (`typecheck`, `lint`, `test`) and cite exit codes.",
    "- Keep project-specific skills inside `.agents/skills/` of this repository, never in the global BB hub.",
    "",
    "## Distilled Prevention Rules (Auto-Updated from Patches)",
    "",
    "<!-- distilled-rules:start -->",
    "_No distilled prevention rules recorded yet._",
    "<!-- distilled-rules:end -->",
    "",
  ].join("\n");
}
