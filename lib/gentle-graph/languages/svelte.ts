import path from "node:path";
// The TypeScript adapter is injected by the registry, never imported: the
// registry loads adapters with require(), and a static import here would make
// svelte.ts depend on a sibling that require() may still be finishing. The same
// pattern the registry already uses to hand `lexicalTS` to parseSourceFile.
type TSAdapter = (typeof import("./typescript.ts"))["typescript"];
let injected: TSAdapter | undefined;
export function useTypeScriptAdapter(adapter: TSAdapter) { injected = adapter; }
function ts(): TSAdapter {
  if (!injected) throw new Error("The Svelte adapter needs the TypeScript adapter; the registry must call useTypeScriptAdapter first.");
  return injected;
}
import { extractCalls, sourceFile } from "./lexer-core.ts";
import { routeNamespace } from "./svelte-routes.ts";
import type { CodeSymbol, SymbolKind } from "../types.ts";
import type { LanguageAdapter } from "./types.ts";

// A runes module (.svelte.ts / .svelte.js) shares the Svelte reactive semantics
// but has no template. Route files, components and those modules are the three
// shapes this adapter must keep apart.
const runesModule = /\.svelte\.[cm]?[jt]s$/i;
// SvelteKit virtual modules are generated at build time. They never exist in the
// checkout, so resolving them would fabricate an edge to a file nobody can open.
const virtualModule = /^\$(?:app|env|service-worker)(?:\/|$)/;

