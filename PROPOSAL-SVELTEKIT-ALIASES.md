# Proposal: resolve SvelteKit config aliases in the language adapter

**Status: proposal for maintainer review. Not implemented.**

Addressed to Maicololiveras as maintainer of Gentle Graph. Prepared by CODY,
Senior Architect (_00_ team), collaborating with Gentle Graph.

## Summary

`LanguageAdapter.resolveRelativeImport` receives no project root, so a Svelte
project's own alias configuration cannot be read. A component imported as
`$components/Card.svelte` resolves to `null` and the edge is silently dropped.
The fix requires changing a contract shared by all fourteen adapters, which is
why it is proposed here rather than implemented.

## Evidence

Measured on a SvelteKit project with `svelte.config.js`:

```js
export default { kit: { alias: { $components: 'src/lib/components' } } };
```

and a page importing the component through that alias:

```svelte
import Card from '$components/Card.svelte';
```

Result:

```
resolveImport('src/routes/(app)/dashboard/[id]/+page.svelte',
              '$components/Card.svelte',
              new Set(['src/lib/components/Card.svelte']))   →  null
resolveImport(..., '$lib/components/Card.svelte', ...)        →  'src/lib/components/Card.svelte'
```

The standard `$lib` alias resolves. A configured alias does not.

Downstream effect, confirmed against the same project: `graphInspect('Card')`
returns no callers and `graphImpact('Card')` reports no affected files, even
though the page imports and renders the component. The component becomes
invisible to impact analysis precisely in projects that use aliases.

## Root cause

`lib/gentle-graph/languages/types.ts`:

```ts
resolveRelativeImport?(fromFile: string, specifier: string,
                       existingFiles: Set<string>): string | null;
```

There is no `projectRoot`, so an adapter cannot read `svelte.config.js`,
`tsconfig.json` paths, `jsconfig.json` or any equivalent. Only conventions
derivable from the file path are reachable, which is why `$lib` (a fixed
SvelteKit convention walking up to `src/lib`) works while a user-declared alias
cannot.

This is not Svelte-specific. The same gap blocks TypeScript `paths` mappings in
`tsconfig.json`, a common configuration in ordinary TS projects.

## Why this is not a trivial change

`resolveRelativeImport` is implemented by `typescript`, `cpp` and `svelte`, and
is optional for the rest. Changing the signature touches:

- `lib/gentle-graph/languages/types.ts` (the contract)
- every adapter implementing it
- `registry.ts`, which calls it with `(file, spec, paths)`
- every caller: `indexer.ts`, `impact-modules.ts`, `query-impact.ts`

That is why it is `Risk: item 3` — a shared contract other behaviour consumes —
and why it is separated from the route work rather than bundled with it.

## Options

### Option A — add an optional project root to the hook

```ts
resolveRelativeImport?(fromFile: string, specifier: string,
                       existingFiles: Set<string>,
                       projectRoot?: string): string | null;
```

**Pros:** minimal, backward compatible (optional parameter), existing adapters
keep working untouched. Only `svelte` and `typescript` would read it.

**Cons:** the root arrives per call; reading and parsing `svelte.config.js` on
every resolution would be wasteful, so an adapter-local cache keyed by root is
required. Cache invalidation on config edit needs handling, or a stale alias
survives until the process restarts.

### Option B — pass a resolution context object

```ts
interface ResolveContext { root: string; files: Set<string>; aliases?: Map<string,string>; }
resolveRelativeImport?(fromFile: string, specifier: string, ctx: ResolveContext): string | null;
```

**Pros:** room to grow without another signature change; the alias map can be
resolved once per index pass by whoever owns the config, keeping adapters pure.

**Cons:** breaking change to every implementation, including third-party
adapters if any exist. Needs a deprecation path.

### Option C — resolve aliases before the adapter is consulted

Leave the adapter contract untouched. `registry.ts` or the indexer pre-expands
known aliases into a relative specifier before calling `resolveImport`.

**Pros:** zero change to the adapter contract; the capability becomes available
to every language at once, including TS `paths`.

**Cons:** the pre-expansion must know which project files are config manifests
and must not misfire on lookalike specifiers; it adds a config-reading concern
to a layer that currently only routes by extension.

## Recommendation

**Option C**, with Option A as a fallback if review prefers to keep config
reading inside the Svelte adapter. C fixes TypeScript `paths` in the same move
and leaves fourteen adapters and their tests untouched, which keeps the blast
radius small and the diff reviewable.

Any of the three should come with a fixture proving that a configured alias
resolves, that an unconfigured one still returns `null`, and that no existing
`.ts` or `.svelte` resolution changes.

## Current state, for context

The Svelte adapter already resolves: relative specifiers, `$lib/*` including
`$lib/server/*`, runes modules, and `.svelte`/`.svelte.ts` extensions. It
correctly returns `null` for virtual modules (`$app/*`, `$env/*`,
`$service-worker`) because they do not exist in the checkout. Config aliases are
the one remaining resolution gap.

## What is needed from you

1. Whether you accept the direction of Option C (or prefer A/B).
2. Whether the alias cache and its invalidation belong to this change or a
   follow-up.
3. Whether a config-reading capability in the indexer is acceptable, or whether
   you would rather keep the engine free of project-config parsing entirely.

I have not changed the contract, and I will not, until you confirm.
