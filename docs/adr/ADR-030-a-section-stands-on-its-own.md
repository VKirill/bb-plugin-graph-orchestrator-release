# ADR-030: A Section Stands on Its Own

- **Date:** 2026-12-23
- **Release:** v1.22.0
- **Corrects:** [ADR-026](ADR-026-settings-of-one-project.md) (settings by project), [ADR-005](ADR-005-autonomy-envelope-and-finding-ledger.md) (accepted findings and trust by project)

## Status

Accepted. The owner asked for it on 2026-12-23.

## Context

A project of BB such as "Клиенты" or "BB-сервис" is only a folder with many repositories. Each section is one of them, with its own GitHub. v1.21.0 made the setup go to the right folder; three things still hung on the project of BB:

- **Settings.** "Свои для этого проекта", set for one client, held for all of them. The way work is delivered is one of these settings.
- **Memory.** A run read the dead ends, the trust and the accepted findings of other repositories. "BB-сервис" holds 27 repositories, and all 7 dead ends there come from one.
- **Notes.** 28 sections of the owner are folders inside a repository, such as `selfystudio/apps/vk-bot`. They got neither the rules nor the layout nor the goal written at its top and counted as not connected.

## Decision

- **A section is a folder on a machine, and the machine names it.** A chat may work in a further worktree of a repository; its section is the main checkout. By the path alone such a chat would lose its settings, and its work could be delivered in a way nobody agreed to. `Section` is a marked type, so the folder of a chat or the copy of a run cannot be passed for one. A run keeps the folder of its section and the top above it from its start (`section_folder`, `section_top`); one whose machine is silent does not start.
- **Settings are kept by machine and folder.** The record a project had before is only read. It holds in every section until that one gets its own, which begins as a copy of it.
- **How the agent of a chat talks is looked up by project, machine and folder, and an uncertain answer says so.** BB asks for the instructions without waiting, and a session keeps them, so an answer that comes later is too late. BB names the machine of the chat. A folder with settings of its own is known at once; whether another one is a working copy of it or a link to it only the machine can say. Where that could change the languages, the instructions send the agent to the passport, which asks the machine and names them. Where no section of that machine talks differently, nothing is said about it.
- **Costly places pass down from the top of a repository, and nothing else does.** A mistake in a place the owner marked costs the same whichever folder the work was started from. The machine names the top together with the folder of a section, so none can be made without it, and `getSettings` adds the places by itself: a run cannot read its settings and miss them. What a setup marked at the top comes down, and what the owner wrote into the own list of the top by hand while that list is switched on; the places every project has hold in the folder anyway. A folder can add places and cannot take one of the top away.
- **Each of these places counts in two spellings:** as it is written at the top, and as it reads from the folder. Cards name files from the folder, the measured change names them from the top. `apps/bot/src/pay/**` is also `src/pay/**` in `apps/bot`, and `apps/**` is the whole folder (`./**`). A place elsewhere in the repository raises nothing for the files of the folder; it does when a run changes a file there after all. The passport names, with the folder they come from, only those that have files here; the machine looks by the rule a run goes by.
- **Memory is read by section, through the run.** Dead ends and episodes lead to a run and the run to its section, so they need no field of their own. The first run that starts on a machine asks it once for the sections of all earlier runs. A run of another machine was elsewhere in any case, so nobody waits for that machine to be asked. What cannot be traced stays readable for the whole project.
- **Accepted findings and trust have tables by section** (`accepted_findings`, `section_track_record`), because the keys of the old ones allow one row for each project. Old rows are taken over with their numbers. An accepted finding names its run and is traced by it. The old record of trust adds up all sections: it counts in a section that had a part in it, until that section has a record of its own.
- **What a section has itself comes first, everything else from the top of its repository.** Rules add up. Goal, layout, plan and ideas come as a whole from one folder, because half of a page would say something nobody wrote. The hub and the machine decide it with the same pure functions (`src/shared/notes-that-hold.ts`). Whoever writes sees only what lies in the folder itself.
- **Rules of the architecture from the top are checked from the top,** where their patterns begin. The places that break them are named from the folder the agents work in.
- **The setup writes no second set of notes** beside those at the top unless the owner wants one. Its preview names the folder whose notes hold, and the call to write is refused without `ownNotes`. An idea goes on the page that holds, because a new page in the section would hide the one above.

### Rejected

- **Every setting passing from the top of a repository to the folders in it.** Nobody asked for it, and a setting for delivery that came from another folder would surprise. The costly places only make the checks stricter.
- **A list of connected sections kept by the plugin.** BB knows the sections and their names, and the machine knows which are set up.
- **The path as the name of a section, with the worktrees of BB left out by their path.** The owner's agents make worktrees anywhere.

- **Remembering which folder is a working copy of which section, or asking ahead.** A new chat in a new working copy is the usual case, and there both come too late: BB makes the copy and begins the session without telling plugins in between. The one place where a plugin may wait, `message.dispatch`, holds up every message of the server and stops them all when it fails.

## Known limits

- The pages kept for the memory search (`memory_wiki_nodes`) and the taste of the owner still belong to the project of BB. The pages are those of the section synchronized last.
- A worktree that lacks notes kept out of git counts as not connected, as before. Its settings and its memory are right.
- What a run at the top of a repository learned is not read in a folder inside it, and the other way round.
