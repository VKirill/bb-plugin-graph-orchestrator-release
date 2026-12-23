/** What the owner reads about a big plan and may do with it. Pure: every screen takes its words and its choices from here. */
import type { BigPlan, BigPlanAnswer, BigPlanChangeCallInput, BigPlanStatus, PlanPart } from "@/src/contracts/big-plan-schemas";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import { lengthInWords, refusalWords, type Step } from "@/src/modules/pm-room/ui";
import { isSettled } from "../models/conductor";
import { PART_NOTES, type PartNote } from "../models/part-notes";
import { belongsToPlan } from "../models/runs-of-plan";

export const PLAN_STATUS_WORDS: Record<BigPlanStatus, string> = { running: "Идёт", paused: "Пауза", completed: "Готов", closed: "Закрыт" };

export const isOpenPlan = ({ status }: Pick<BigPlan, "status">): boolean => status === "running" || status === "paused";

/** A part left out on purpose is not counted, so a finished plan is always whole. */
export function progressOf({ parts }: Pick<BigPlan, "parts">): { done: number; total: number } {
  const counted = parts.filter(({ status }) => status !== "dropped");
  return { done: counted.filter(({ status }) => status === "done").length, total: counted.length };
}

/** "3 из 12" */
export function howFar(plan: Pick<BigPlan, "parts">): string {
  const { done, total } = progressOf(plan);
  return String(done) + " из " + String(total);
}

export function timeInWords({ status, createdAt, endedAt, updatedAt }: Pick<BigPlan, "status" | "createdAt" | "endedAt" | "updatedAt">, now: number): string {
  switch (status) {
    case "running": return "Идёт " + lengthInWords(now - createdAt);
    case "paused": return "Начат " + lengthInWords(now - createdAt) + " назад";
    case "completed": return "Занял " + lengthInWords((endedAt ?? updatedAt) - createdAt);
    case "closed": return "Закрыт через " + lengthInWords((endedAt ?? updatedAt) - createdAt) + " после начала";
  }
}

/** `look` is one of the colours the tasks of a run have. */
export interface PartState { words: string; look: "waiting" | "running" | "done" | "broken" }

export function stateOfPart(part: Pick<PlanPart, "status" | "waitsFor" | "kind">, plan: Pick<BigPlan, "status">): PartState {
  if (part.status === "done") return { words: "сделано", look: "done" };
  if (part.status === "dropped") return { words: "решили не делать", look: "waiting" };
  // What was at work when a plan was closed is still written down as working.
  if (!isOpenPlan(plan)) return { words: "не сделано", look: "waiting" };
  if (part.waitsFor === "owner") return { words: "нужно от вас", look: "broken" };
  if (part.status === "waiting") return { words: "впереди", look: "waiting" };
  if (plan.status === "paused") return { words: "на паузе", look: "waiting" };
  if (part.status === "stuck") return { words: "застряло, разбирается агент", look: "broken" };
  return { words: part.kind === "outside" ? "делает агент в чате" : "в работе", look: "running" };
}

/** What somebody is busy with, the owner excepted. */
export const partsAtWork = (plan: Pick<BigPlan, "status" | "parts">): PlanPart[] =>
  isOpenPlan(plan) ? plan.parts.filter((part) => !isSettled(part) && part.status !== "waiting" && part.waitsFor !== "owner") : [];

/** Why nobody is busy with a plan that goes on. Null while somebody is. */
export function idleWords(plan: Pick<BigPlan, "status" | "parts">): string | null {
  if (plan.status !== "running" || partsAtWork(plan).length > 0) return null;
  return plan.parts.some(({ waitsFor }) => waitsFor === "owner") ? "Без вас дальше не пойдёт ни одна часть." : "Следующая часть сейчас начнётся.";
}

