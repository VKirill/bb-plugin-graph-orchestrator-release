# ADR-033: Models Nobody Chose Are Picked by the Program

> [!NOTE]
> **Superseded in part by [ADR-037](ADR-037-deep-overhaul-model-inversion-and-lean-loop.md).** Open roles that write or read code now ask for `medium` effort, a fast model is preferred for writing, and the stronger repair goes to a strong model of the second company while the writer's company reads it. Planning, talk and texts keep `high`.

- **Date:** 2026-12-23
- **Release:** v1.22.0
- **Extends:** [ADR-001](ADR-001-server-driven-handoff-and-model-inversion.md) (author and reader come from different companies)

## Status

Accepted. The owner asked that somebody who installs the plugin finds the models chosen already, by the providers BB has.

## Context

All 17 roles start empty. An empty role was answered by a neighbouring role if that one was set, otherwise by nobody, and BB then took the default model of the chat. For a new user that meant one model for every agent, so whoever wrote the code also read it. The rule the plugin rests on did not hold for anybody who had not opened the settings.

BB calls every provider `available` and lists its models, whether somebody is signed in or not. Seen on a clean BB 0.52.0: Claude Code and Codex both `unauthenticated`, both with a full list of models. `system.providerStates` tells them apart, on stock BB too.

## Decision

- **An empty role is filled at the moment it is needed, and nothing is stored.** Empty means "the program picks". A provider somebody signs out of, one that is added, or a newer model needs no change of the settings, and there is no first start that could be missed.
- **Only providers somebody is signed in to count.** Claude Code and Codex come first, the others in the order of BB.
- **Of each provider only the model it recommends itself.** Pi lists 531 models and Hermes 338; the first of another company in such a list may be old, weak or unpaid.
- **The first usable provider writes and talks, the first one of another company checks.** If the owner chose the coder, the reader is another than that one. With one company it does both, and the settings say so.
- **All who write code follow the one the owner chose for writing:** the coder, or else the first of the other writing roles that is chosen. With only the coder on Codex the frontend and the repairs went to Claude at first, and so did every review: two companies were there, and Claude read its own work without a warning. A choice leads the others only while somebody is signed in to its provider. The stronger repair takes the same model with more thought, for which the provider of the writer is asked as well. A mix the owner sets on purpose stays; when it leaves one of the writers without a reader of another company, the settings say so for that one too.
- **What the first repair could not solve goes to the same company with more thought.** A third company there would leave nobody independent to read the repair.
- **If BB does not answer, BB decides,** as before.

The table of neighbouring roles is gone. It gave the frontend the model of the code reviewer, which is the company that then reads the result.

### Rejected

- **Writing the choice into the settings at the first start.** It ages with the first new model, and nobody could tell a choice of the owner from one of the program.
- **A list of good models in the plugin.** It would need a release for every new model.
