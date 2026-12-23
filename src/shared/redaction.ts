/**
 * What may not be stored, logged, published or sent to a model: secrets, mail addresses and names of home folders.
 * One set of patterns for every module. Another place that needs it calls this file and writes no patterns of its own.
 *
 * From mild to strict: `redactSecrets` for names of files, `redactForLog`, `redactForProject` for what stays in the
 * history of a project, `redactForOutside` for memory and for questions to a model.
 */

import { SECRET_FORMS } from "./secret-forms";

const SECRETS_BY_FORM: readonly RegExp[] = [
  ...SECRET_FORMS.map(({ form, hidden }) => new RegExp((hidden ?? form).source, "g")),
  /\bAIza[A-Za-z0-9_-]{20,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
  /\bAuthorization["']?\s*[:=]\s*["']?(?:Basic|Token|Digest|ApiKey)\s+[^\s"']{6,}/gi,
  /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/:@"']*:[^\s/@"']+@/gi,
];
/** Also a key that was cut short. Only for texts: a short match may be the name of a file such as `sk-button-group`. */
const KNOWN_SECRETS: readonly RegExp[] = [
  ...SECRETS_BY_FORM, /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}\b/g,
];

/** One word that fills the rest of its line. */
const ONE_WORD = "[^\\s\"'`]{6,}[\"'`,;)}\\]]*[ \\t]*$";
/**
 * Header lines that carry a session, to the end of the line. "Owner authorization: repair both pages" is a sentence, so
 * what follows has to look like the value of a header.
 */
const SESSION_LINE = new RegExp(
  "\\b((?:set-)?cookie|(?:proxy-)?authorization)([\"'`]?\\s*[:=]\\s*)[\"'`]?(?:" +
    "(?:basic|bearer|digest|token|apikey|negotiate|ntlm|aws4-hmac-sha256)[ \\t]+\\S.*|[^\\s=;\"'`]+=\\S.*|[\\w-]+[ \\t]+[^\\s\"'`]{12,}[\"'`,;)}\\]]*[ \\t]*$|" +
    ONE_WORD + ")", "gim");
/** `max_tokens: 4096` and `tokenBudget: 200` are numbers of words, not keys. */
const COUNT_OF_TOKENS = "(?!token(?:s|[_-]?(?:budget|cap|count|limit|usage|max|min|total|window|size|length)[\\w-]{0,20})\\\\*[\"'`]?\\s*[:=]\\s*\\d{1,7}(?![\\w.-]))";
/** The colors and sizes of a design are called tokens too, a secretary keeps no secret, and the search for secrets is a check. */
const TOKEN = "(?<!(?:theme|design|colou?r|css|spacing)[ _-]?)token(?!i[sz])";
const SECRET = "secret(?!ar(?:y|ies)|[ _-]?scan)";
/** The nouns in their cases: neither "ключевое" nor "подключение". */
const IN_RUSSIAN = "(?<![а-яё])(?:парол(?:ь|я|ю|ем|е|и|ей|ям|ями|ях)|(?:ключ|токен)(?:а|у|ом|е|и|ы|ей|ов|ам|ами|ах)?)(?![а-яё])";
/** As connection strings write it. `PWD=/home/me` and "pwd: /home/me" are folders. */
const PWD = "pwd(?=\\\\*[\"'`]?\\s*(?:=\\s*[^\\s/~$]|:\\s*\\\\*[\"'`]))";
const SECRET_NAME = COUNT_OF_TOKENS +
  `(?:passw(?:or)?d(?!less)|(?<=_)pass(?![a-z])|passphrase|passcode|${PWD}|${SECRET}|${TOKEN}|api[_ -]?key|access[_ -]?key|private[_ -]?key|${IN_RUSSIAN})[\\w-]{0,400}`;
