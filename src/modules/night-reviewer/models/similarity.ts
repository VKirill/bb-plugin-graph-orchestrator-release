export interface NightLessonTextual {
  id?: string;
  lessonId?: string;
  title: string;
  cause: string;
  rule: string;
}

const STOP_WORDS = new Set(
  "the a an and or of to in on for with by is are be must not never when if that this it its as at from into before after every each any all only do does no use via than then than".split(" "),
);

function compact(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

export function lessonTokens(value: string): Set<string> {
  return new Set(
    (compact(value).toLowerCase().match(/[a-z\u0400-\u04ff0-9]{3,}/g) ?? [])
      .filter((token) => !STOP_WORDS.has(token))
      .map((token) => token.slice(0, 6)),
  );
}

export const tokens = lessonTokens;

export function overlap(a: string, b: string): number {
  const left = lessonTokens(a);
  const right = lessonTokens(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const token of left) {
    if (right.has(token)) shared += 1;
  }
  return shared / Math.min(left.size, right.size);
}

export function lessonText(lesson: NightLessonTextual): string {
  return `${lesson.title}. ${lesson.cause}. ${lesson.rule}`;
}

export function nearest(
  lesson: NightLessonTextual,
  book: readonly NightLessonTextual[],
  count = 6,
): Array<{ id: string; s: number }> {
  return book
    .map((candidate) => ({
      id: candidate.lessonId ?? candidate.id ?? "",
      s: overlap(lessonText(lesson), lessonText(candidate)),
    }))
    .sort((a, b) => b.s - a.s)
    .slice(0, count);
}

export function nearestLessons<T extends NightLessonTextual>(
  lesson: NightLessonTextual,
  book: readonly T[],
  count = 6,
): Array<{ lesson: T; score: number }> {
  return book
    .map((candidate) => ({
      lesson: candidate,
      score: overlap(lessonText(lesson), lessonText(candidate)),
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, count);
}

export function normalizeJudgeQuote(value: unknown): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9\u0400-\u04ff]+/g, " ")
    .trim();
}

export function isJudgeQuoteGrounded(quote: string, candidate: NightLessonTextual): boolean {
  const normalizedQuote = normalizeJudgeQuote(quote);
  return (
    normalizedQuote.length > 8 &&
    normalizeJudgeQuote(`${candidate.rule} ${candidate.title}`).includes(normalizedQuote)
  );
}
