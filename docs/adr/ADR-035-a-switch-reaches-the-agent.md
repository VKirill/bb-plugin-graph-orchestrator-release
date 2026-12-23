# ADR-035: A Switch in a Chat Reaches Its Agent With the Next Message

- **Date:** 2026-12-23
- **Release:** v1.23.1, each model since v1.23.2
- **Extends:** [ADR-008](ADR-008-routing-coder-diet-code-intel-and-sdk.md) (lifecycle hooks of BB)

## Status

Accepted. Found in a trial of the setup by a real agent, on the settings of the owner.

## Context

The owner has the orchestrator switched off for new chats. He presses "Подключить проект", and the agent of the new chat answers that he has to press an icon first. He presses it, writes "готово", and the agent says that the icon is still off.

The second answer is the way BB works: an agent gets its tools and instructions when its session starts, and a running session keeps them. So the icon, "Прожарка" and "Идеи" did nothing in a chat that was already going, until BB happened to start its session anew.

## Decision

- **The hub looks at every message before an agent gets it,** through the hook `message.dispatch` of BB. This is the one moment at which a new chat exists and its session does not.
- **The text of a button is a yes to the orchestrator.** A message of the owner that holds the whole text of a button which cannot be carried out without its tools switches it on for that chat. What new chats begin with stays as the owner left it. Words about the orchestrator, the same text from another chat, and what a plugin adds for the agent only switch nothing on.
- **A chat whose settings changed gets a new session with its next message.** The message waits in the queue of the chat for a moment, the session is let go, and the message starts a new one with the same history.
- **Only an idle chat is let go, and nothing is lost with it.** BB asks about a message as soon as it is written, also while a turn runs, and calls both a start of a turn. So the state of the chat decides, and it is read again right before the stop. A failed chat, a command left running, a card nobody has answered or a machine that is away keep the session; the change then waits for a later message, also over a restart of the hub.
- **No message goes ahead of a stop that is still on its way.** BB repeats a stop that finds a turn, and would interrupt the answer to that message. BB itself gives up after four minutes at most; until then the queue shows the reason. A message written meanwhile does not go ahead of the one that waits.
- **What a new session tells an agent depends on the program behind it,** and that stands in one place, `core-bridge/models/session-hears.ts`. Claude and Pi get the new tools and instructions. ACP agents, such as Devin, Grok and Gemini, get the tools and keep the instructions of the first message. Codex takes neither: its resume has no field for tools, and it keeps the instructions the chat began with. Muse cannot go on with an earlier session at all. So:
  - What a chat is told while the orchestrator is off stays true when it is switched on: it is off when `graph_orchestrator_pm_passport` cannot be found, also not with the search BB puts before long lists of tools, and once it is there it hands over the instructions that hold now (`howToWork`).
  - In a chat with Codex or Muse that has begun, the switch cannot be turned. The window of the icon says why, and "Подключить проект" opens a new chat there.
- **A chat goes on the way it began.** With its first message it keeps the switches that hold for new chats at that moment; a chat from before v1.23.2 does so with its next one. They are deleted with the chat. Before, turning the icon off for the next chat also took the orchestrator from every older chat that had never turned it itself.
- **The hook answers from memory and never throws.** BB fails a message when a hook throws or thinks for ten seconds, in every chat of the owner. The switches of all chats are therefore read when the plugin starts.

### Rejected

- **Starting the session anew at the moment of the press.** The owner may send a message in the same second, and stopping the chat would interrupt it.
- **Letting a message through after eight seconds.** That was the first version. The stop went on in the background and could cut off the answer.
- **Turning the default on.** It is the owner's choice for all new chats.
- **Letting the agent explain it.** That was the state before: two messages, and the second one was wrong.

## Known Limits

- While a command of the agent runs in the background or a card is open, the agent goes on with its old tools, and each message waits about a second for another try.
- A message sent into a running turn, with "send now", or by editing an earlier one does not pass this way.
- BB does not tell the hook that a new message is scheduled: the text of a button switches the chat on when it is scheduled, even when it is deleted later. The icon shows it.
- BB loses the sender of a message that a plugin puts into the queue of a chat, and of one an agent queues for its own chat. Both count as written by the owner, as everywhere in BB.
- Between a question of BB and its next step there is a moment nobody can see: a turn or a card that begins in the same fraction of a second as the stop is ended by it. That needs a second sender in one chat at that moment.
- Two queued messages the owner has put into another order by hand go out in the order they were written, once, when a switch was turned as well.
- On a card with several questions BB does not say whether an answer was pressed or typed. Whoever types exactly what stands on a button counts as having pressed it.
- "Прожарка" and "Идеи" turned in the middle of a chat reach an ACP agent only when it asks the passport again. The window of the icon says so.
- An ACP agent nobody has tried may be unable to go on with an earlier session. BB then says in the chat that it begins without its history.
- A chat with Codex whose first message is still waiting, or whose context was cleared, could take a change; the window sends the owner to a new chat all the same.
- After a new session the provider reads the history once without its cache.
