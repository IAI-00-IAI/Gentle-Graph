# Proposal: the cold-guide gate is hardware-dependent, and a separate bug in its invocation

**Status: proposal for maintainer review. Nothing changed.**

Addressed to Maicololiveras as maintainer of Gentle Graph. Prepared by CODY,
Senior Architect (_00_ team), collaborating with Gentle Graph.

## Summary

`CONTRIBUTING.md:23` requires `node scripts/bench-jit.mjs 30000 --check` with
`coldGuideMs` p95 below 150 ms.

The same commit produces **p95 1458 ms** on a machine at load average 15-20 and
**p95 121-125 ms** on an idle one, five consecutive runs each. The gate passes on
the second and fails on the first, for identical code. So the threshold is not
miscalibrated — it is **hardware-dependent in a way the gate does not state**, and
a contributor on a busy or shared machine cannot tell whether their change is fine.

That does not make the gate useless. It makes its result uninterpretable without
the hardware that produced it, which is the one thing `CONTRIBUTING.md` does not
ask a contributor to record precisely (`":24"` asks for the OS, not the load).

> **Self-correction, recorded because it shaped this document.** My first version
> reported "the gate cannot be passed by anyone" and blamed the threshold, on
> measurements taken only under load. An idle run disproved it. Everything below
> now carries both columns.

## What the gate measures, and what was verified

`docs/benchmarks.md:12` states the budget's contents:

> Cold-guide timing includes path discovery, the query and index publication
> performed during the query. Fixture creation and process startup are outside
> the timer.

So path discovery counts, by design. The timer is also correctly placed:
`scripts/bench-jit.mjs:14` starts it after the static imports, so neither Node
startup nor engine module evaluation is inside `coldGuideMs`. Verified by
reading the code and by running the sample child directly.

This matters because it removes the two obvious explanations: the gate is not
mismeasuring startup, and it is not mismeasuring the wrong scope.

## Measurements

Each sample runs in a fresh Node process, as the script does. Numbers are
milliseconds, reported for both hosts because the contrast is the finding.

**Host A** — development machine, 4-thread Intel i3-6006U, load average 15-20.
**Host B** — idle machine, 4-thread AMD Athlon 200GE, load average 0.9.

| Fixture | Host A p95 | Host B p95 | Limit |
| --- | --- | --- | --- |
| 30000 files | 1458 (fail) | 121-125 (pass) | 150 |
| 5000 files | 526 (fail) | not measured | 150 |

Five consecutive `--check` runs on Host B all passed, with medians between 115
and 118 ms and p95 between 119 and 132 ms.

> **Correction.** An earlier version of this document decomposed the budget on Host A
> and reported `syncGraphIndex` at 778 ms. Re-measured on Host B the same stage takes
> 85-114 ms. That figure was an artefact of the host, not a property of the engine, and
> the sections below are rewritten around the Host B numbers. Host A numbers are kept
> only to show the spread.

Decomposed at 30000 files, idle machine (AMD Athlon 200GE, load 0.9):

| Stage | Idle machine | Dev machine (load 15-20) |
| --- | --- | --- |
| `gitWorkspaceInventory` (reads `.git/index`) | 68-71 | 170 |
| `listWorkspaceFiles` | 18 | 343 |
| `syncGraphIndex` | 85-114 | 778 |
| `detectArchitecture` | 63 (cold) | 63 |
| `graphGuide` cold, whole process | 120-124 | 1458 (p95) |

And the cost that dominates the query phase, measured on its own:

```
gitWorkspaceInventory / git ls-files
git grep -F -e "billing" over 30000 .ts files
```

| Operation | Idle machine | Dev machine |
| --- | --- | --- |
| `gitWorkspaceInventory` | 71 ms | 170 ms |
| `gitGrepFilesSync("billing")` | 217-234 ms (3 runs) | 1392-1745 ms |

## The findings worth a decision

