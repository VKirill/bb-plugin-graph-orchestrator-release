# ADR-017: Collision Warnings Come From the Runs That Are at Work

- **Date:** 2026-12-22
- **Release:** v1.15.0

## Status

Accepted

## Context

Before a run is planned, grounding warns when another run works on the same files. It read this from `.orchestrator/wiki/IN-FLIGHT.md`, a list nobody clears, and from locks nobody releases. The handoff runs, which do all the work today, were not looked at. So finished work gave warnings and running work gave none.

## Decision

- **The stored runs are the only source.** `liveRunFiles` lists the files of all planned tasks of runs that are running, and of runs that have waited for the owner or in a pause for at most three days. Tasks that left a run do not count. A pattern such as `src/jobs/**` counts as its folder.
- **`server.ts` hands the list to the PM room** as `listLiveRunFiles`. The PM room does not import the execution pool.
- **A lock counts only while its DAG run is active.**
- **`IN-FLIGHT.md` stays a page for people.** The program no longer reads it for this.

### Rejected

- **Clearing the list and the locks at the end of every run.** A run that breaks off clears nothing, which is how the old entries came about.
