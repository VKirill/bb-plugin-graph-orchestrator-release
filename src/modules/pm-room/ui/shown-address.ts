/** An address as a person reads it. The link itself keeps the full one. */

const DIGITS = "abcdefghijklmnopqrstuvwxyz0123456789";

/** RFC 3492. A browser writes "открытки" as "xn--b1aghfjsd4g" and has no way back. */
function fromPunycode(written: string): string {
  const cut = written.lastIndexOf("-");
  const letters = cut > 0 ? Array.from(written.slice(0, cut)) : [];
  let code = 128, position = 0, bias = 72;
  for (let at = cut > 0 ? cut + 1 : 0; at < written.length;) {
    const before = position;
    for (let weight = 1, base = 36; ; base += 36) {
      const digit = DIGITS.indexOf(written.charAt(at++) || "?");
      if (digit < 0) throw new Error("no punycode");
      position += digit * weight;
      const threshold = Math.min(26, Math.max(1, base - bias));
      if (digit < threshold) break;
      weight *= 36 - threshold;
    }
    const count = letters.length + 1;
    let step = Math.floor((position - before) / (before === 0 ? 700 : 2));
    step += Math.floor(step / count);
    let rounds = 0;
    for (; step > 455; rounds += 36) step = Math.floor(step / 35);
    bias = rounds + Math.floor((36 * step) / (step + 38));
    code += Math.floor(position / count);
    position %= count;
    letters.splice(position++, 0, String.fromCodePoint(code));
  }
  return letters.join("");
}

function readableHost(hostname: string): string {
  const labels = hostname.split(".");
  // Only whole names of another script: "аpple.com" with a Russian "а" must not look like the real one.
  if (labels.at(-1)?.startsWith("xn--") !== true) return hostname;
  try {
    return labels.map((label) => label.startsWith("xn--") ? fromPunycode(label.slice(4)) : label).join(".");
  } catch {
    return hostname;
  }
}

function readableWay(way: string): string {
  try {
    const read = decodeURI(way);
    return /[\p{C}\p{Z}]/u.test(read) ? way : read;
  } catch {
    return way;
  }
}

/** "shop.ru/catalog" for "https://shop.ru/catalog", and "открытки.рф" for what the browser makes of it. */
export function shownAddress(url: string): string {
  const { hostname, port, pathname, search, hash } = new URL(url);
  const way = pathname + search + hash;
  return readableHost(hostname) + (port === "" ? "" : ":" + port) + (way === "/" ? "" : readableWay(way));
}
