/**
 * Keys that are recognised by their form alone. One list for what must not be committed and for what is hidden in texts.
 * Only forms that are never anything else belong here: a hit stops a run. Rules about names of values are in
 * `redaction.ts`, and so are browser keys such as Google's, which every visitor of a page may read.
 */
export interface SecretForm {
  name: string;
  form: RegExp;
  /** What a text loses, when that is more than the form. */
  hidden?: RegExp;
}

export const SECRET_FORMS: readonly SecretForm[] = [
  { name: "AWS access key", form: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub token", form: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{24,}\b/ },
  { name: "GitHub fine-grained token", form: /\bgithub_pat_[A-Za-z0-9_]{20,}/ },
  { name: "OpenAI/Anthropic API key", form: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}\b/ },
  // In an address of the Bot API the word "bot" stands right before the number.
  { name: "Telegram bot token", form: /(?<!\d)\d{8,10}:AA[A-Za-z0-9_-]{33}(?![\w-])/ },
  { name: "Stripe live key", form: /\b[sr]k_live_[A-Za-z0-9]{16,}\b/ },
  {
    name: "Private key block", form: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    hidden: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/,
  },
];

/** Whether a file by this name holds the real values of an environment. Examples are there to be shared. */
export function isPrivateEnvironmentFile(file: string): boolean {
  const name = file.slice(Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1);
  return /^\.env(?:\..+)?$/i.test(name) && !/\.(?:example|sample|template|dist)$/i.test(name);
}

export const PRIVATE_ENVIRONMENT_FILE = "private environment file, keep it out of git";
