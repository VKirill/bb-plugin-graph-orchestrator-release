/**
 * What an agent learns when its session is started anew in the middle of a chat. BB hands over the new tools and
 * instructions every time; what becomes of them is up to the program behind it. Read in the code of BB 0.52.0 and in the
 * protocol of Codex 0.180.0 and of the Muse connector, and tried with Claude, Codex, Gemini and an ACP agent on 2026-12-23.
 */
export type SessionHears = "all" | "tools" | "nothing";

export function sessionHears(providerId: string | null): SessionHears {
  // Its resume knows no tools and keeps the instructions the chat began with.
  if (providerId === "codex") return "nothing";
  // It cannot go on with an earlier session: a new one would begin without the history of the chat.
  if (providerId === "muse") return "nothing";
  if (providerId === "claude-code" || providerId === "pi") return "all";
  // BB writes instructions for an ACP agent into the first message of a chat only.
  return "tools";
}
