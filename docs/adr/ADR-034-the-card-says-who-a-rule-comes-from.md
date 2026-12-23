# ADR-034: The Card of a Project Says Who a Rule Comes From

- **Date:** 2026-12-23
- **Release:** v1.23.0
- **Extends:** [ADR-025](ADR-025-one-setup-and-an-architecture-to-strive-for.md) (one setup), [ADR-030](ADR-030-a-section-stands-on-its-own.md) (a section stands on its own)

## Status

Accepted. The owner asked for one readable place with what a project is, where it is found and what agents may not do.

## Context

On 28 August an agent planned a free trial photo for guests and noted that a law might matter: "needs a decision of the owner". Later notes said "only after a lawyer". Until December that sentence was copied into six files, and the first setup of this plugin carried it over as a No-Go. The photo had been live all the time. The owner found the ban by accident and had never heard of it.

A search finds words like "never" and "must not" in almost 1,600 text files of that one project. No file says who a sentence comes from, so an agent cannot tell a ban of the owner from a thought of another agent, and it follows both.

## Decision

- **A rule holds when the owner said it, agreed to it at a setup, or pressed "Оставить".** Everything else is a proposal. It stands on the card for the owner to look at and is not told to the agents of a run.
- **The program finds out who said something, not the agent.** An agent hands in the sentence of the owner it relies on, and the program looks it up in what BB keeps of the chat the agent works in: messages whose sender is the owner, and answers they pressed, on the cards of the agent as well as on those BB draws for agents without any (Gemini, Devin, Pi). The question above an answer proves nothing, for whoever presses "Нет" did not say it; it is only shown beside the answer. A sentence has to be whole, because "запрещать пробные фото" stands in "не надо запрещать пробные фото" too, and a rule in quotes is only named by the sentence around it. What is not found only proposes. A BB that does not say who sent a message proves nothing, so there every rule waits for a press.
- **The latest decision of the owner counts.** With every line the hub keeps when they decided about it last. Words from before a press change nothing any more, so an agent that repeats itself does not bring back what was taken off. A setup counts as such a decision about all rules, with one exception: what the owner took off themselves stays off, because agents carry the No-Gos of the notes over with every step of a setup.
- **The hub keeps the rules, not a file of the project.** An agent can write any file and would confirm its own rule there. A setup writes its rules to the hub as well; the page for agents keeps a copy for whoever works without this plugin. A line that stands only in a file is shown with "nobody knows who decided this" and holds as it did before, because dropping it unasked could cost more than keeping it.
- **One rule has one line, in both of its wordings,** the owner's and the one for agents, and is known by either. Before, the two were lists nobody compared: a rule taken off in Russian went on in English. The page is told to agents only as far as the card does not know a line of it, and the generated rules page names no No-Go any more. A rule that is worded anew stays the same line and is known by its earlier words too.
- **A rule that was taken back stays known.** No agent can propose it again, and the agents of a run are told that it binds nobody, because the files may still say it. Clearing the files is a request to an agent, one press away.
- **Every agent of a run gets each rule whole.** The rules together have a limit where they are made, 2,000 characters, at a setup too. They stand beside the borders of the role, where a long task cuts nothing, and come from the hub, so a machine that does not answer leaves no agent without them.
- **A program in several folders has one card.** What a folder had written down before the repository around it was set up stays readable on it, and when both say the same the later decision counts.
- **At night the chats of the day are read once for each card.** The model only picks; the program drops every address and sentence that does not stand in a message, and even found words only propose, because the model may have misread them. A chat of which nobody can say the folder is left out.

### Rejected

- **Letting an agent mark a rule as "said by the owner".** That is how the lawyer got in.
- **A file for the card.** It would travel with the repository, but whoever can write it can confirm.
- **Searching all documents for bans by program.** The words are everywhere, also in the instructions of other tools. The agent of the setup reads the notes that matter and gives file and day.
- **Asking the owner about each finding.** It is something to look at when they are there anyway: a small number on the tab.

## Known Limits

- That a sentence was said does not prove that the rule follows from it. The card shows the sentence beside the rule.
- A project set up by 1.20 to 1.22 has the owner's words and those for agents in two lists nobody paired. A rule taken off there is told as taken back "in these or in other words", and the page still lists its English line until the files are cleared or the setup is checked again.
- An agent that sends messages through BB's command line under the owner's name is taken for the owner, as everywhere in BB.
- A rule in AGENTS.md is followed by whoever reads that file, whatever the card says. Until the file is cleared, only the agents of a run are told that it was taken back.
- The card belongs to a folder on a machine. A project that moves to another machine takes along what the setup wrote, not what came later.