/** A text that was redacted before loses no more: its lines may have been joined since. */
const HIDDEN_ALREADY = "(?![ \\t]*[\"'`\\\\]*\\[redacted)";
const NAMED = `(${SECRET_NAME}\\\\*["'\`]?\\s*[:=])${HIDDEN_ALREADY}`;
/** Everything below a name that is indented or a list, as YAML and JSON write a long value or several. */
const NAMED_BLOCK = new RegExp(`${NAMED}[ \\t]*(?:[|>][-+\\d]*|\\\\*["'\`]|[\\[{(])?[ \\t]*(?:\\r?\\n(?:[ \\t]+|[-\\]})])[^\\n]*)+`, "gi");
/** Otherwise its whole line, or the next one when nothing follows the name: where a value ends cannot be told. */
const NAMED_LINE = new RegExp(`${NAMED}[ \\t]*(?:\\r?\\n\\s*)?[^\\s][^\\n]*`, "gi");
/** Up to the quote that is escaped like the first one: a password may hold a quote, and a JSON text may stand inside another. */
const QUOTED = "(?<escape>\\\\*)(?<quote>[\"'`])(?:(?!(?<!\\\\)\\k<escape>\\k<quote>)[^\\n])*(?<!\\\\)\\k<escape>\\k<quote>";
/** A dash inside a word such as `voice-token` begins no option. */
const COMMAND_VALUE = new RegExp(`((?<![\\w-])--?${SECRET_NAME}[ \\t]+)(?:${QUOTED}|\\S+)`, "gi");

/**
 * The value of `DB_PASSWORD=value` or `password: value1`; the name stays, so the text still says what it was about. After
 * a colon only a word with a digit counts: "password: see the settings" is a sentence. `looksLikePassword` looks closer.
 */
const NAMED_CREDENTIAL = new RegExp(
  `(${SECRET_NAME}["'\`]?(?:=|\\s*[:=]\\s*(?=["'\`]?[^\\s"'\`,;]*\\d))["'\`]?)[^\\s"'\`,;]{4,}(?:,[^\\s"'\`,;=]+(?![^\\s"'\`,;]*=))*`, "gi");
/** What people call a secret. "Ключ" alone is also the key of a table, and "tokens" are counted. */
const TYPED_NAME = `(?:passw(?:or)?d|passphrase|passcode|${SECRET}|${TOKEN}|api[_ -]?key|(?<![а-яё])(?:парол(?:ь|я|ю|ем|е|и)|токен(?:а|у|ом|е)?))`;
/** What stands between the name and the value, also with the marks of Markdown, in its tables and before a block of YAML. */
const TYPED_SIGN = "[\"'`]?[*_]{0,3}(?:[ \\t]*[:=]|[ \\t]+[–—-](?=[ \\t])|(?<=^[ \\t]*\\|[^|\\n]*)[ \\t]*\\|)[*_]{0,3}(?:[ \\t]*[|>][-+\\d]*(?=[ \\t]*\\r?\\n))?\\s*";
const TYPED_VALUE = new RegExp(`(?<name>${TYPED_NAME}${TYPED_SIGN})(?:${QUOTED}|(?<word>[^\\s"'\`,;|]{6,}))`, "gim");

/**
 * The one rule for a word behind "password:" in a text of a person: it is hidden when it does not look like a word. That
 * is a digit, a capital inside, a sign, or Latin letters behind a Russian name. Where it stands says nothing: "Password:
 * hidden" and "Password: sunshine" are the same to a program, and an instruction that is lost costs more than a password
 * anybody could guess. In quotes everything is a value. Code, files and names of such fields are none.
 */
function looksLikePassword(name: string, word: string): boolean {
  const bare = word.replace(/[.!?:)*_]+$/, "");
  if (bare.length < 6 || /[()<>[\]{}]|\.[a-z]{2,4}$/i.test(bare) || /^[a-z_$]*(?:passw|token|secret|api_?key)[a-z_$]*$/i.test(bare)) return false;
  return /\d|\p{Ll}\p{Lu}|[!@#$%^&*+]/u.test(bare) || (/[а-яё]/i.test(name) && /^[a-z]+$/i.test(bare));
}

