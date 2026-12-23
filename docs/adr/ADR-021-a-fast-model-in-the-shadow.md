# ADR-021: A Fast Model Is Tried in the Shadow First

- **Date:** 2026-12-23
- **Release:** v1.17.0

## Status

Accepted as a trial. It decides nothing.

## Context

The size of a route comes from the files a request names, its risk from the files and a few words, and the effect of a finding from the reviewer who wrote it. Gemini Decision writes no text: it picks one of the given answers and says how sure it is. In a trial with invented requests it chose the route in 24 of 24 cases where the word rules of that time chose 9, but requests and answers had the same author, so the number is too good.

## Decision

- **It is asked next to today's rules, and its answers are only stored:** the size and the risk of a request, and what the scenario of each finding proves. The effect the reviewer chose is not part of the question.
- **The safeguards are part of what is compared.** Dangerous files stay dangerous. Below a confidence of 0.7 the heavier way counts. A finding about data or access never lets go. After three seconds the rules go on alone.
- **Off by default.** Requests and findings leave for Google. Values with a name like password or token, session headers, mail addresses and names of home folders are taken out first, more strictly than in the files of a project. The key is `GEMINI_API_KEY` in Env Catalog and has to be a paid one, because Google uses what it gets on the free tier.
- `bb graph-orchestrator shadow` compares the stored answers with today's. After ten runs the owner decides whether it may decide.

## Known limits

- Neither side is the truth where they differ; a person has to read these cases.
