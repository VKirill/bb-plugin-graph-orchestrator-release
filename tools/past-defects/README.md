# Past defects

Defects that really happened in this repository, and one command that shows how many of them a code reviewer finds.
Use it before a new model or a changed instruction goes live. A developer tool: not part of the plugin or of `npm test`.

```bash
node tools/past-defects/run.mjs --check                      # cases.json against git, no model
node tools/past-defects/run.mjs --list                       # the cases by kind
node tools/past-defects/run.mjs --cases <id>,<id>            # review the changes of these cases
node tools/past-defects/run.mjs --cases all --model <name>   # the whole set; costs money, ask the owner
```

`--dry-run` writes the texts without asking a model. `--help` shows effort, parallel reviews, timeout and output folder.

## What happens

1. Each change is checked out into a temporary git worktree, which is removed afterwards.
2. The plugin's own code writes the change file and the reviewer's text, from this folder as it is now, uncommitted edits included.
3. The model gets the text and may only read files inside that worktree. It has no shell, so it cannot look up the later fix.
4. A program scores the answer. The table is printed; `result.json`, the texts and the raw answers go to a folder outside the repository.

**Found** means: a finding that holds the run names the file and lines that reach at most 10 lines beyond the defect. The
program does not read the wording, so a finding about something else in the same lines counts too, and one that names a whole
function does not. The report therefore prints every counted finding beside the defect: compare the two before you quote a
number. A finding with a harmless effect at that place is a miss, marked as seen. **No answer** (timeout, error, wrong form) is counted apart, never as a miss. All other
findings are listed for a person: in a clean change they are false alarms, elsewhere they may be further real defects.

A change with several defects is reviewed once; time and cost stand in its first row. Repeat a run before you trust a small difference.

## What differs from a live review

- The commit message stands for the request.
- The project context holds only `.orchestrator/wiki/RULES.md`; the product summary and earlier lessons are not there.
- `AGENTS.md` is not loaded by itself, and nobody asks again after a wrong form.

## Another model command

`--command` takes a JSON array. The text comes on standard input, the working folder is the worktree. `{model}`, `{schema}`
(the JSON schema) and `{schema-file}` (a file with it) are filled in. The last line of the output must be the answer as JSON.
Make sure yourself that such a command only reads and stays inside the folder.

## Add a case

1. Find the commit that brought the defect in (`git log -S`, `git blame <fix>^`). It has one parent and at most 1500 changed lines.
2. Add an entry to `cases.json`: `commit`, `fix`, one sentence each for `wrong` and `hurts`, the `effect`, and `places`: file and
   lines **in the version that commit made**, both the cause and where it shows. Two defects of one change must not share lines.
3. Run `--check` and `npx vitest run tests/v1170-past-defects.test.ts`.

A clean change needs only `id`, `commit` and `about`. Take one that no later commit had to correct, and check its false alarms
once: `bb5efdf5` was in this list until the first trial found two real defects in it.

Four changes with six cases (`678149bc`, `0bb092df`, `933dc93d`, `8c9ed69c`) are only on the unpushed local branches
`feat/conveyor-batch-2` and `release/v1.11.0`. In another clone, or once both are deleted, `--check` names them as missing.
