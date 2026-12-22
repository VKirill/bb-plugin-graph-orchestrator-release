# ADR-013: Stage Results Come in a Form, Text Is the Way Out

- **Date:** 2026-12-22
- **Release:** v1.12.0
- **Builds on:** [ADR-010](ADR-010-autonomous-closing-rounds.md), [ADR-012](ADR-012-task-cards-and-route-by-files.md)

## Status

Accepted

## Context

An agent of a run ended its last message with lines such as `HANDOFF_STATUS: pass`, and the plugin searched them with patterns.

- **Spelling became meaning.** `**HANDOFF_BLOCKERS:** []` in bold was read as a finding. Nobody could repair it, so it used up the repair rounds. v1.11 answered with more patterns, and the owner rightly refused that way.
- **Words stopped runs.** A finding such as "shows CAPTCHA required to a signed-in user" matched the pattern for a missing login, and the run waited for the owner. Four recorded findings of one run would have done so.
- **Mistakes came back too late.** A contradiction, for example a pass with findings, was seen only after the agent had ended. Asking again cost a new agent.

Other systems hand in fields: Nick's orchestrator passes the verdict and the number of findings, SMA a file with a strict schema. Hive searches words like we did and carries the same kind of repair patterns.

## Decision

An agent of a run hands in its result with one tool, `graph_orchestrator_submit_result`. The plugin checks the fields at once and answers while the agent still works: taken, or what to correct.

- **One tool, and only for stage chats.** BB asks the plugin per chat which tools to show. A chat of a run gets this one with the fields of its stage and none of the tools that start runs. The stored stage decides, not the notes of the chat, because its agent could change those. Every other chat keeps its tools and never sees the form. A limited agent outside a run gets none of the orchestrator's tools.
- **Contradictions are refused with the reason:** a pass with findings, a refusal without any, an owner stop without the sentence that says what is needed, a lane that does not fit the status, a plan without tasks or with a broken order. A plan that is only too large passes after two refusals, and the planner does not send it back again: a slow run is better than none.
- **The last form counts.** A refused form cancels an earlier one, because the agent has just said that the earlier one is no longer right. This holds for a misshapen form too, so the plugin checks the shape itself instead of BB.
- **The form beats the text beside it.** The last message stays the report for the next stage.
- **Only the field `stopReason` stops a run for the owner.** It is stored with the stage. Words are searched only when an agent left the field out.
- **An answered stop is over.** When the owner continues or advances the run, what the ended agents asked for is marked as answered. Without that, a stored stop returned with every agent that finished. If the thing is still missing, the next agent says so itself.
- **A repeated stage starts in a new chat.** The same key would bring back the ended chat, and its old answer would be read as the new one.
- **The lines stay as the way out** for agents that BB starts without tools of a plugin. No new patterns are added for them.

### Rejected

- **A strict file in the working copy.** Reviewers cannot write files since ADR-011, and a wrong file is still found only after the end.
- **Asking a small model to read the text.** It costs a call per answer and still guesses.
- **Removing the lines.** One provider refuses limits for its agents and may start them without the tool. Its runs would stop.

## Consequences

- New table `handoff_stage_results` and column `owner_stop_json` in `handoff_stage_threads`. Both are added when the database is opened; older rows read as "said nothing".
- Each stage prompt names the tool once and the lines once, as the exception.
- Friction with tools is a field of the form as well.

## Known limits

- When an agent hands in a form and its chat then fails, the stage is repeated, although the form was good.
- A chat replaced after a machine fault keeps its limits by its own notes, because its stored row now belongs to the new chat. It would have to be resumed and its notes removed to get more tools.
- A form can be well-formed and wrong. The checks, the reviewers and the judge stay.
