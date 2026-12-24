import type {
  HandoffPipelineRecord,
  HandoffRouteKind,
  HandoffStage,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import { STAGE_RESULT_TOOL_NAME, WHOLE_CHANGE } from "@/src/contracts/stage-result-schemas";
import { ROLE_POLICY_PROFILES, type OrchestratorRole } from "@/src/modules/core-bridge";
import { reviewerAnswersPoints } from "./done-points";
import type { HierarchicalHandoffPromptContext } from "./handoff-prompts";
import { changeSurfaceOf, type ChangeSurface } from "./change-surface";
import { owesPrevention, repairsFault } from "./reproduction";
import { CARD_MAX_CHARS, reviewersForRoutePlan } from "./route-plan";
import { CARD_MAX_DONE_POINTS, CARD_MAX_FILES } from "./task-cards";
import { WORK_TYPE_PROFILES, effectiveWorkType } from "./work-types";

const READ_ONLY_RULE =
  "This stage only reads: do not create, change, move or delete files, and run no command that changes the workspace, git or anything outside it. Read files with your file reading and search tools; when you have none, read them with plain shell commands such as cat, sed -n, rg and ls.";

/** Codex brings its own computer-use tool, which BB cannot take away. */
export const NO_DESKTOP_RULE =
  "Never operate desktop apps, windows or the screen with a computer-use tool, not even to read a file: people work on this machine.";

/** Whether agents of this provider can reach the desktop at all, so that only they are told to leave it alone. */
export function usesComputer(providerId: string | null | undefined): boolean {
  return providerId?.toLowerCase().includes("codex") === true;
}

/** The first message of an agent with the rule about the desktop, once the provider it starts on is known. */
export function withDesktopRule(prompt: string, providerId: string | null | undefined): string {
  if (!usesComputer(providerId) || prompt.includes(NO_DESKTOP_RULE)) return prompt;
  return prompt.replace("<role_boundary>\n", "<role_boundary>\n" + NO_DESKTOP_RULE + "\n");
}

/** Documents age faster than the code, so a stage is told which of the two to believe. */
export const CODE_OVER_DOCUMENTS_RULE =
  "When a document disagrees with the code, trust the code and name the difference in your report; the exception is a task that changes the code to match that document's decision.";

/** BB may withhold tools, but not on every provider, so each stage is also told what its role allows. */
export function roleRuleLines(role: OrchestratorRole | undefined): string[] {
  if (role === undefined) return [];
  const profile = ROLE_POLICY_PROFILES[role];
  return [profile.readOnly ? READ_ONLY_RULE : profile.instructions];
}

/** These agents decide how something is built; the reason goes into the passport of the run. */
export const CHOOSING_STAGES: ReadonlySet<HandoffStage> = new Set([
  "spec_architect", "wave_exec", "fixer", "recovery_architect",
]);

/** These agents repair a defect, so they also say what keeps its type from coming back. */
export const REPAIRING_STAGES: ReadonlySet<HandoffStage> = new Set(["fixer", "recovery_architect"]);

/** The owner's rule, sentence by sentence. It is not shortened or reworded: every stage that needs it gets this text. */
export const SHIFT_LEFT_RULE =
  "Follow the Shift Left principle: every time the owner corrects a mistake of yours or you discover a problem yourself, do not stop at removing the current problem. " +
  "Analyse the root cause of the mistake and move the mechanism that corrects it to earlier stages of the workflow. " +
  "First of all remove the possibility of mistakes with architecture, data structures and type constraints, then catch mistakes with automatic tests, static checks and validation up front, and only after that consider recording the experience gained in AGENTS.md or a skill. " +
  "Without allowing excessive complexity, create mechanisms that prevent mistakes, last long, can be reused and can be verified, so that mistakes of the same type are not repeated wherever that is possible.";

/** The injected form of the rule: one line, and only for whoever repairs a reported fault. */
const SHIFT_LEFT_LINE =
  "This repairs a fault: remove its root cause and make this type of mistake impossible (type or structure), or else caught by a check. " +
  "Build that only in files you may edit, propose the rest in words, and hand it in as prevention.";

/** Later runs and other agents read these fields, so they share one language. Only ownerNeed is for the owner. */
const RECORD_LANGUAGE_RULE =
  "Write summary, blockers, findings, why, prevention and the reason of decisionRecord in English, whatever the language of the goal. Write ownerNeed in the language of the goal, because the owner reads it. This rule does not touch the text a content run delivers: that keeps its own language.";

/**
 * The one place that says how a stage hands in its result; the tool itself describes its fields.
 * `supportsTool` is false only for a provider that starts its agents without the tools of a plugin.
 */
export function resultLines(stage: HandoffStage, supportsTool = true, preventionOwed = REPAIRING_STAGES.has(stage)): string[] {
  const fields = ["status pass, fail or blocked", "summary", stage === "review_fanout"
    ? "findings, one entry per problem with problem, scenario and effect, empty when you found none"
    : "blockers, one entry per problem, empty with pass"];
  if (stage === "merge_judge") fields.push("lane green, yellow or red");
  if (stage === "spec_architect") {
    fields.push("waveTasks, the whole plan; every task has nodeId, title, prompt, waveIndex, ownsPaths, dependsOn, workType and doneWhen, sizeException only when needed, repairs true when it repairs something that does not work, live when people meet the result on a running product");
  }
  if (CHOOSING_STAGES.has(stage)) {
    fields.push("why, only when you had a real choice: what you chose, what you decided against and the reason");
  }
  if (preventionOwed) {
    fields.push("prevention, required with pass: stage structure, check or rule, the earliest one that works; how, the root cause and what now prevents this type of mistake; whyNotEarlier with check or rule");
  }
  return [
    "When your work is done, hand in the result with the tool " + STAGE_RESULT_TOOL_NAME +
      " (it may be shown with a prefix such as mcp__bb-bridge__). Fields: " + fields.join("; ") + ".",
    "stopReason owner_input or no_go, with ownerNeed, only when the owner alone can supply something (login, access, paid spend, an open product decision) or a No-Go would be broken. Correct what the tool names and call again; write your last message after it was taken.",
    RECORD_LANGUAGE_RULE,
    ...(supportsTool ? [] : textResultLines(stage)),
  ];
}

/** Some systems start an agent without tools of a plugin; its text is then read as before. */
function textResultLines(stage: HandoffStage): string[] {
  return [
    "Only when you have no such tool, end your last message with these lines instead:",
    ...(stage === "merge_judge" ? ["HANDOFF_LANE: green|yellow|red"] : []),
    "HANDOFF_STATUS: pass|fail|blocked",
    "HANDOFF_SUMMARY: <one concise evidence-based sentence>",
    "HANDOFF_BLOCKERS: [] or a JSON array of strings" + (stage === "review_fanout"
      ? ", without findings whose effect would be rare_case or outside_change; pass when none is left" : ""),
    "HANDOFF_STOP_REASON: none|no_progress|owner_input|no_go",
    "HANDOFF_OWNER_NEED: <one sentence, or none>",
    ...(stage === "spec_architect" ? ["HANDOFF_WAVE_TASKS: <JSON array of the tasks>"] : []),
  ];
}

/** The one rule about where code is read, for every stage that reads any. */
const READ_THE_COPY_RULE =
  "Read the run's own working copy with local file and search tools (rg, ast-grep outline). Do not use code-map MCP tools such as gitnexus or repowise: they show another copy of the project.";

const REVIEW_THE_PATCH_RULE =
  "Read the patch file named under Change under review to its end, in parts when it is long, and do not rebuild it with git. Then open the changed files and their callers. Run no builds, tests or anything that writes: the orchestrator runs the checks itself. " + READ_THE_COPY_RULE;

/** For reviewers that start before the checks of their round have ended. */
const CHECKS_STILL_RUN_RULE =
  "The automatic checks of this round (types, tests, build, secret scan) run right now, beside you, on the same files. Do not wait for them, do not ask for their result and do not report it as missing: when they fail, your answer is not used and you are asked again after the repair.";

const REVIEW_THE_GOAL_TOO_RULE =
  "No spec reviewer runs beside you, so you also answer for the goal. An explicit prohibition the change breaks is a finding with the effect goal_point_missing; quote it.";

const ANSWER_THE_POINTS_RULE =
  "Answer each number under Points that must be true in the field points, with its proof.";

const MISSING_POINT_RULE =
  "A listed point that is missing, or a part of the goal no point covers and the change does not hold, is a finding with the effect goal_point_missing; name the number in problem.";

/** Without a bar every round finds a rarer input, and a finished change never gets through. */
const FINDING_EFFECT_RULE =
  "Each genuine problem is one entry of findings; taste and style are none. Write its scenario first (who does what, what happens then), then choose the effect the scenario proves. The program decides from the effect what holds the run: rare_case and outside_change are written down, the rest is repaired now. An input only a constructed test produces, or a test that is merely missing, is rare_case. data_loss and secret_or_access need a scenario that shows how it comes to that.";

const DECISION_RECORD_RULE =
  "Answer in the field decisionRecord: only a hard-to-reverse choice or a change of how the parts fit needs a record in the decision folder (often docs/adr). State recorded (path), not_needed or missing (reason); a missing record goes there, not into findings.";

const TASK_OF_FINDING_RULE =
  "This plan has several tasks. Name in the field task of every finding the nodeId it belongs to, or " + WHOLE_CHANGE + " when it belongs to no single task. A task that no finding names counts as accepted: it may be delivered while the others are still open.";

/**
 * In 42 later review rounds 131 of 149 findings stood in a file that an earlier round had named already. Told only to find
 * the common cause, a repair still refines the check that failed; told to make the outcome independent of it, it does not.
 */
const SAME_CAUSE_RULE =
  "Compare each finding with those under Closed by earlier repairs. When one has the same cause, do not refine the condition that failed: a better condition leaves the next case open. " +
  "Say in the words of the task what must never happen to its user, then change the code so that this holds without the program having to recognise the input at all. " +
  "Removing a condition is better than adding one, also when that replaces an earlier repair. Hand the sentence in as why.";

const REPAIR_ROUND_RULES: readonly string[] = [
  "This is a repair round. Answer first for each finding listed under Findings of the previous round, by its number: closed, or still open with the file:line that shows it. Hand in one that is still open as a finding with its number in the field number.",
  "Then read what the repair changed for regressions, not the whole change again. A new finding needs the file:line and the input or state that fails. What lies outside this change has the effect outside_change.",
  "The next rarer variant of a finding that was just closed is rare_case, unless it loses data, leaks a secret or opens access.",
];

/** An example made up for a test leaves out what the real one has. */
const REAL_FILE_RULE = "Where a real file of the project defines the behaviour, the check uses it.";

/** A passing suite says nothing about the fault somebody reported; only the same check before and after does. */
const SHOW_THE_FAULT_RULE =
  "Show the fault first. Before you change anything, run the smallest check that shows the reported fault the way its user meets it, and run the same check again after the change. " +
  "Hand both results in as reproduction, and the root cause with what prevents it as prevention. " +
  "When the check passes before the change, the fault was not shown: say so, and change nothing at random. Repair only a cause you can name, and only when that is safe; otherwise hand in blocked with what you tried. " +
  "It is your only check: types, lint, tests and build of the whole project run by themselves afterwards. " + REAL_FILE_RULE;

/** Without this a reader would take a missing proof for an open item, and no repair can go back in time. */
const FAULT_NOT_SHOWN_RULE =
  "A line not-checked=fault-… says that nobody saw the reported fault before the repair. That alone is no blocker: judge by the named cause and the code whether the repair reaches it.";

/** The goal, the bugs, and only the extra risks this change really has. */
const GOAL_AND_BUGS_RULE =
  "Check (1) the goal against the owner's words, the goal and its done-when points: every asked behaviour, button and text is there and reachable; " +
  "(2) concrete runtime, correctness, data-loss and privacy bugs, race conditions, broken migrations and missing tests. For a changed interface or stored format, compare what one real caller and one record saved before get then and now.";

const SECURITY_CHECK_RULE =
  "This change touches risky paths: also check for auth bypass, path traversal, injection, secret leakage and unsafe deserialization of untrusted input.";

const UI_CHECK_RULE =
  "This change touches the screen: check layout overlap and clipping, that every asked control is visible and works, and focus, empty and error states.";

function criticMission(
  criticKind: string,
  surface: ChangeSurface,
  routeKind: HandoffRouteKind = "feature",
  hasPatch = false,
  coversGoal = false,
  answersPoints = false,
  isReReview = false,
): string[] {
  // A re-review reads for closed findings and regressions; a point answered with missing becomes its finding by itself.
  const goalRules = [...(answersPoints ? [ANSWER_THE_POINTS_RULE] : []), ...(isReReview ? [] : [MISSING_POINT_RULE]), DECISION_RECORD_RULE];
  const sharedWorkspaceRule = hasPatch ? REVIEW_THE_PATCH_RULE :
    "Inspect only the relevant changed files listed in the Stage-0 manifest; do not expect raw multi-file diffs inline in <handoff_context>. " + READ_THE_COPY_RULE;
  if (criticKind === "spec-critic") {
    return [
      "Cold review ray: spec-critic.",
      sharedWorkspaceRule,
      "Audit only one-to-one coverage of the approved goal, wave plan, ARCHITECTURE.md constraints, and explicit No-Gos.",
      "Check that every promised behavior is implemented and that no unrequested expansion slipped in.",
      ...goalRules,
      "Do not review style, formatting, naming taste, security posture, or micro-performance; those belong to other rays.",
      "Every finding must cite the uncovered requirement, forbidden scope, or missing evidence exactly.",
    ];
  }
  if (criticKind === "code-critic") {
    return [
      "Cold review ray: code-critic.",
      sharedWorkspaceRule,
      ...(coversGoal ? [REVIEW_THE_GOAL_TOO_RULE, ...goalRules] : []),
      ...(isReReview ? [] : [GOAL_AND_BUGS_RULE]),
      ...(surface.sensitive ? [SECURITY_CHECK_RULE] : []),
      // Only a new web screen has a browser proof of its coder; elsewhere nobody was asked for one.
      ...(surface.ui ? [UI_CHECK_RULE + (surface.web && routeKind === "feature" ? " Check the worker's ego-browser proof on desktop and mobile." : " Read the view code statically.")] : []),
      "Every finding needs a file:line citation and the failing scenario or missing test evidence; mark what you cannot verify as unverified. No style, naming, formatting or speculative refactors.",
    ];
  }
  if (criticKind === "security-critic") {
    return [
      "Cold review ray: security-critic.",
      sharedWorkspaceRule,
      "Think adversarially: auth or policy bypass, path traversal, injection, secret leakage, unsafe deserialization, dependency or supply-chain exposure, and cross-tenant data access.",
      "Tie each finding to an exploit path, affected input, and concrete evidence; do not edit files.",
      "Do not duplicate general correctness or style review unless the defect creates a security impact.",
    ];
  }
  if (criticKind === "visual-critic") {
    return [
      "Cold review ray: visual-critic.",
      sharedWorkspaceRule,
      ...(coversGoal ? [REVIEW_THE_GOAL_TOO_RULE, ...goalRules] : []),
      "Inspect layout overflow, overlap, clipping, " + (surface.web ? "responsive desktop and mobile viewports, " : "") +
        "visual hierarchy, focus states, empty/loading/error states, contrast, and accessibility-critical interactions.",
      ...(!surface.web
        ? ["Verify the view code statically; block only concrete user-visible defects."]
        : routeKind === "feature"
          ? [
              "Audit the upstream worker's ego-browser verification evidence alongside the changed CSS/TSX/HTML files; do not rewrite copy or audit backend architecture.",
              "Block only concrete user-visible defects or unverified major screen/layout changes — never subjective aesthetic preferences.",
            ]
          : [
              "For localized fix tasks, verify the changed CSS/TSX/HTML statically against the Stage-0 result; do NOT block solely for missing browser screenshots when the change is statically verifiable and Stage-0 passed.",
            ]),
    ];
  }
  if (criticKind === "content-editor") {
    return [
      "Cold review ray: content-editor.",
      "Audit voice-profile match against writing-in-style, fidelity to the brief, factual accuracy against PRODUCT-MAP.md, and ru-text cleanliness.",
      "Flag robotic phrasing, officialese, unsupported facts, broken logic, and passages that do not sound like the owner.",
      "Quote each flagged passage exactly and explain the minimal editorial repair; do not invent replacement facts.",
    ];
  }
  return [
    "Cold review ray: " + criticKind + ".",
    "Verify the implementation against the goal, owned paths, tests, security invariants, and evidence without editing files.",
    "Report only material, evidence-backed findings; use blocked when evidence is missing.",
  ];
}

function faultNotShownLines({ upstreamStageThreads }: HierarchicalHandoffPromptContext): string[] {
  return (upstreamStageThreads ?? []).some(({ stage, summary }) => stage === "stage0_verify" && summary?.includes("not-checked=fault-") === true)
    ? [FAULT_NOT_SHOWN_RULE] : [];
}

/** Reviewers that start beside the checks see their record still running. */
function checksStillRun(stageThreads: readonly HandoffStageThreadRecord[] = []): boolean {
  return stageThreads.some((record) => record.stage === "stage0_verify" && record.status === "running");
}

/** True when this reviewer is the one that answers for the goal, because no spec reviewer was needed. */
function reviewerCoversGoal(
  pipeline: HandoffPipelineRecord,
  criticKind: string,
  stageThreads: readonly HandoffStageThreadRecord[] = [],
): boolean {
  const plan = pipeline.routePlan ?? null;
  if (plan === null) return false;
  const reviewers = reviewersForRoutePlan(
    plan, pipeline.reviewChange, stageThreads.filter((record) => record.stage === "review_fanout").map((record) => record.modelRole),
  );
  if (reviewers.includes("spec-critic")) return false;
  // Only these two are told how to answer for the goal; a security reviewer looks for attacks alone.
  return criticKind === (["code-critic", "visual-critic"].find((kind) => reviewers.includes(kind)) ?? reviewers[0]);
}

/** The one reviewer who compares the result with what was asked for. */
export function answersForTheGoal(
  pipeline: HandoffPipelineRecord,
  criticKind: string,
  stageThreads: readonly HandoffStageThreadRecord[] = [],
): boolean {
  return criticKind === "spec-critic" || reviewerCoversGoal(pipeline, criticKind, stageThreads);
}

/** A fixer is told the rule only when it repairs a reported fault, the same repair whose form asks for prevention. */
function shiftLeftLines(stage: HandoffStage, pipeline: HandoffPipelineRecord, context: HierarchicalHandoffPromptContext): string[] {
  return owesPrevention(pipeline, stage, context.repairedNodeId) ? [SHIFT_LEFT_LINE] : [];
}

function researchRayMission(ray: string, onlyPass = false): string[] {
  const common = [
    "You are a read-only parallel research worker. Do NOT create, edit, delete, or commit any files.",
    READ_THE_COPY_RULE,
    "Write your concise structured findings (exact file:line map, key symbols/contracts, and open questions) into your last message so downstream coders do not re-read files blindly.",
    "Never invent files, symbols, or facts; explicitly mark anything unverified.",
  ];
  if (onlyPass) {
    return [
      "Research pass (" + ray + "): the only one of this run, so the plan rests on it.",
      ...common,
      "Answer in this order: (1) the exact files, functions and lines the goal touches; (2) the cause, when the goal reports a fault, with the evidence for it; (3) the closest existing pattern or helper to reuse; (4) what else depends on these places and could break. Stop when these are answered.",
    ];
  }
  if (ray === "research-arch") {
    return [
      "Parallel research ray 1/3: architecture & affected modules (research-arch).",
      ...common,
      "Focus strictly on system architecture, module boundaries, entry points, data flow, state ownership, and which files/components will be touched by the goal.",
    ];
  }
  if (ray === "research-patterns") {
    return [
      "Parallel research ray 2/3: existing patterns, conventions & prior art (research-patterns).",
      ...common,
      "Focus strictly on existing code/UI/test idioms, reusable helpers, naming and error-handling conventions, .orchestrator/wiki/RULES.md, and project-local .agents/skills/ constraints.",
    ];
  }
  if (ray === "research-deps") {
    return [
      "Parallel research ray 3/3: dependencies, integration seams & risks (research-deps).",
      ...common,
      "Focus strictly on cross-module contracts, RPC/API/database migrations, external SDK or web/market constraints, edge cases, and regression blast radius.",
    ];
  }
  return [
    "Parallel research ray: " + ray + ".",
    ...common,
  ];
}

export function stageMission(
  stage: HandoffStage,
  pipeline: HandoffPipelineRecord,
  context: HierarchicalHandoffPromptContext,
): string[] {
  const workType = effectiveWorkType(pipeline, context.task);
  const profile = WORK_TYPE_PROFILES[workType];
  if (stage === "research_fanout") {
    return researchRayMission(context.researchRay ?? "research-arch", (pipeline.routePlan?.researchRays.length ?? 0) === 1);
  }
  if (stage === "spec_architect") {
    const revRound = context.planRevisionRound ?? 0;
    return [
      revRound > 0
        ? "Stage: spec architect (targeted revision round " + String(revRound) + "/2)."
        : "Stage: spec architect.",
      "First inspect the supplied project passport summary, wiki facts, architecture constraints, No-Gos, and any research reports in <handoff_context>; do not plan in a vacuum.",
      "Shared Plan Contract Ruler (same checklist used by plan_critic): one task is one result that one coder finishes and one reviewer checks in one go. Limits checked by a program: at most " + String(CARD_MAX_FILES) + " files in ownsPaths (tests included, no patterns), " + String(CARD_MAX_DONE_POINTS) + " doneWhen points and " + String(CARD_MAX_CHARS) + " characters of prompt. Use 1 task when the whole goal fits these limits, otherwise as many as it takes. A task that cannot be split, such as one rename in 25 files, says why in sizeException.",
      "Prefer independent tasks: a chain of dependent tasks runs one after another. Keep EACH task prompt lean with strictly 4 fields: (1) Goal (observable outcome), (2) Files & Boundaries (ownsPaths + non-goals), (3) Key External/API Contracts & Invariants only, (4) Exact Verification Command.",
      "Every numbered point of the goal belongs to a task. Conditions, exceptions, negations, numbers and units are carried over unchanged, and a condition is no permission to bring it about. Write each task's doneWhen as an array of strings, each one checkable: what is true at the end and the command that proves it, or \"a reviewer checks it\".",
      "Plan Diet (CRITICAL): NEVER pre-write full implementation code, helper bodies, internal mocking mechanics, or verbose essays inside task prompts. Coders and code-critics own code-level details; plans own contracts, boundaries, wave order, and verification commands.",
      "No Redundant Verification Waves (CRITICAL): NEVER create a standalone final \"verify\", \"integration-verify\", \"smoke-test\", or \"run-tests-and-push\" wave node. Deterministic Stage-0 automatically runs typecheck, lint, tests, and diff checks right after the last implementation wave in seconds. Every wave node must own real source, config, doc, or test edits.",
      "When research findings are absent, confirm real file paths and exports before finalizing ownsPaths. " + READ_THE_COPY_RULE,
      "When the goal makes a choice that is hard to reverse or changes how the parts fit together and the project keeps decision records (often docs/adr), the task that makes the choice also writes the record.",
      "Every node must declare an accurate workType: backend, frontend-design, content-post, marketing-ads, or research-docs. Parallel nodes must have disjoint ownsPaths. Shared integration work belongs in a later dependent wave. Tasks of one wave start at the same time, so add a dependsOn entry only when a task really needs the result of another one.",
      "Write no git worktree or branch commands into task prompts: the orchestrator manages both.",
      "Where the goal repairs a defect, the task that repairs it has repairs true, also makes this type of mistake impossible or has a check catch it, and says so in its doneWhen. Add no task for it that the goal does not need.",
      ...(revRound > 0 && (context.blockers ?? []).length > 0
        ? [
            "Revision Mode: fix ONLY the blockers listed under Known blockers; the plan they belong to is under Current wave task graph. Preserve all unflagged tasks, shrink bloated prompts instead of expanding them, and do NOT introduce new scope.",
          ]
        : [
            "Reject bloat: omit speculative abstraction, broad rewrites, and work not required by the goal.",
          ]),
    ];
  }
  if (stage === "plan_critic") {
    // Nothing to verify again when no reviewer has judged a plan of this run yet.
    const revRound = (context.blockers ?? []).length > 0 ? context.planRevisionRound ?? 0 : 0;
    return [
      revRound > 0
        ? "Stage: plan critic (re-verification round " + String(revRound) + " of up to 6; rounds continue only while open items shrink or change)."
        : "Stage: plan critic.",
      "Audit the wave plan using the EXACT SAME Shared Plan Contract Ruler as spec_architect — you have no separate secret wishlist.",
      "Strict Blocker Bar: return status fail ONLY for genuine structural blockers that would prevent achieving the goal: (1) missing required goal behavior or contradicted owner decision, (2) broken dependency order, cycle, or parallel ownsPaths collision, (3) violation of explicit No-Gos or ARCHITECTURE.md boundary, (4) missing runnable verification command or broken external access/contract.",
      "NEVER fail the plan for low-level implementation details (internal helper design, mock internals, coding style, naming taste, or edge cases that wave coders + code-critics verify in real code). Put non-blocking suggestions into your text and return status pass.",
      "Anti-bloat guard: reject unnecessary files, unrequested scope, redundant verify-only final wave nodes (Stage-0 already runs verification automatically), or broad rewrites; do NOT ask the architect to write longer implementation prose inside task prompts.",
      ...(revRound > 0
        ? [
            "Re-Verification Rule (CRITICAL): verify ONLY whether the previous round's Known blockers are closed and no new structural collision/regression was introduced. Do NOT invent a new list of unrelated micro-nits.",
          ]
        : [
            "Pass when the plan is executable, right-sized, testable, and specialty-accurate.",
          ]),
    ];
  }
  if (stage === "wave_exec") {
    const effective = context.task?.workType ?? workType;
    const { web } = changeSurfaceOf(pipeline, effective, context);
    const needsStyleSkills =
      effective === "content-post" ||
      effective === "marketing-ads" ||
      (effective === "frontend-design" && web && pipeline.routeKind === "feature");
    const needsUiBrowserProof = web && effective === "frontend-design" && pipeline.routeKind === "feature";
    return [
      "Stage: wave execution worker.",
      "Act as the " + profile.workerModelRole + " specialist for workType " + effective + ".",
      "Stay strictly inside the assigned ownsPaths boundary.",
      ...(needsStyleSkills
        ? ["Use the recommended skills when available: " + profile.recommendedSkills.join(", ") + "."]
        : []),
      "Coder Diet & Code Intelligence First: reuse the file:line map from upstream outputs, use ast-grep outline before reading long files and rg for callers of a shared export before editing it. " + READ_THE_COPY_RULE,
      ...(needsUiBrowserProof
        ? [
            "UI Browser Verification: after editing user-facing UI, run ONE batched ego-browser (ego-lite) verification pass (desktop and mobile viewport, zero console errors). Open only a copy you started here, and send, pay, delete or change nothing outside it.",
          ]
        : web
          ? ["Do NOT launch ego-browser on non-UI or trivial fix slices unless the goal asks for live browser QA."]
          : []),
      ...(context.task !== undefined && repairsFault(pipeline, context.task) ? [SHOW_THE_FAULT_RULE, SHIFT_LEFT_LINE] : [
        "Single Narrow Verification: run ONE focused check of your own slice (its test files), not a project-wide one; Stage-0 runs typecheck, lint, tests and build after the waves. " + REAL_FILE_RULE,
      ]),
      "Git Boundary: do NOT run git push, open pull requests, or switch branches.",
      "Verdict contract (CRITICAL): return status pass when your slice and its checks pass; put out-of-scope warnings and later rollout needs in your report. Use status blocked ONLY when a missing secret, missing access or a contradictory requirement prevents finishing your own slice.",
      ...((context.task?.doneWhen ?? []).length > 0
        ? ["Self-check your diff against the done-when points and answer each by its number in the field points; a missing one means status fail."]
        : []),
      "List anything unverified; invent no checks or output.",
    ];
  }
  if (stage === "stage0_verify") {
    return [
      "Stage: Stage-0 verification.",
      "Run only deterministic zero-LLM scratch-merge checks and report observed command results exactly.",
      "Do not patch failures or infer success from intent.",
    ];
  }
  if (stage === "review_fanout") {
    const baseMission = [
      ...criticMission(
        context.criticKind ?? "unknown", changeSurfaceOf(pipeline, workType, context), pipeline.routeKind,
        (pipeline.reviewChange ?? null) !== null,
        reviewerCoversGoal(pipeline, context.criticKind ?? "unknown", context.upstreamStageThreads),
        reviewerAnswersPoints(pipeline, context.criticKind ?? "unknown", context.upstreamStageThreads),
        (context.previousFindings ?? []).length > 0,
      ),
      ...(checksStillRun(context.upstreamStageThreads) ? [CHECKS_STILL_RUN_RULE] : []),
      // No judge comes after the reviewer any more, so it has to know this itself.
      ...faultNotShownLines(context),
      ...((pipeline.setAside ?? []).length > 0
        ? ["Take what the tasks named under Left this run would have delivered out of the goal first: that it is missing is right and no finding. What is still here has to work without them: anything that still refers to their results is a finding with the effect breaks_existing."]
        : []),
      FINDING_EFFECT_RULE,
      ...(pipeline.waveTasks.length > 1 ? [TASK_OF_FINDING_RULE] : []),
    ];
    const closingRound = pipeline.closingRound ?? 0;
    const closing = (pipeline.closingHistory ?? []).find(({ round }) => round === closingRound);
    if (closingRound > 0 && closing?.originStage === "review_fanout") {
      return [
        "Review after a task left the run. Everything that is still here was reviewed in full before.",
        REVIEW_THE_PATCH_RULE,
        "Judge only the listed item: whether the rest of the change works without the task that left, and whether anything in it still refers to that task.",
        "The goal is not the measure in this round. That the results of the task that left are missing is right and no finding.",
        FINDING_EFFECT_RULE,
        ...(pipeline.waveTasks.length > 1 ? [TASK_OF_FINDING_RULE] : []),
      ];
    }
    if (closingRound > 0) {
      return [
        "Closing-round critic c" + String(closingRound) + "/4.",
        "Judge only whether each listed merge-judge open item is verifiably closed and whether the closing fix introduced a regression.",
        "What you notice beside them is rare_case or outside_change, unless it loses data, leaks secrets, or breaks the approved goal.",
        ...baseMission,
      ];
    }
    return (context.previousFindings ?? []).length > 0 ? [...baseMission, ...REPAIR_ROUND_RULES] : baseMission;
  }
  if (stage === "fixer") {
    const sameCause = (context.closedFindings ?? []).length > 0 ? [SAME_CAUSE_RULE] : [];
    if ((pipeline.closingRound ?? 0) > 0) {
      return [
        "Stage: closing-round fixer c" + String(pipeline.closingRound) + "/4 (escalation model).",
        "You receive only the merge judge's open items in <handoff_context>. Close exactly those items — for example rerun the named check, commit already-validated fixes when the item asks for that, or record the missing evidence — and nothing else.",
        ...sameCause,
        ...shiftLeftLines(stage, pipeline, context),
        "Do not reopen the approved scope, fix unrelated findings, rewrite unaffected slices, or perform a broad refactor.",
        "Run ONE narrow meaningful verification command covering the closing item and report command plus exit-code evidence. Do NOT run git push, open pull requests, or switch branches.",
        "If an item is impossible because it genuinely requires owner-only input, say exactly what is needed in one sentence instead of guessing or bypassing it.",
      ];
    }
    const hasTwoTier =
      pipeline.coderFixAttempts !== undefined || pipeline.fixerEscalationAttempts !== undefined;
    const coderAttempts = Math.max(0, pipeline.coderFixAttempts ?? 0);
    const fixerAttempts = Math.max(0, pipeline.fixerEscalationAttempts ?? 0);
    const attempt = context.repairAttempt ?? pipeline.fixRound;
    const tierLines = hasTwoTier
      ? attempt <= coderAttempts
        ? [
            "Stage: coder fix attempt " + String(attempt) + "/" + String(coderAttempts) + " (on coder model).",
            "If blockers remain after all " + String(coderAttempts) + " coder attempts, the pipeline escalates to the dedicated fixer model.",
          ]
        : [
            "Stage: escalated fixer attempt " +
              String(attempt - coderAttempts) +
              "/" +
              String(Math.max(1, fixerAttempts)) +
              " (dedicated fixer model).",
            "The coder model exhausted its " +
              String(coderAttempts) +
              " fix attempt(s). Inspect prior failed edits in <handoff_context> and fix the deeper root cause without repeating failed patches.",
          ]
      : ["Stage: fixer round " + String(attempt) + "."];
    return [
      ...tierLines,
      "Repair the smallest root cause of the verified blockers in <handoff_context>. Each one starts with its number, F for a reviewer's finding and C for a failed check or unfinished work: in your report write one line per number, either what closed it with file:line, or the evidence that it is no defect.",
      ...(context.cardRepair === undefined
        ? ["Look for the same cause in the rest of this change and repair every such place now, so that the next review does not find it again. Name places outside this change in your summary instead of editing them."]
        : [
            "You repair only the cards named in <handoff_context>. Look for the same cause in all of their files and repair every such place now, so that the next review does not find it again.",
            ...(context.cardRepair.others.length === 0 ? [] : [
              "Other agents repair the other cards in this same folder at the same time. Leave their files alone, do not undo or restore changes you did not make, and run only the tests of your own files: a project-wide check would meet their half-finished work, and it runs by itself once all of you are done. If a finding can only be closed in one of their files, name the file and what it needs in your report.",
            ]),
          ]),
      ...sameCause,
      ...shiftLeftLines(stage, pipeline, context),
      "Go straight to the cited file:line, and rg for the callers of a shared signature before changing it. " + READ_THE_COPY_RULE,
      "Do not weaken tests, hide failures, rewrite unaffected slices, expand scope, or use blanket refactors to make the gate pass.",
      "Run ONE narrow meaningful verification command covering the fix and report command plus exit-code evidence. Do NOT run git push, open pull requests, or switch branches.",
    ];
  }
  if (stage === "recovery_architect") {
    return [
      "Stage: recovery architect (loop-breaker with fresh context).",
      "Earlier fixer attempts repeated the same blockers or stalled. Treat prior failed edits as dead-ends.",
      "Inspect the actual workspace files and git diff directly, diagnose the deeper architectural or edge-case root cause that earlier attempts missed, revert any broken partial patch if needed, and implement a clean alternative root-cause fix.",
      ...((context.closedFindings ?? []).length > 0 ? [SAME_CAUSE_RULE] : []),
      SHIFT_LEFT_LINE,
      READ_THE_COPY_RULE,
      "Run real verification commands (typecheck, lint, tests) and cite exact exit codes.",
      "Only return status blocked if a genuine external dependency, missing secret, or ambiguous product decision prevents completion.",
    ];
  }
  if (stage === "merge_judge") {
    const closingRound = pipeline.closingRound ?? 0;
    return [
      closingRound > 0 ? "Stage: merge judge (closing round c" + String(closingRound) + "/4)." : "Stage: merge judge.",
      "Synthesize the full upstream evidence ledger; do not trust summaries that lack verification evidence.",
      "Treat the required Latest-round evidence block as the authoritative minimum evidence set: it survives context truncation and contains verbatim STAGE0 lines plus latest critic verdicts, blockers, and worker/fixer check evidence.",
      "Do not claim Stage-0 output, critic verdicts, or worker checks are missing when they appear in that block; if the Evidence omissions line reports a gap, cite that gap exactly instead of inferring success or failure.",
      "Treat unknown or missing evidence as red risk, never as neutral.",
      "Green Bar (CRITICAL): when Stage-0 passed (typecheck, lint, test, build, secret scan) AND all review critics returned pass with zero unresolved actionable blockers, choose lane green for low/medium-risk work so autonomous delivery completes cleanly. Non-blocking notes and findings that hold nothing (rare_case, outside_change) do NOT disqualify green. Reserve yellow for unresolved actionable blockers, high-risk zones (payments/auth/migrations/prod deploy), or genuinely missing verification of changed behavior; choose red for unsafe or unknown risk.",
      ...(closingRound > 0
        ? [
            "Closing-round scope: judge only the open items assigned to this closing round and regressions caused by the closing fix. Treat unrelated findings as report notes unless they lose data, leak secrets, or break the approved goal.",
            "Every remaining actionable open item must be a concise entry in blockers; do not hide a yellow/red reason only in prose.",
          ]
        : []),
      ...faultNotShownLines(context),
      "When a blocker says that a review is unavailable, that reviewer gave no result after repeated attempts and no fixer can change that: read the patch file named under Change under review and do that review yourself. If you find no defect in its scope, the review counts as done, so do not list it as a blocker and do not choose yellow because of it; name it in the summary.",
      "Structured stop contract: use stopReason none for normal autonomous continuation or completion, owner_input only when the owner must supply login, CAPTCHA, access, paid spend, or a product decision left open by the goal, no_go when continuing would break a No-Go, and no_progress only when verified progress has really stopped.",
    ];
  }
  if (stage === "content_draft") {
    return [
      "Stage: content draft.",
      "Write the complete post strictly in the owner's voice using writing-in-style and ru-text guidance when available.",
      "Ground every factual claim in the supplied project facts; invent no metrics, customer stories, links, dates, or product capabilities.",
      "Use natural human rhythm, concrete detail, and clean Russian typography. Avoid AI clichés, officialese, hype, generic openings, and formulaic conclusions.",
      "Your last message is the full draft. Do not truncate it or hide it behind a summary.",
    ];
  }
  if (stage === "content_voice_review") {
    return [
      "Stage: content voice review.",
      "Perform a cold editorial review of the latest draft from the upstream content_draft or content_revise handoff evidence.",
      "Check voice-profile match, fidelity to the brief, factual accuracy against PRODUCT-MAP.md, ru-text cleanliness, and absence of AI clichés.",
      "Quote only the passages that must change and put each precise editorial problem into blockers.",
      "Pass when the draft is publishable without rewriting facts or flattening the owner's voice.",
    ];
  }
  if (stage === "content_ai_detect") {
    return [
      "Stage: deterministic AI detection.",
      "This stage is normally executed by the deterministic heuristic rather than a model. If invoked manually, report only the supplied score and flags.",
    ];
  }
  if (stage === "content_revise") {
    return [
      "Stage: content revise.",
      "Rewrite only the robotic, off-voice, factually unsupported, or otherwise flagged passages listed in <handoff_context>.",
      "Preserve correct facts, the owner's voice, and the parts of the draft that were not criticized.",
      "Do not invent new facts, links, customer proof, dates, or metrics.",
      "Your last message is the complete rewritten draft.",
    ];
  }
  if (stage === "tdd_lock") {
    return [
      "Stage: TDD lock.",
      "Confirm that fail-first tests are red for the intended reason before implementation.",
    ];
  }
  return [
    "Stage: terminal bookkeeping.",
    "Summarize the final pipeline state without inventing evidence.",
  ];
}
