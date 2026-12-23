# ADR-036: Screens Ask for Little and Keep What They Know

- **Date:** 2026-12-23
- **Release:** v1.24.0
- **Extends:** [ADR-030](ADR-030-a-section-stands-on-its-own.md) (whose data a screen shows), [ADR-034](ADR-034-the-card-says-who-a-rule-comes-from.md) (the card of a project)

## Status

Accepted. The owner sent a picture of the panel on his phone that said "Узнаём, что сейчас происходит…" and nothing else, and was sure that more data travels than is needed. He was right.

## Context

Measured in a real browser, as a phone with 120 ms to the server, 4 Mbit/s and a quarter of the speed of a Mac, on a copy of the live data (50 runs):

- The tab "Сейчас" asked ten questions before it showed a word: the list of runs seven times by status, plans, proposals and the project. BB answers over HTTP/1.1, so a browser sends six at a time.
- 82% of the list were the tasks and goals written for agents. No screen shows them. All projects: 537 KB.
- Nothing was kept. Going back to a tab began with an empty screen and asked everything again.
- Every step of a run sent the whole run with the reports of all its stages to every open window of BB: 39 KB on average, 111 KB for the largest, several times a second. The windows read the id of the run and asked again.
- The project was read from its machine each time: four questions one after another, 300 ms.

## Decision

- **One answer for all work** (`workGet`): runs, plans and proposals, without the texts for agents. The screen names the version it has, and when nothing has changed the answer is 79 bytes.
- **"Nothing has changed" is found out by the database, not by the code that writes.** SQLite counts what was written over the one connection of the plugin. While the count stands still the last answer goes out unread; when it moves the answer is built anew and compared by its content. So no write can be forgotten.
- **What a screen knows outlives it** (`shelves.ts`, read through `target-data.ts`). It stands under the kind of data and the target, all screens share it, and whoever comes back sees it with the first picture while the latest is read behind it. Screens that open together ask once.
- **Events only name what changed.** They hold less than 400 bytes, a test weighs them. News of another project are not asked for, many within a moment are read once, and a hidden page waits until it is seen.
- **Whoever may have missed something asks.** BB tells news only to those who are connected at that moment and does not repeat them. So everything on the screen is asked for when the page is seen again and when BB is reached again, and what came while no screen was there is read by the next one that opens.
- **A write says what it was meant for, and the hub decides.** Closing a run names the state it was shown for: a question the owner has not seen is shown first. A change made on the screen of a project that showed the common settings is refused when the project has its own by now, because it would reach every project.
- **What is likely to be needed is read while nobody waits:** work and project when a chat is opened, the settings while the first tab is looked at, the page of all projects some seconds after BB has opened. The machine of a project is asked only in chats with the orchestrator, or when a finger touches the icon.
- **The project goes out at once as it was, and its machine is asked behind it.** The screens hear of it only when something is different. Every change made through this plugin empties that store first, so nobody sees what they have just changed as it was. Agents and writes always ask the machine. An answer that was cut short because the screen went away is not kept.

## Result

| | 1.23.3 | 1.24.0 |
|---|---|---|
| Panel, first opening | 799 ms, 10 questions, 66 KB | 26 ms, 3.5 KB |
| Back to "Сейчас" | 559 ms, 9 questions, 65 KB | 12 ms, 1 question, 0.3 KB |
| "Настройки" | 311 ms | 9 ms |
| "Работы", coming back | 734 ms, 8 questions, 157 KB | 28 ms, 1 question, 0.3 KB |
| An event of a run | 39 KB | under 0.4 KB |

### Rejected

- **Keeping the lists in the browser between visits of BB.** They hold what the owner works on, and reading them ahead costs one small answer.
- **Marking lists as changed where the code writes.** There are more than thirty such places, and the next one would be forgotten.
- **Sending the change itself in an event.** Every window would get it, also those that show nothing of it.

## Known Limits

- For a moment a screen may show what was true when it was last looked at. A button names the state it was shown for, and the hub refuses it when the run has moved on (v1.18.0). Closing a run that is at work is not refused: it changes all the time, and its files are kept.
- A file of a project changed by hand is seen with the second look at it: the first answer is the earlier one, and the screen is told a moment later.
- A saved idea or a change of a card makes every open screen of a project look once, also that of another project: several projects of BB may hold the same folder.
- The project of a chat in which the orchestrator takes no part is read when the icon is touched, so its window still takes the way to the machine once.
