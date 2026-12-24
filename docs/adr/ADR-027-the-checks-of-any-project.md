# ADR-027: The Checks of Any Project

> [!NOTE]
> **Superseded in part by [ADR-037](ADR-037-deep-overhaul-model-inversion-and-lean-loop.md).** A project with code is no longer connected without a check that can run. Checks run side by side, a linter that the tests run first is not run twice, and early rounds of a part of a big plan may test only what changed. What counts as a check stays.

- **Date:** 2026-12-23
- **Release:** v1.20.0
- **Builds on:** [ADR-005](ADR-005-autonomy-envelope-and-finding-ledger.md), [ADR-011](ADR-011-own-working-copy-and-reviewed-change.md), [ADR-016](ADR-016-the-effect-decides.md)

## Status

Accepted

## Context

Stage-0 knew four scripts of the `package.json` in the top folder. 27 of the owner's 96 repositories got no check by the program at all: the code lay in a subfolder, was written in Python or Rust, or its script had another name. A run there was delivered on reading alone, and nobody said so.

## Decision

- **One list, read from what the project declares,** serves the setup and Stage-0: `package.json` in every folder, `composer.json`, a `Makefile` with `test`, `lint` or `check`, `pytest`, `ruff` and `mypy` when they are set up, `cargo test`, `go vet` and `go test`, and since v1.24.1 `swift test`, or `swift build` where a package has no tests. For everything else the owner writes `.orchestrator/checks.json`: name, folder, argument list. Nothing of a project is run to find out.
- **Tests in Python need no settings when they use only `unittest`.** They run from the folder around them. Tests written for pytest that nothing tells how to run are named. A script that is only called like a test would run as soon as it is looked at, so the text of a file decides, and the tests are named one by one instead of letting Python search.
- **A folder above covers the same kind of script below it.** Below the top only folders the change touches are checked, and none is begun after 15 minutes of such checks.
- **The list comes from the commit a run started from.** What the change adds counts as well. What it takes away or rewrites is named, and a judge weighs it.
- **Only what looks may run.** A script that repairs files is not started. It is judged with everything it calls in the same file, and so is a change of it. Python runs without its caches, Rust with its lock file as it is.
- **A newly found check was never promised to be green.** When it fails, the same command runs on the starting code, and an old failure is "not checked" instead of a fault of the change. What the change adds has no start to be excused by. The four scripts of the top folder hold a run as before.
- **A missing tool is "not checked", never a fault of the code.**
- **A project without checks is told so once, at the setup.** A run there needs no judge for that, but a reviewer always reads it, whatever trust it has earned.

### Rejected

- **A "not checked" line for everything a project does not have.** It would start a judge in every run and stop trust for good.
- **Every package on every change.** One small edit would start the tests of twenty.
- **Installing missing tools.** That is the owner's decision.

## Known limits

- A project that only Xcode can build has no check: which scheme and which device it needs stands nowhere a program can read it. The owner writes it into `.orchestrator/checks.json`.
- Packages that need a changed one are not tested when they have their own scripts and nothing at the top calls them.
- An environment that holds the project itself as an editable install would test the owner's folder, so it is not used.
- A `Makefile` that names `.venv/bin/python` finds none in the copy of a run. The line says so.
- A script called `check` runs beside the checks that are found by themselves, so some work may be done twice. It is left only when it calls one of them.
- A setting whose name is put into a list over several lines that was there already, `const {` … `} = process.env`, is not named after the delivery, unless `.env.example` gets it too.