/** The parts as the panel lists them. What was left out on purpose is nobody's step any more. */
export function stepsOfPlan(plan: Pick<BigPlan, "status" | "parts">): Step[] {
  const waitForOwner = new Set(plan.parts.filter(({ waitsFor }) => waitsFor === "owner").map(({ partId }) => partId));
  return plan.parts.filter(({ status }) => status !== "dropped").map((part) => {
    const step = { key: part.partId, title: part.title };
    if (part.status === "done") return { ...step, state: "done" };
    if (part.waitsFor === "owner") return { ...step, state: "ahead", note: "нужно от вас" };
    if (part.status === "waiting") return { ...step, state: "ahead", ...(part.dependsOn.some((id) => waitForOwner.has(id)) ? { note: "ждёт вас" } : {}) };
    return { ...step, state: "now", ...(part.status === "stuck" ? { note: "застряло, разбирается агент" } : {}) };
  });
}

/** do: a person does it and says so. answer: a run waits for these words. again: words do not help, only another try. approve: a yes, and no words can be it. */
type NeedKind = "do" | "answer" | "again" | "approve";

export interface OwnerNeed {
  part: PlanPart;
  kind: NeedKind;
  /** What to do, or the question. Never shortened: the owner acts on it. */
  says: string;
  /** Written for agents, often in English, so it is folded. */
  details: string | null;
}

/** What one press sends. The yes is not among them: one press must not be enough for it, see `plan-yes.tsx`. */
export const NEED_FORMS: Record<Exclude<NeedKind, "approve">, { action: "report" | "again"; button: string; field: string | null; done: string }> = {
  do: { action: "report", button: "Сделано", field: "Несколько слов, если есть что добавить (необязательно)", done: "Записано, спасибо." },
  answer: { action: "report", button: "Ответить", field: "Ваш ответ", done: "Ответ передан." },
  // To report it would call a part finished that is not in the code, and the next parts would build on it.
  again: { action: "again", button: "Попробовать ещё раз", field: null, done: "Эта часть начнётся снова." },
};

export const takesWords = ({ kind }: OwnerNeed): boolean => kind !== "approve" && NEED_FORMS[kind].field !== null;

/** What is written into the chat for an owner who does not know what to do about it. They send it themselves. */
export const requestAbout = ({ part, kind }: OwnerNeed, { title }: Pick<BigPlan, "title">): string => (kind === "approve"
  ? "План «" + title + "» готов и ждёт моего «да». Скажи простыми словами, что сделано и где посмотреть, что получилось, прежде чем я соглашусь."
  : "Помоги мне с шагом «" + part.title + "»: что именно сделать и где это найти?");

export const NO_KEYS_HERE = "Ключи и пароли сюда не пишите: их место в каталоге ключей. Как их туда внести, подскажет агент в чате.";

const TRY_AGAIN = " Можно попробовать ещё раз или спросить агента в чате, что мешает.";
const NOTE_WORDS: Record<PartNote, { kind: NeedKind; says: string }> = {
  closed: { kind: "again", says: "Работу над этой частью закрыли, а она не закончена." + TRY_AGAIN },
  failed: { kind: "again", says: "Работа над этой частью два раза сломалась." + TRY_AGAIN },
  no_progress: { kind: "again", says: "Работа над этой частью остановилась, и исправления больше не помогают." + TRY_AGAIN },
  needs_yes: {
    kind: "approve",
    says: "Всё сделано и проверено, осталось ваше «да». Если хотите что-то изменить, не нажимайте, а напишите агенту в чате.",
  },
  machine_away: { kind: "do", says: "Компьютер, на котором лежит проект, не отвечает. Включите его и проверьте, что он в сети." },
  cards_left_out: { kind: "do", says: "Эта часть готова не целиком: кое-что не вышло и после двух исправлений. Нажмите «Сделано», чтобы идти дальше без этого, или попросите агента в чате доделать." },
  not_started: { kind: "again", says: "Работа над этой частью не началась." + TRY_AGAIN },
  not_continued: { kind: "again", says: "Работа над этой частью остановилась и не пошла дальше." + TRY_AGAIN },
};

