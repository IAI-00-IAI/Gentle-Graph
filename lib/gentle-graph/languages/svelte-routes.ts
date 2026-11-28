// SvelteKit route identity, kept in its own module so the TypeScript adapter can
// use it without importing the Svelte adapter. A static import in the other
// direction would create a cycle and defeat lazy adapter loading: a pure
// TypeScript repository would eagerly evaluate svelte.ts.

// Groups are transparent, dynamic segments become readable keys, and the file
// convention suffix is dropped.
export function routeNamespace(file: string): string | undefined {
  const match = /^(?:.*\/)?src\/routes\/(.+)$/.exec(file) ?? /^routes\/(.+)$/.exec(file);
  if (!match) return undefined;
  const segments = match[1].split("/").filter(Boolean);
  const leaf = segments.pop() ?? "";
  if (!leaf.startsWith("+")) return undefined;
  const key = segments.filter(segment => !/^\(.*\)$/.test(segment)).map(routeSegment).join("/");
  return key ? "routes/" + key : "routes";
}

function routeSegment(segment: string): string {
  const optionalRest = /^\[\[\.\.\.(.+)\]\]$/.exec(segment);
  if (optionalRest) return "*" + optionalRest[1] + "?";
  const rest = /^\[\.\.\.(.+)\]$/.exec(segment);
  if (rest) return "*" + rest[1];
  const optional = /^\[\[(.+)\]\]$/.exec(segment);
  if (optional) return optional[1] + "?";
  return segment.replace(/^\[(.+)\]$/, ":$1");
}

// Files an adapter other than Svelte owns (`.ts` server modules) still describe a
// route, so they need the same namespace without a Svelte parse.
export function routeFileNamespace(file: string): string | undefined {
  return /(?:^|\/)\+(?:page|layout|error)(?:\.server)?\.(?:[cm]?[jt]s|svelte)$|(?:^|\/)\+server\.[cm]?[jt]s$/.test(file)
    ? routeNamespace(file)
    : undefined;
}
