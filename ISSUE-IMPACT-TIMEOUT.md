# Draft issue: cold `impact` queries return `unknown` on any real project

**Status: draft for review. Not published.** Measured on 2026-11-28 against `main` at `0c286bf`.

## Symptom

A cold `impact` query returns `{ mode: "unknown", indexed: null, partial: true }`
on projects as small as 50 files. A 3-file project already takes 994-1420 ms,
close enough to the limit that a first-run miss is routine.

## Cause

`lib/gentle-graph/query-session.ts:78` starts a 1500 ms timer for `impact`
queries and resolves with `mode: "unknown"` when it fires. That single budget
covers worker startup, Git scope, indexing and the query itself.

Startup dominates. With the engine's own profiling enabled, `scope` takes
257-342 ms while the `reply` event arrives at 1399 ms, so most of the elapsed
time is spent before any indexing work begins. File count barely moves the
result: 3 files take 1231 ms, 555 files take 1516 ms.

The clearest signal that the timeout is not a measurement of the work: `wallMs`
lands at 1502-1530 ms on every run that fails, with `partial: true`. That is the
timer cutting, not the engine finishing.

## Effect

The degradation is silent and semantically false. `mode: "unknown"` together
with `partial: true` reads as "no results" to a reasonable consumer, not as
"gave up". A caller cannot distinguish an empty answer from a surrender, so a
retry or a wider search never happens.

## Proposal

1. Report startup and work separately, using the timestamps the worker already
   emits (`graphProfile` entries for `scope` and `reply`).
2. Make the budget a work budget rather than a process budget, so worker
   startup does not consume it.
3. Make `unknown` distinguishable from "no results" in the public output, so a
   consumer can retry instead of reading a false negative.

Raising the limit alone would hide the symptom and leave cold queries brushing
the edge, because the cost is startup and not the query.

## Evidence

Each measurement used a freshly generated repository, a closed worker before
every run, and three runs per size. All numbers are milliseconds.

| Files | run 1 | run 2 | run 3 |
| --- | --- | --- | --- |
| 3 | full 1231 | full 1420 | full 994 |
| ~52 | unknown 1509 | full 1379 | - |
| 200 | unknown 1530 | unknown 1506 | - |
| 400 | unknown 1508 | unknown 1508 | - |
| 555 (the test fixture size) | unknown 1516 | unknown 1503 | unknown 1502 |

Reproduced on pristine `main`: the tree was extracted with `git archive` into a
temporary directory (with and without `node_modules`) and the same failure
appeared. The failing test is
`reports cold query telemetry and finds an untracked consumer in a fresh
worktree` in `tests/gentle-graph.test.ts`, which asserts `mode === "jit"`.

Also reproduced while the environment is otherwise healthy: `npx tsc -p
tsconfig.json` exits 0 on the same checkout.

## Relationship to other measured limits

`scripts/bench-jit.mjs:52` enforces `coldGuideMs: 150` and `architectureMs: 15`.
Both fail on pristine `main` (cold guide p95 measured at 458-656 ms). That is a
contribution gate that blocks; this issue is production behavior that degrades
silently. They share a calibration problem but they are separate defects, and
this one merits its own fix.