function needOf(part: PlanPart): OwnerNeed {
  if (part.kind === "owner") return { part, kind: "do", says: part.task, details: null };
  if (part.kind === "outside") {
    return { part, kind: "do", says: "Это работа агента в чате, но он не отвечает. Напишите ему. Если сделали сами, нажмите «Сделано».", details: part.task };
  }
  const note = part.note ?? "";
  const known = (Object.keys(PART_NOTES) as PartNote[]).find((name) => note.startsWith(PART_NOTES[name]));
  // Whatever the program did not write itself is the question of a run.
  return known === undefined ? { part, kind: "answer", says: note, details: null }
    : { part, ...NOTE_WORDS[known], details: note.slice(PART_NOTES[known].length).trim() || null };
}

export const needsOfOwner = (plan: Pick<BigPlan, "status" | "parts">): OwnerNeed[] =>
  isOpenPlan(plan) ? plan.parts.filter((part) => part.waitsFor === "owner" && !isSettled(part)).map(needOf) : [];

/** The plan a run works for. Null for a run by itself. It takes the run and not its name, which says nothing. */
export const bigPlanOfRun = (run: Pick<HandoffPipelineRecord, "runWorkspace">, plans: readonly BigPlan[]): BigPlan | null =>
  plans.find((plan) => belongsToPlan(plan, run)) ?? null;

export interface PlaceOfScreen { threadId: string | null; workspaceRoot: string | null; hostId: string | null }

/** A project of BB may hold several sections, and the plan of one is none of another. The chat a plan was agreed on in shows it anyway. */
export const plansOfPlace = (plans: readonly BigPlan[], { threadId, workspaceRoot, hostId }: PlaceOfScreen): BigPlan[] => plans.filter((plan) =>
  (threadId !== null && plan.parentThreadId === threadId) || (plan.workspaceRoot === workspaceRoot && plan.hostId === hostId));

/** Of the actions the owner has. What only an agent can be refused stays English. */
const REFUSALS: Record<string, string> = {
  plan_not_found: "Этого плана больше нет.",
  plan_has_ended: "Этот план уже закончен.",
  plan_moved_on: "Пока вы решали, план ушёл дальше. Посмотрите на него ещё раз и нажмите снова.",
  plan_not_running: "План уже не идёт. Посмотрите его состояние.",
  plan_not_paused: "План уже не на паузе. Посмотрите его состояние.",
  part_not_found: "Этой части в плане больше нет.",
  part_is_at_work: "Над этой частью уже снова работают.",
  part_is_done: "Эта часть уже сделана.",
  plan_is_paused: "План на паузе. Сначала нажмите «Продолжить», потом ответьте.",
  needs_yes: "Всё уже проверено, и словами это не подтвердить. Нажмите кнопку на карточке плана, а если что-то нужно изменить, напишите агенту в чате.",
  part_begins_again: "Эту часть начали заново. Подождите, пока появится новое задание, и ответьте на него.",
  nothing_to_approve: "Эта часть уже не ждёт вашего «да».",
  question_changed: "Пока вы отвечали, вопрос изменился. Прочитайте его ещё раз и ответьте снова.",
};

export function planRefusal(answer: Pick<BigPlanAnswer, "reasonCode" | "message">): string {
  return Object.hasOwn(REFUSALS, answer.reasonCode) ? REFUSALS[answer.reasonCode]! : refusalWords(answer);
}

export interface PlanControl {
  action: Extract<BigPlanChangeCallInput["action"], "pause" | "resume" | "close">;
  label: string;
  /** What follows. */
  says: string;
  done: string;
}

export const PLAN_CONTROLS: Record<PlanControl["action"], PlanControl> = {
  pause: { action: "pause", label: "Пауза", says: "Начатое агенты закончат, а новое не начнётся.", done: "План поставлен на паузу. Начатое агенты закончат." },
  resume: { action: "resume", label: "Продолжить", says: "План пойдёт с того места, где остановился.", done: "План продолжен." },
  close: {
    action: "close", label: "Закрыть план", done: "План закрыт.",
    // The branch of a plan reaches the main one at its end only, see ADR-032.
    says: "Закрыть насовсем? Продолжить этот план потом будет нельзя. Готовые части сохранятся, но отдельно: в сам проект они не попадут.",
  },
};
