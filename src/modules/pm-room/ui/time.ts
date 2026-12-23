import { useEffect, useState } from "react";
import { plural } from "./run-words";

/** "5 ч 20 мин", from two days on "2 дня 3 ч". Never less than a minute: the clock of the hub may be ahead of this one. */
export function lengthInWords(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const parts = days >= 2 ? [plural(days, "день", "дня", "дней"), hours % 24 === 0 ? "" : String(hours % 24) + " ч"]
    : [hours === 0 ? "" : String(hours) + " ч", minutes % 60 === 0 ? "" : String(minutes % 60) + " мин"];
  return parts.filter((part) => part !== "").join(" ");
}

/** The time goes on also while nothing else changes on the screen. */
export function useNow(isRunning = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!isRunning) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [isRunning]);
  return now;
}