const commentBlock = /<!--[\s\S]*?-->/g;
const scriptBlock = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
const styleBlock = /<style\b[^>]*>[\s\S]*?<\/style>/gi;
// Capitalized tags are components; dotted names are namespaced components.
// Lowercase HTML elements and `<svelte:head>` never match.
const componentTag = /<([A-Z]\w*(?:\.\w+)*)\b/g;
const snippetOpen = /\{#snippet\s+([\w$]+)/g;
const renderTag = /\{@render\s+([\w$]+)/g;
const namedSlot = /<slot\b[^>]*?\bname\s*=\s*["']([^"']+)["'][^>]*>/g;
const defaultSlot = /<slot\b(?![^>]*?\bname\s*=)[^>]*>/g;
// A handler value may be an expression or a block: `{() => { go(); }}`. Capture
// to the end of the attribute so callees inside a block are still read.
const svelte4Event = /\bon:[a-z]+(?:\|[a-z]+)*\s*=\s*\{/gi;
const svelte5Event = /\bon(?:click|dblclick|input|change|submit|reset|keydown|keyup|keypress|focus|blur|mouseover|mouseenter|mouseleave|mousedown|mouseup|pointerdown|pointerup|touchstart|touchend|scroll|contextmenu)\s*=\s*\{/gi;
const handlerWord = /[A-Za-z_$]\w*/g;
const handlerIgnored = new Set(["event", "target", "value", "true", "false", "null", "undefined", "preventDefault", "stopPropagation"]);
const legacyProp = /^\s*export\s+let\s+([\w$]+)\s*(?::[^=;\n]+)?(?:=|;|$)/gm;
const dispatchCall = /\bdispatch\s*\(\s*["']([\w$-]+)["']/g;
// A component tag with its attribute list. `[^>]*` already spans newlines, so
// multi-line attributes are read; `<` is excluded so a tag cannot swallow the
// next one.
const componentTagWithAttrs = /<([A-Z]\w*(?:\.\w+)*)\b((?:[^<>]|=>)*)>/g;
// Everything that is markup rather than prose: one tag and its attributes.
// A `{...}` expression may contain `>` (from `=>`) or a nested block, so the
// tag is scanned with brace awareness instead of a character class.
function markupTags(template: string): string[] {
  const tags: string[] = [];
  for (let i = 0; i < template.length; i++) {
    if (template[i] !== "<") continue;
    if (!/[A-Za-z]/.test(template[i + 1] ?? "")) continue;
    let depth = 0, end = -1;
    for (let j = i + 1; j < template.length; j++) {
      const c = template[j];
      if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (c === ">" && depth <= 0) { end = j; break; }
      else if (c === "<" && depth <= 0) break;
    }
    if (end > 0) { tags.push(template.slice(i, end + 1)); i = end; }
  }
  return tags;
}
const propAttribute = /(?:^|\s)(?:bind:)?([a-zA-Z_$][\w$-]*)\s*=/g;
// Shorthand: `<Card {session} />` is sugar for `<Card session={session} />`.
const shorthandProp = /(?:^|\s)\{([a-zA-Z_$][\w$]*)\}/g;
// A bare attribute is a boolean prop: `<Card highlighted />`. Directives
// (`on:`, `bind:`, `use:`, `class:`, `transition:`, `in:`, `out:`, `animate:`,
// `let:`, `style:`) are not props.
const booleanProp = /(?:^|\s)([a-zA-Z_$][\w$-]*)(?=\s|\/?$)/g;
// Any Svelte directive or event binding (`on:click`, `onclick`, `bind:value`,
// `use:x`, `class:y`, `style:z`) is behaviour, never a data prop.
const directive = /^(?:on|bind|use|class|transition|in|out|animate|let|style):/;
const eventBinding = /^(?:on:|on(?:click|dblclick|input|change|submit|reset|keydown|keyup|keypress|focus|blur|mouseover|mouseenter|mouseleave|mousedown|mouseup|pointerdown|pointerup|touchstart|touchend|scroll|contextmenu)$)/i;
// Component event listeners: `on:choose` or `on:choose|once`.
const componentEventAttribute = /(?:^|\s)on:([\w$-]+)/g;

// One group per rune family, first occurrence wins for the aggregate symbol.
const runeFamilies = ["props", "state", "derived", "effect", "inspect", "bindable", "host"] as const;
const runeCall = new RegExp("\\$(" + runeFamilies.join("|") + ")(?:\\.(\\w+))?\\s*\\(", "g");
const propsDecl = /(?:let|const|var)\s+\{([^}]*)\}\s*(?::[^=]+)?=\s*\$props\s*\(/;
const bindingDecl = new RegExp("(?:let|const|var)\\s+(\\w+)\\s*(?::[^=]+)?=\\s*\\$(" + runeFamilies.join("|") + ")", "g");

export function componentName(file: string): string {
  return path.posix.basename(file).replace(runesModule, "").replace(/\.svelte$/i, "");
}

function lineAt(text: string, index: number): number {
  let line = 0;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function lastContentLine(content: string): number {
  const lines = content.split(/\r?\n/);
  let end = 0;
  for (let i = 0; i < lines.length; i++) if (lines[i].trim()) end = i;
  return end;
}

// Blank a match without moving any later offset.
const mask = (m: string) => m.replace(/[^\n]/g, " ");

export const svelte: LanguageAdapter = {
  id: "svelte",
  extensions: [".svelte"],
  isTestFile: file => /\.(?:test|spec)\.svelte(?:\.[cm]?[jt]s)?$/i.test(file) || /(?:^|\/)(?:tests|__tests__)\/[^/]+\.svelte$/i.test(file),
  resolveRelativeImport(file, spec, files) {
    if (virtualModule.test(spec)) return null;
    // `$lib` follows the standard SvelteKit layout through the TypeScript
    // resolver. Custom `svelte.config.js` aliases stay unresolved because this
    // hook receives no project root; see README limitations.
    return ts().resolveRelativeImport?.(file, spec, files) ?? null;
  },
  parse(root, file, content) {
    const { result, add } = sourceFile(file, content, "svelte");
    const name = componentName(file);
    const commented = content.replace(commentBlock, mask);

    // A runes module has no template and no `<script>` tag: its whole body is
    // TypeScript. Handled before the script loop, or a string literal containing
    // `<script>` in that module would be parsed twice.
    if (runesModule.test(file)) {
      const parsed = ts().parse(root, file + ".ts", content);
      result.imports.push(...parsed.imports);
      result.exports.push(...parsed.exports);
      for (const symbol of parsed.symbols) result.symbols.push({ ...symbol, file, id: file + "#" + symbol.name });
      recordRunes(add, name, commented);
      return result;
    }

    const withoutStyles = commented.replace(styleBlock, mask);
    const template = withoutStyles.replace(scriptBlock, mask);

    for (const match of withoutStyles.matchAll(scriptBlock)) {
      const start = (match.index ?? 0) + match[0].indexOf(">") + 1;
      const padding = "\n".repeat(lineAt(withoutStyles, start));
      const parsed = ts().parse(root, file + ".ts", padding + match[1]);
      result.imports.push(...parsed.imports);
      result.exports.push(...parsed.exports);
      for (const symbol of parsed.symbols) result.symbols.push({ ...symbol, file, id: file + "#" + symbol.name });
    }

    const calls: string[] = [...new Set([...template.matchAll(componentTag)].map(m => m[1]))];
    addRenders(template, calls);
    addEventHandlers(template, calls);
    addSnippets(template, calls, file, result.symbols);
    addSlots(template, name, add);
    // Runes live inside `<script>`, which the template mask blanks.
    recordRunes(add, name, commented);
    const namespace = routeNamespace(file);
    result.namespace = namespace;
    const end = lastContentLine(content);
    add(name, "class", 0, end, true, calls);
    // A prop passed inline makes this component a caller of that prop, so a
    // consumer becomes an edge to the exact contract it uses, not just the file.
    const body = result.symbols.find(s => s.name === name && s.kind === "class");
    // A component may be imported under a local alias: `import Tarjeta from
    // "./Card.svelte"` renders as <Tarjeta> but declares `Card.prop.title`. Map
    // the tag back to the filename-derived name so the contract edge resolves.
    const aliases = componentAliases(commented, template);
    const declared = (tag: string) => aliases.get(tag) ?? tag;
    if (body) for (const [target, props] of inlineProps(template))
      for (const prop of props) body.calls.push(declared(target) + ".prop." + prop);
    // Listening to a dispatched event is the other half of the contract: the
    // consumer becomes a caller of `Component.event.name`.
    if (body) for (const [target, events] of inlineEvents(template))
      for (const event of events) body.calls.push(declared(target) + ".event." + event);
    // The route itself becomes addressable, so a page, its layout and its server
    // module all resolve to one queryable node instead of three unrelated files.
    // The route is a queryable identity, not a source-level export: a module's
    // exports describe what it publishes, and a route publishes nothing.
    if (namespace) add(namespace, "class", 0, end, false, []);
    return result;
  }
};

function addRenders(template: string, calls: string[]) {
  for (const match of template.matchAll(renderTag)) if (!calls.includes(match[1])) calls.push(match[1]);
}

function addEventHandlers(template: string, calls: string[]) {
  // Only markup carries handlers. Scanning prose would read "on:click={fake}"
  // written inside a paragraph as a real binding.
  const markup = markupTags(template).join("\n");
  for (const pattern of [svelte4Event, svelte5Event])
    for (const match of markup.matchAll(pattern)) {
      // The pattern ends on the opening brace, so `expressionAt` starts there.
      const body = expressionAt(markup, (match.index ?? 0) + match[0].length - 1);
      for (const word of (body.match(handlerWord) ?? []))
        if (!handlerIgnored.has(word) && !calls.includes(word)) calls.push(word);
    }
}

// Returns the text inside the brace starting at `open`, honouring nesting.
function expressionAt(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

function addSnippets(template: string, calls: string[], file: string, symbols: CodeSymbol[]) {
  for (const match of template.matchAll(snippetOpen)) {
    const start = match.index ?? 0;
    const bodyStart = template.indexOf("}", start);
    const end = matchingSnippetEnd(template, bodyStart + 1);
    const body = template.slice(bodyStart + 1, end);
    const snippetCalls = extractCalls(body, match[1]).filter(call => call !== "render");
    const firstLine = template.indexOf("\n", start);
    symbols.push({
      id: file + "#" + match[1], name: match[1], kind: "function", file, exported: false,
      line: lineAt(template, start) + 1, endLine: lineAt(template, end) + 1,
      signature: template.slice(start, Math.min(firstLine < 0 ? template.length : firstLine, start + 160)).trim(),
      calls: snippetCalls
    });
    if (!calls.includes(match[1])) calls.push(match[1]);
  }
}

// Nested snippets are rare but legal: count opens and closes instead of
// stopping at the first terminator.
function matchingSnippetEnd(template: string, from: number): number {
  let depth = 1;
  let index = from;
  const open = /\{#snippet\b/g;
  const close = /\{\/snippet\}/g;
  while (depth > 0) {
    open.lastIndex = index;
    close.lastIndex = index;
    const nextOpen = open.exec(template);
    const nextClose = close.exec(template);
    if (!nextClose) return template.length;
    if (nextOpen && nextOpen.index < nextClose.index) { depth++; index = nextOpen.index + nextOpen[0].length; continue; }
    depth--;
    index = nextClose.index + nextClose[0].length;
    if (depth === 0) return nextClose.index;
  }
  return template.length;
}

function addSlots(template: string, component: string, add: (name: string, kind: SymbolKind, line: number, end: number, exported: boolean, calls?: string[]) => unknown) {
  for (const match of template.matchAll(namedSlot)) {
    const line = lineAt(template, match.index ?? 0);
    add(component + ".slot." + match[1], "property", line, line, true, []);
  }
  for (const match of template.matchAll(defaultSlot)) {
    const line = lineAt(template, match.index ?? 0);
    add(component + ".slot.default", "property", line, line, true, []);
  }
}

// Svelte 5 runes carry the reactive contract of a component. They are recorded
// per family plus one symbol per binding, all with real source lines.
function recordRunes(add: (name: string, kind: SymbolKind, line: number, end: number, exported: boolean, calls?: string[]) => unknown, component: string, scannable: string) {
  // A rune inside a comment is not a rune. Only comments are masked: masking
  // strings too would erase `dispatch("name")` payloads and every literal the
  // event and prop readers depend on.
  scannable = scannable.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, (m, lead) => lead + " ".repeat(m.length - lead.length));
  const firstLine = new Map<string, number>();
  for (const match of scannable.matchAll(runeCall)) {
    const family = match[1];
    if (!firstLine.has(family)) firstLine.set(family, lineAt(scannable, match.index ?? 0));
  }
  const props = propsDecl.exec(scannable);
  if (props) firstLine.set("props", Math.min(firstLine.get("props") ?? Number.MAX_SAFE_INTEGER, lineAt(scannable, props.index)));
  for (const [family, line] of firstLine) {
    if (family === "bindable" && !props) continue;
    add(component + "." + family, family === "props" || family === "bindable" ? "property" : "const", line, line, family === "props" || family === "bindable", []);
  }
  if (props) for (const prop of props[1].split(",")) {
    const entry = prop.trim();
    // A rest element collects unknown props; it declares no named one.
    if (entry.startsWith("...")) continue;
    // `{ title: t }` declares the public prop `title`, not the local alias `t`.
    const propName = entry.split("=")[0].split(":")[0].trim();
    if (!propName || !/^[\w$]+$/.test(propName)) continue;
    add(component + ".prop." + propName, "property", lineAt(scannable, props.index), lineAt(scannable, props.index), true, []);
  }
  for (const match of scannable.matchAll(bindingDecl)) {
    const family = match[2];
    if (family === "bindable") continue;
    const line = lineAt(scannable, match.index ?? 0);
    add(component + "." + family + "." + match[1], "const", line, line, false, []);
  }
  recordLegacyProps(add, component, scannable);
  recordDispatchedEvents(add, component, scannable);
}

// Svelte 4 declares a prop as `export let`. It is the same public surface as a
// `$props()` destructuring, so it gets the same symbol shape.
function recordLegacyProps(add: (name: string, kind: SymbolKind, line: number, end: number, exported: boolean, calls?: string[]) => unknown, component: string, scannable: string) {
  for (const match of scannable.matchAll(legacyProp)) {
    const line = lineAt(scannable, match.index ?? 0);
    add(component + ".prop." + match[1], "property", line, line, true, []);
  }
}

// A dispatched event is how a Svelte 4 component talks to its parent, so the
// event name is part of its contract. The name is the first argument of
// `dispatch('name')`; anything else is not statically knowable.
function recordDispatchedEvents(add: (name: string, kind: SymbolKind, line: number, end: number, exported: boolean, calls?: string[]) => unknown, component: string, scannable: string) {
  for (const match of scannable.matchAll(dispatchCall)) {
    const line = lineAt(scannable, match.index ?? 0);
    add(component + ".event." + match[1], "event", line, line, true, []);
  }
}

// A component tag may pass props inline. Recording each one against the prop
// symbol is what turns "this page uses Card" into "this page passes title".
function recordPropUses(template: string, propsByComponent: Map<string, Set<string>>) {
  for (const tag of markupTags(template)) {
    const match = /^<([A-Z]\w*(?:\.\w+)*)\b([\s\S]*)>$/.exec(tag);
    if (!match) continue;
    const component = match[1];
    const props = new Set<string>();
    for (const attribute of match[2].matchAll(propAttribute))
      if (!eventBinding.test(attribute[1])) props.add(attribute[1]);
    // `{name}` passes the local binding as a prop of the same name.
    for (const attribute of match[2].matchAll(shorthandProp)) props.add(attribute[1]);
    // A bare attribute passes `true`.
    for (const attribute of match[2].matchAll(booleanProp))
      if (!directive.test(attribute[1]) && !eventBinding.test(attribute[1])) props.add(attribute[1]);
    if (!props.size) continue;
    // The same component rendered twice keeps both sets: merging, not replacing.
    const known = propsByComponent.get(component);
    if (known) for (const prop of props) known.add(prop);
    else propsByComponent.set(component, props);
  }
  return propsByComponent;
}

// `import Local from "./Card.svelte"` binds `Local` to the component whose
// declared symbols live under `Card`. Only Svelte component imports are mapped:
// a `.ts` import is a different kind of edge.
function componentAliases(script: string, template: string): Map<string, string> {
  const aliases = new Map<string, string>();
  const used = new Set([...template.matchAll(componentTag)].map(m => m[1].split(".")[0]));
  for (const match of script.matchAll(/import\s+([A-Z]\w*)\s*(?:,\s*\{[^}]*\})?\s+from\s+["']([^"']+\.svelte)["']/g)) {
    const [, local, specifier] = match;
    if (!used.has(local)) continue;
    const declared = path.posix.basename(specifier).replace(/\.svelte$/i, "");
    if (declared && declared !== local) aliases.set(local, declared);
  }
  return aliases;
}

function inlineProps(template: string): Map<string, Set<string>> {
  return recordPropUses(template, new Map());
}

// `on:name={handler}` on a component tag means this file consumes that event.
function inlineEvents(template: string): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const tag of markupTags(template)) {
    const match = /^<([A-Z]\w*(?:\.\w+)*)\b([\s\S]*)>$/.exec(tag);
    if (!match) continue;
    const events = new Set<string>();
    for (const attribute of match[2].matchAll(componentEventAttribute)) events.add(attribute[1]);
    if (!events.size) continue;
    const known = found.get(match[1]);
    if (known) for (const event of events) known.add(event);
    else found.set(match[1], events);
  }
  return found;
}
