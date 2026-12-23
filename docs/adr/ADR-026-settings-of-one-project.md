# ADR-026: What Differs From Project to Project Is Kept by the Hub or Asked of the Project

- **Date:** 2026-12-23
- **Release:** v1.20.0
- **Corrects:** [ADR-002](ADR-002-managed-worktrees-and-git-delivery.md) (one main branch for all projects)

## Status

Accepted. Since v1.22.0 a section of a project of BB has these settings, not the whole project, see [ADR-030](ADR-030-a-section-stands-on-its-own.md).

## Context

All projects shared one record of settings. Two things went wrong:

- **The main branch was `main` everywhere.** In a project on `master` a run started from the main branch without knowing it, took it for a branch the owner works on, joined the work into it and sent it to the server, also with the setting "open a pull request". Reproduced on real repositories for three of the four ways of delivery. 9 of 107 repositories of the owner have another main branch.
- **A change of the settings reached runs at work.** They were read again at the delivery.

The owner wanted to choose in the side panel whether the common settings hold or the project's own.

## Decision

- **Git says which branch is the main one,** at the start of a run: what the server calls its default, or the only usual name of a project without a server. A name the owner set for the project goes first and has to exist; otherwise the start is refused before an agent costs money.
- **What was found out at the start is no decision.** Only a branch somebody named is kept with the run. Everything else is asked again at the delivery, because the server may have been silent at the start or the branch may have got another name since. A guess once became the target of a merge that way.
- **The main branch takes work only by a merge that was asked for,** whatever the settings call the target. What might be the main branch counts as such: while the server does not say it, nothing is sent into a branch the owner works on, and a merge only sends the run's own branch. The rule is one pure function, `planDelivery`, and its test walks through every combination.
- **How a run is delivered is fixed when it starts** and kept with it, also for a run in the owner's folder.
- **The hub keeps for each project whether it follows the common settings,** and of its own only what differs. A change of the common ones reaches everything the project left alone. Whoever reads settings for a run has to say for which project; the types demand it.
- **`.ai-factory/config.yaml` is only read,** for the places of the notes.

## Rejected

- **A settings file in the project,** as AI Factory has it. An agent or a pull request can change it, and with it the way its own work is delivered.
- **A full copy of the settings for each project.** Every later change of the common ones would have to be repeated.

## Known limits

- Notifications, languages of the chat, the night review and addresses of tools stay common.
- Runs that began before this release have no fixed delivery; for them the settings of the day of the delivery count.
- A server that stays silent holds up a start and a delivery for 15 seconds each.
