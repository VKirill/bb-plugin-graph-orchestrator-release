/**
 * The same sentence with another dash, quote, comma, case or full stop is the same sentence. Signs that carry a meaning stay:
 * "скидка > 20%" and "скидка < 20%" are two. The stars of Markdown carry none.
 */
export function comparableWords(text: string): string {
  return text.normalize("NFKC").toLowerCase().replaceAll("ё", "е")
    .replace(/\*+|__/g, "").replace(/[«»"“”„'’`,;:!?…()[\]]+|(?<=\s|^)[-–—]+(?=\s|$)|\.(?=\s|$)/gu, " ").replace(/\s+/g, " ").trim();
}
