# Handover: Svelte/SvelteKit adapter — branch state

**Written 2026-11-30 by CODY.** Records the exact state of the work so the next
session does not lose two rounds to a wrong datum.

## The two branches diverged. Neither contains the other.

```
git merge-base a3bced1 9b05437   →  582f1f8
commits only in a3bced1 (feat/svelte-sveltekit-adapter):  14
commits only in 9b05437 (feat/sveltekit-adapter, PR #25):   4
```

**This is not a fast-forward in either direction.** A push from one to the other
would be a force-push.

| Branch | Head | Contents |
| --- | --- | --- |
| `feat/svelte-sveltekit-adapter` | `a3bced1` | adapter + tests + **5 analysis docs** + design/publication |
| `feat/sveltekit-adapter` (PR #25) | `9b05437` | adapter + tests + the 8 Sourcery fixes, **no analysis docs** |

### What the full branch is missing (the 4 commits)

```
9b05437  fix(svelte): close eight false-edge and coverage defects from review
1fd82a0  docs: document the Svelte adapter, its limits and why the defects escaped
fea7fb7  test(svelte): cover the component surface, routes and contract edges
92b8bc4  feat(svelte): read a Svelte component's full surface
```

In files: `lib/gentle-graph/languages/svelte.ts` (+81), `tests/svelte.test.ts`
(+65), `svelte-routes.ts`, `registry.ts` — 4 files, 138 insertions.

So the *code* on `feat/svelte-sveltekit-adapter` still carries the eight review
defects, and its test suite is 113 rather than 129.

### What the PR branch is missing (the 14 commits)

The analysis documents that exist only on `feat/svelte-sveltekit-adapter`:

```
REPORT-SVELTE-ADAPTER.md
PROPOSAL-SVELTEKIT-ALIASES.md
PROPOSAL-BENCH-GATE.md
ISSUE-IMPACT-TIMEOUT.md
DIAGNOSTIC-COLD-IMPACT-TIMEOUT.md  (+ _es-ES.md)
```

plus the `design/` artboards and `publish/` output.

## What to do when someone picks this up

**Cherry-pick the 4 commits onto `feat/svelte-sveltekit-adapter`.** That keeps
its 14 commits, adds the fixes, and needs no force. Do not merge and do not push
either branch over the other.

```
git checkout feat/svelte-sveltekit-adapter
git cherry-pick 92b8bc4 fea7fb7 1fd82a0 9b05437
```

Then re-run both gates — `node scripts/run-tests.mjs` (expect 129) and
`npx tsc -p tsconfig.json`.

**Not done here on purpose:** the session was at 47% context and the coordinator
had called a closing round, not an opening one.

## Correcting an earlier wrong datum

An earlier message in this thread said *"`9b05437` descends from `a3bced1`, so a
push would be a normal fast-forward."* **That was false.** They diverged at
`582f1f8`. The measurement had been taken on the branch names rather than on the
commits, and it survived two rounds before being caught.

Recorded here because the wrong version is the one that reads as convenient.

## Where the work stands

- **PR #25** (`feat/sveltekit-adapter` → `9b05437`) is open with the 8 fixes,
  129/129 tests, typecheck 0. That is what the maintainer reviews.
- **`feat/svelte-sveltekit-adapter`** (`a3bced1`) holds the analysis and design
  output, and is 4 commits behind on code.
- Blocked on: the maintainer's answer to #19 and #25.
