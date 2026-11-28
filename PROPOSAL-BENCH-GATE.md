# Proposal: recalibrate the cold-guide gate, and a separate bug in its invocation

**Status: proposal for maintainer review. Nothing changed.**

Addressed to Maicololiveras as maintainer of Gentle Graph. Prepared by CODY,
Senior Architect (_00_ team), collaborating with Gentle Graph.

## Summary

`CONTRIBUTING.md:23` requires `node scripts/bench-jit.mjs 30000 --check` with
`coldGuideMs` p95 below 150 ms. On the machine where this was measured, that
gate fails at **1458 ms p95**, and it also fails with the script's own default
of 5000 files at **526 ms p95**. `git grep` alone is ~280 ms at 5000, so no
fixture size reaches 150 ms here.

The gate cannot currently be passed, by anyone, regardless of the quality of
their change. What is missing is not a new number but a reference: the
measurement, on the machine where 150 was chosen, that shows it was reachable.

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
milliseconds, on a 4-thread Intel i3-6006U with a load average of 15-20, so they
are a ceiling rather than a typical case.

| Fixture | coldGuideMs median | p95 | gate |
| --- | --- | --- | --- |
| 30000 files | 1189 | 1458 | fail |
| 5000 files | 425 | 526 | fail |

Decomposed at 30000 files:

| Stage | Measured |
| --- | --- |
| `gitInventory` | 170 |
| `listWorkspaceFiles` | 343 |
| `syncGraphIndex` | 778, indexing 0 files |
| `detectArchitecture` | 63 |
| `graphGuide` total | ~1075 |

And the dominant cost, measured on its own:

```
git grep --untracked -I -l -F -e "billing" -- "*.ts"
  30000 files:  1392 / 1745 / 1460
   5000 files:   294 /  278 /  282
git ls-files
  30000 files:    38 / 52
```

## The two findings worth a decision

### 1. `syncGraphIndex` spends 72% of the budget indexing nothing

At 30000 files it takes 778 ms and reports **0 indexed files**. It is not
indexing; it is selecting the neighbourhood, and that selection is dominated by
`git grep`. The engine switches to JIT above 500 files (`indexer.ts:251,258`).

A function named `syncGraphIndex` that indexes nothing and consumes most of the
cold-guide budget is a name that misdescribes its work. Whether that is expected
behaviour or a defect is a design decision, not a measurement, so it is raised
here rather than changed.

### 2. The `--check` invocation crashes without a file count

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

1. **Is there a reference run of this bench from the machine where
   `coldGuideMs: 150` was set?** Without it, "threshold set wrong" and "different
   hardware" cannot be distinguished: 30000 gives p95 1458 ms and 5000 gives
   p95 526 ms here, and `git grep` alone is ~280 ms at 5000, so no fixture size
   reaches 150 on this machine. **This is the only question that closes the case.**

2. **Should neighbourhood selection count against the cold-guide budget?** At
   30000 files it is 778 ms of `syncGraphIndex` plus `git grep` time, which is
   most of the budget while indexing zero files. `docs/benchmarks.md:12` says
   path discovery counts; this asks whether that is still the intent now that
   the cost is measured.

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