/** A value in quotes, as JSON and code write it. */
const NAMED_QUOTED = new RegExp(`(${SECRET_NAME}\\\\*["'\`]?\\s*[:=]\\s*)(?:${QUOTED})`, "gi");
/** In the history of a project the address `git@host` names a repository, not a person. */
const MAIL_IN_PROJECT = /(?<![\w.+-])(?!git@)[\w.+-]+@(?:[\w-]+\.)+[a-z]{2,}(?![\w-])/gi;
const MAIL_ADDRESS = /(?<![\p{L}\p{N}._+-])[\p{L}\p{N}._+-]+(?:@|%40)[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/giu;
/** Also as it stands in a JSON log, with every separator twice. */
const WINDOWS_HOME = /\b[a-z]:[\\/]+(?:users|documents and settings)[\\/]+[^\\/\r\n"'`]+/gi;
const HOME_FOLDER = /(?<![\w.~-])(?:[A-Za-z]:)?[\\/](?:Users|home)[\\/][^\\/\s"'`<>|:]+/g;

const JUST_HIDDEN = "\u0000hidden\u0000";

/**
 * Without passwords, keys and sessions. `hide` gets the name in front of a value, so the text can still say what it was
 * about; it is empty for a secret that is known by its form. Call it before lines are joined and before the text is cut:
 * a value ends with its line, and half a key is not recognised any more.
 */
export function hideCredentials(text: string, hide: (name: string) => string): string {
  // Whole keys and addresses with a login go first: what follows would take pieces out of them and hide the rest.
  // What they leave is no mark of an earlier redaction: a second password may stand behind the first one.
  const known = KNOWN_SECRETS.reduce((result, pattern) => result.replace(pattern, JUST_HIDDEN), text);
  const named = (_match: string, name: string): string => hide(name);
  return known
    .replace(SESSION_LINE, (_match, name: string, sign: string) => hide(name + sign))
    .replace(NAMED_BLOCK, named).replace(COMMAND_VALUE, named).replace(NAMED_LINE, named)
    .replaceAll(JUST_HIDDEN, () => hide(""));
}

/** Whether a text would lose something. For a text that is refused as a whole instead of being repaired. */
export function holdsCredential(text: string): boolean {
  let found = false;
  hideCredentials(text, (name) => {
    found = true;
    return name;
  });
  return found;
}

/** A word too many may be missing in what is stored or asked, a password may not be in it. */
export function redactForOutside(text: string, mark = "[redacted]"): string {
  return hideCredentials(text, (name) => name + mark)
    .replace(MAIL_ADDRESS, "[email]").replace(WINDOWS_HOME, "~").replace(HOME_FOLDER, "~");
}

/** One line of at most so many characters. Both steps come after the redaction, for the reason given there. */
export function excerptForOutside(text: string, maxChars: number, mark?: string): string {
  return shorten(redactForOutside(text, mark).replace(/\s+/g, " ").trim(), maxChars);
}

export function shorten(line: string, maxChars: number): string {
  return line.length <= maxChars ? line : line.slice(0, maxChars - 1).trimEnd() + "…";
}

/** Whether the name of a field makes its value a secret, whatever else the value holds. */
function saysItIsSecret(name: string, value: string): boolean {
  let isSecret = false;
  hideCredentials(name + "=" + value, (hidden) => {
    isSecret ||= hidden !== "" && (name + "=").endsWith(hidden);
    return hidden;
  });
  return isSecret;
}

/** The same for a structure: a text is redacted, and everything below a field whose name says that it is a secret goes. */
export function redactValueForOutside(value: unknown, name = "", isBelowSecret = false): unknown {
  // As it stands: a number may be a count of tokens, and `pwd` a folder.
  const shown = typeof value === "string" ? value.trim().split("\n", 1)[0]!.slice(0, 200) : typeof value === "number" ? String(value) : "x";
  const isSecret = isBelowSecret || saysItIsSecret(name, shown);
  if (typeof value === "string") return isSecret ? "[redacted]" : redactForOutside(value);
  if (typeof value === "number") return isSecret ? "[redacted]" : value;
  if (Array.isArray(value)) return value.map((entry) => redactValueForOutside(entry, name, isSecret));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactValueForOutside(entry, key, isSecret)]));
}

/** For names of files and other short text that leaves the machine. Call it before shortening the text. */
export function redactSecrets(text: string): string {
  return SECRETS_BY_FORM.reduce((result, pattern) => result.replace(pattern, "[redacted]"), text);
}

/** For the log: errors of other programs may quote a password, and the rest of their text is what helps to find the cause. */
export function redactForLog(text: string): string {
  return redactSecrets(text).replace(SESSION_LINE, "$1$2[redacted]").replace(NAMED_QUOTED, "$1[redacted]").replace(NAMED_CREDENTIAL, "$1[redacted]");
}

/** For text that stays in the history of a project, which may be public. Call it before shortening the text. */
export function redactForProject(text: string): string {
  return redactForLog(text)
    .replace(TYPED_VALUE, (match, ...found) => {
      const { name, word } = found.at(-1) as { name: string; word?: string };
      return word === undefined || looksLikePassword(name, word) ? name + "[redacted]" : match;
    })
    .replace(MAIL_IN_PROJECT, "[email]").replace(HOME_FOLDER, "~");
}
