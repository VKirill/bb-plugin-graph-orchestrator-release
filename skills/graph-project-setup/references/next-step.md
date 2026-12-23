# Choose the next step of a project

For "Следующий шаг по плану" and "Что лучше сделать дальше?", in a button or in the owner's words. The way is that of AI Factory, unchanged: read `aif/aif-roadmap-next/SKILL.md` as a whole. This page says only what is different here. Where both speak, this page wins.

- **The roadmap** is `roadmapMilestones` of `graph_orchestrator_pm_passport`, in its order. The page behind it is `.orchestrator/wiki/ROADMAP.md`; one that links to the roadmap of AI Factory is read together with it. Is there none, do not name `/aif-roadmap`: put three to five milestones together from the goal and from `ideas` of the passport, offer them on a card, and after the yes save them with `graph_orchestrator_pm_save_idea`, kind `milestone`.
- **Claims are runs and big plans, not plan files.** Instead of `paths.plans` call `bb graph-orchestrator claims --project <projectId>`. It names every open big plan and every run that claims something, however old, with its state, its milestone and its folder; where the project holds several sections, only those of your folder count.
  - An open big plan is a line that begins with `plan`, and the lines set in under it are the parts it has not finished. All of them are claimed, also those whose turn has not come. `graph_orchestrator_plan_change` with `look` shows more, and a wish that belongs to it becomes a part of it with `add`.
  - A run that has not ended claims its milestone, and what its title plainly means.
  - "waits for the release by the owner" is finished work that the main branch does not have. Say first that it can be released with «Выложить», and choose nothing that builds on it before that.
  - A completed one whose milestone is still open in the roadmap is what the skill calls pending reconciliation: propose the tick.
- **No modes and no capacity.** Leave out fast, full, ultra and the settings `workflow.*`. Estimate the size from the code as the skill says, then choose the form:
  - a milestone that one run can deliver: one run, with a card per result when the files are known;
  - several milestones that only make sense together, or one that is larger than a run: a big plan, `graph_orchestrator_plan_start`, a part for each result somebody can try. Its list of parts is agreed on first, with everything that is needed from the owner.
- **The owner presses, and nothing is copied.** No command and no request to take along. One card of the question tool: the step you advise first, with «(советую)», then up to two others, then «Пока ничего». Each says in one or two lines what people will be able to do afterwards and why it comes now, or what it waits for. A closed card is no yes.
- **Everyday Russian.** No numbers of milestones, no points, no S, M or L, no «веха», «зависимость», «скоуп», «срез». Say «займёт один заход» or «это большая работа, она пойдёт частями». What stands in the way of the others follows in one sentence, not in a table.
- **Ideas stay ideas.** One from the list may be an alternative when it plainly fits better than what the roadmap has left. When the owner takes it, it is the task.
- **After the yes** look once more at the runs, then start: `graph_orchestrator_handoff_start` with `milestone`, the title exactly as the passport shows it, or the big plan. Without the yes nothing starts and the roadmap stays as it is.