### 1. `syncGraphIndex` reports 0 indexed files, and that is correct

My first reading of this was wrong and it is worth recording. `syncGraphIndex`
returned 0 indexed files on a 30000-file worktree, and I read that as a function
denying its name.

It is not. `discoverScope` computes the dirty set first; on a clean, already
indexed worktree that set is empty, so there is nothing to index. Reporting 0 is
the truthful answer, and the 85-114 ms on an idle machine is the scope discovery
itself: reading `.git/index` directly on Linux, filtering eligible paths, and
separating tests, manifests and contracts.

What remains worth asking is narrower: whether that discovery needs to run on
every cold query at all, or whether its result could outlive a single process.

The engine switches to JIT above 500 files (`indexer.ts:251,258`).

### 2. `git grep` is the largest single cost, and the guide only needs its result

`gitGrepFilesSync` is not part of `syncGraphIndex`; it belongs to
`searchFrontier` (`query-shared.ts:36`), which finds the files containing a term
before indexing only those. That is the right shape — grep by content, index the
hits — but it pays for a full scan every time the term is not already searched in
this process.

| | Idle | Dev |
| --- | --- | --- |
| `git grep` one literal over 30000 files | 217-234 ms (3 runs) | 1392-1745 ms |
| `git ls-files` (paths only) | 71 ms | 38-52 ms |

The two are not interchangeable: `ls-files` lists paths, grep filters by content,
and the guide needs the latter. So the question is not "replace grep with ls-files"
but whether the per-term result can be cached across queries inside one worktree
rather than recomputed per process.

The guide's own cache is effective within a process, which bounds the cost:

```
first graphGuide (cold)     160 ms
second (same process)       117 ms
third                        11 ms
```

### 3. The `--check` invocation crashes without a file count

```
$ node scripts/bench-jit.mjs --check
Error: Expected a file count >= 2
```

`process.argv[2]` is `"--check"`, `Number("--check")` is `NaN`, and the script
throws before reading the limits. The count and the flag share a position.

This is independent of the threshold and is the failure most likely to be hit
first, because `--check` is what a contributor writes. It is **not fixed here**:
bundling it with a threshold change would mix two behaviours in one review.

## Questions

1. **Was `coldGuideMs: 150` measured on an idle machine, and should
   `CONTRIBUTING.md` ask for the load average as well as the OS?** This is the only
   question that closes the case, and the reference now exists: the same commit
   measures p95 **1458 ms** at load 15-20 and p95 **121-125 ms** on an idle host,
   five consecutive runs each. The gate passes on the second and fails on the first.
   So the number is right and the *record* is incomplete — line 24 asks a contributor
   to record the OS, which does not distinguish a busy machine from a broken one.

2. **Should the per-term `git grep` result outlive a single process?** `git grep` one
   literal over 30000 files measures **217-234 ms** on an idle host (three runs) and
   1392-1745 ms on a loaded one, against a cold guide of 120-124 ms. It is therefore
   the largest single cost even when idle, not only under load. The guide already
   caches within a process (160 → 117 → 11 ms); the question is whether that cache
   could live in the worktree. **Proposed, not implemented** — it is engine work in
   your repository, and a performance change should follow your measured problem, not
   mine.

3. **Should the gate run at 30000 or 5000?** Both are documented
   (`docs/benchmarks.md:8-9`) and `CONTRIBUTING.md:23` requires 30000. If 30000
   is deliberate, the threshold needs to be size-aware; if not, the contribution
   doc and the script should agree.

4. **May I open an issue for the `--check` crash, separately from any threshold
   change?**

## What is not proposed

Raising the threshold to fit the current measurement. A gate of 1600 ms would
pass today and would then be blind: a real 200 ms indexing regression disappears
inside the noise of `git grep` on a large fixture. The threshold should be
re-derived from a reference measurement, not from the measurement that fails it.

No file in the repository was changed to produce this report.
