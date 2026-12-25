/** What the owner can do with a v2 run: pause, resume, continue (+1 round), release PR, or close. */
import type { V2ControlAction, V2RunActionOutput, V2RunRecord } from "@/src/contracts/v2-schemas";
import { refusalWords, STOP_REASON_WORDS, waitsForRelease } from "./run-words";
import type { ActionResult } from "./target-data";

export interface V2RunControl {
  action: V2ControlAction | "release";
  label: string;
  says: string;
  done: string;
  asks?: { question: string; yes: string };
}

export interface V2OwnerDecision {
  heading: string;
  question: string | null;
  blockers: readonly string[];
}

export interface V2RunControls {
  decision: V2OwnerDecision | null;
  controls: readonly V2RunControl[];
}

const PAUSE: V2RunControl = {
  action: "pause",
  label: "Пауза",
  says: "Текущий шаг закончится, следующий не начнётся.",
  done: "Работа поставлена на паузу.",
};

const RESUME: V2RunControl = {
  action: "resume",
  label: "Продолжить",
  says: "Работа пойдёт с того места, где остановилась.",
  done: "Работа продолжена.",
};

const CONTINUE: V2RunControl = {
  action: "continue",
  label: "Продолжить (+1 круг)",
  says: "Разрешить ещё один круг работы с учётом вашего ответа.",
  done: "Работа продолжена.",
};

const DELIVER: V2RunControl = {
  action: "continue",
  label: "Доставить",
  says: "Разрешить доставку изменений только для этой работы.",
  done: "Доставка разрешена.",
};

const CLOSE: V2RunControl = {
  action: "close",
  label: "Закрыть",
  says: "Работа остановится насовсем, сделанные файлы останутся.",
  done: "Работа закрыта.",
  asks: { question: "Закрыть работу насовсем?", yes: "Да, закрыть" },
};

function releaseControl(run: V2RunRecord): V2RunControl {
  const goesLive = run.delivery?.pullRequest?.goesLive === true;
  return {
    action: "release",
    label: "Выложить",
    says: goesLive
      ? "Изменения войдут в основную ветку и выйдут в продакшен."
      : "Изменения войдут в основную ветку проекта.",
    done: "Выложено в основную ветку.",
    asks: { question: "Выложить прямо сейчас?", yes: "Да, выложить" },
  };
}

export function controlsOf(run: V2RunRecord): V2RunControls {
  switch (run.status) {
    case "running":
      return { decision: null, controls: [PAUSE, CLOSE] };
    case "paused":
      return { decision: null, controls: [RESUME, CLOSE] };
    case "completed":
      return { decision: null, controls: waitsForRelease(run) ? [releaseControl(run)] : [] };
    case "failed":
    case "closed":
      return { decision: null, controls: [] };
    case "awaiting_human": {
      const heading = run.stopReason === null ? "Работа ждёт вашего решения" : STOP_REASON_WORDS[run.stopReason];
      const question = run.data.ownerNeed ?? run.error;
      const blockers = run.data.blockers.map((b) => b.problem);
      return {
        decision: { heading, question, blockers },
        controls: [run.stopReason === "delivery_approval" ? DELIVER : CONTINUE, CLOSE],
      };
    }
  }
}

export function resultOfControl(control: V2RunControl, answer: V2RunActionOutput): ActionResult {
  if (!answer.ok) return { ok: false, error: refusalWords(answer) };
  if (control.action === "release") return { ok: true, notice: control.done };
  if (answer.run?.status === "awaiting_human") {
    return { ok: false, error: "Работа остановилась снова. Прочитайте, что теперь нужно." };
  }
  if (answer.run?.status === "failed") {
    return { ok: false, error: "Работа остановилась с ошибкой." };
  }
  return { ok: true, notice: answer.run?.status === "completed" ? "Работа завершена." : control.done };
}
