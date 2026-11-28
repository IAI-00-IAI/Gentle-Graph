import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, type TestContext } from "node:test";
import { graphGuide, graphImpact, graphInspect } from "../lib/gentle-graph/index.ts";
import { loadGraphIndex, clearMemoryCache } from "../lib/gentle-graph/store.ts";
import { isTestFile, parseSourceFile } from "../lib/gentle-graph/languages/registry.ts";

function project(t: TestContext, files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gentle-languages-"));
  t.after(() => { clearMemoryCache(root); fs.rmSync(root, { recursive: true, force: true }); });
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
  return { projectRoot: root };
}

it("TS and JS adapters expose class methods, defaults and re-exports in both parser modes", t => {
  const source = 'export default class Service {\n  run() { return work(); }\n}';
  for (const file of ["service.ts", "service.js"]) for (const preview of [true, false]) {
    const node = parseSourceFile(".", file, source, preview);
    assert.ok(node.symbols.some(s => s.name === "Service.run" && s.calls.includes("work")));
    assert.ok(node.exports.includes("default"));
  }
  const opts = project(t, {"service.ts": source, "public.ts": 'export * from "./service";', "__tests__/service.ts": 'import "./public";'});
  assert.ok(graphImpact("service.ts", opts).affectedFiles.includes("public.ts"));
  assert.ok(isTestFile("__tests__/service.ts"));
});

it("Python resolves relative modules and masks docstring calls", t => {
  const opts = project(t, {"app/repo.py":"def load_user():\n    return 1", "app/user.py":
    'from .repo import load_user\nclass User:\n    async def fetch(self):\n        """fake()"""\n        return load_user()',
    "tests/test_user.py":"from app.user import User"});
  const s = graphInspect("User.fetch", opts)[0];
  assert.deepEqual(s.symbol.calls, ["load_user"]);
  assert.ok(graphImpact("app/repo.py", opts).affectedFiles.includes("app/user.py"));
  assert.ok(graphImpact("app/user.py", opts).relatedTests.includes("tests/test_user.py"));
});

it("Go records block imports and receiver methods with short aliases", t => {
  const opts = project(t, {"store.go":'package data\nimport (\n "fmt"\n "my/pkg"\n)\ntype Store struct {}\nfunc (s *Store) Get() int { return load() }',
    "store_test.go":"package data\nfunc TestGet() { s.Get() }"});
  assert.equal(graphInspect("Get", opts)[0].symbol.name, "Store.Get");
  assert.ok(graphInspect("Store.Get", opts)[0].callers.some(r => r.name === "TestGet"));
  assert.deepEqual(loadGraphIndex(opts.projectRoot).files["store.go"].imports, ["fmt", "my/pkg"]);
  assert.ok(isTestFile("store_test.go"));
});

it("Rust registers impl and trait methods and recognizes integration tests", t => {
  const opts = project(t, {"src/client.rs":"use crate::auth;\nmod cache;\npub struct Client {}\nimpl Service for Client {\n pub async fn fetch() { auth(); }\n}",
    "tests/client_test.rs":"fn smoke() { client.fetch(); }"});
  const s = graphInspect("Client::fetch", opts)[0];
  assert.ok(s.symbol.exported && s.callers.some(r => r.name === "smoke"));
  assert.deepEqual(loadGraphIndex(opts.projectRoot).files["src/client.rs"].imports, ["crate::auth","cache"]);
  assert.ok(isTestFile("tests/client_test.rs"));
});

const wpf = {
  "Views/OrderView.xaml": '<UserControl x:Class="Shop.Views.OrderView" xmlns:vm="clr-namespace:Shop.ViewModels" xmlns:controls="clr-namespace:Shop.Controls" d:DataContext="{d:DesignInstance Type=vm:OrderViewModel}">\n<Button Command="{Binding SaveOrderCommand}" Content="{Binding Customer.Name}" />\n<controls:PriceBadge Style="{StaticResource PriceStyle}" />\n</UserControl>',
  "Views/OrderView.xaml.cs": "namespace Shop.Views;\npublic partial class OrderView {}",
  "ViewModels/OrderViewModel.cs": "global using Shop.Services;\nnamespace Shop.ViewModels;\npublic partial class OrderViewModel\n{\n public OrderViewModel(IOrderService service) { _service = service; }\n [ObservableProperty]\n private string customer;\n [RelayCommand]\n private async Task SaveOrderAsync() { await _service.SaveAsync(); }\n}",
  "Services/OrderService.cs": "namespace Shop.Services {\n public interface IOrderService {}\n public class OrderService : IOrderService {}\n}",
  "Tests/OrderViewModelTests.cs":"public class OrderViewModelTests {\n public void Creates() { new OrderViewModel(null); }\n}",
  "Shop.Tests/Behavior.cs": "public class Behavior {}",
  "obj/Generated.cs":"class Unwanted {}",
  "Outside.g.i.cs":"class Other {}",
  "Outside.Designer.cs":"class Other {}"
};
for (const jit of [false, true]) it("WPF traces service injection, generated commands and XAML consumers in " + (jit ? "JIT" : "full"), t => {
  const opts = project(t, wpf);
  if (jit) {
    for (let i = 0; i < 510; i++) fs.writeFileSync(path.join(opts.projectRoot, "extra" + i + ".cs"), "class Extra" + i + " {}");
    const git = (...args: string[]) => execFileSync("git", args, {cwd: opts.projectRoot, stdio: "pipe"});
    git("init", "-q"); git("add", "."); git("-c","user.name=fixture","-c","user.email=t@example.invalid","commit","-qm","fixture");
  }
  const view = "Views/OrderView.xaml";
  assert.ok(graphImpact("SaveOrderCommand", opts).directCallers.some(c => c.file === view));
  assert.ok(graphInspect("OrderViewModel", opts).some(r => r.callers.some(c => c.file === view)));
  assert.ok(graphImpact("SaveOrderAsync", opts).affectedFiles.includes(view));
  const impact = graphImpact("OrderService", opts);
  assert.ok(impact.affectedFiles.includes("ViewModels/OrderViewModel.cs"));
  assert.ok(impact.relatedTests.includes("Tests/OrderViewModelTests.cs"));
  const modules = graphGuide("agregar pantalla o comando de ordenes",opts).recommendedModules.map(m => m.file);
  for (const f of [view,"ViewModels/OrderViewModel.cs","Services/OrderService.cs"]) assert.ok(modules.includes(f), modules.join(", "));
  const files = loadGraphIndex(opts.projectRoot).files;
  assert.equal(files["ViewModels/OrderViewModel.cs"].namespace, "Shop.ViewModels");
  assert.ok(files["ViewModels/OrderViewModel.cs"].symbols.some(s => s.name === "Customer"));
  assert.ok(files[view].symbols[0].calls.includes("PriceBadge"));
  assert.ok(files[view].symbols[0].calls.includes("PriceStyle"));
  assert.ok(!files["obj/Generated.cs"] && !files["Outside.g.i.cs"] && !files["Outside.Designer.cs"]);
  assert.ok(isTestFile("Shop.Tests/Behavior.cs"));
  if (jit) assert.ok(Object.keys(files).length < 40);
});

it("indexes .NET DI registrations, generic constructor dependencies, events and WPF members", t => {
  const opts = project(t, {
    "Program.cs": "services.AddScoped<IOrderService, OrderService>();",
    "Editor.cs": [
      "namespace Shop {", "public class Editor : Behavior<TextBox> {",
      "public Editor(IRepository<Order> orders, IMediator mediator) {}", "public event EventHandler Changed;",
      "public static readonly DependencyProperty TextProperty = DependencyProperty.Register();",
      "public ICommand ApplyCommand { get; }", "}", "}"
    ].join("\n"),
    "Map.cs": "internal class Map : IValueConverter {}",
    "Handler.cs": "public class Handler : IRequestHandler<SaveOrder, Order> {}",
    "Meta.AssemblyInfo.cs": "public class Generated {}"
  });
  const profile = graphGuide("editor",opts);
  assert.match(profile.architecture!, /CQRS/);
  assert.match(profile.architecture!, /DI/);
  const nodes = loadGraphIndex(opts.projectRoot).files;
  const symbols = nodes["Editor.cs"].symbols;
  for (const name of ["TextProperty","Changed","ApplyCommand"]) assert.ok(symbols.some(s => s.name === name),name);
  const ctor = symbols.find(s=>s.name === "Editor.Editor")!;
  for (const dep of ["IRepository","IMediator"]) assert.ok(ctor.calls.includes(dep));
  assert.ok(nodes["Program.cs"].symbols.some(s => s.calls.includes("OrderService")));
  assert.ok(nodes["Handler.cs"].symbols[0].calls.includes("SaveOrder"));
  assert.ok(!nodes["Meta.AssemblyInfo.cs"]);
});

it("traces a WPF DataContext and both Prism callbacks despite unrelated MVC folder names", t => {
  const opts = project(t, {
    "UI/wpfDiagram.xaml": '<UserControl x:Class="GIS.wpfDiagram"><Button Command="{Binding CalculateKnightSupportCommand}"/></UserControl>',
    "UI/wpfDiagram.xaml.cs": "public partial class wpfDiagram {\n public wpfDiagram() { DataContext = new DiagramVM(); }\n}",
    "Product/DiagramVM.cs": [
      "public class DiagramVM {", "public ICommand CalculateKnightSupportCommand { get; }",
      "public DiagramVM() {", "CalculateKnightSupportCommand = new DelegateCommand<object>(",
      "this.CalculateKngSup, CanCalculateKngSup);", "}",
      "private void CalculateKngSup(object arg) { CalculateItemKnightSupports(); }",
      "private bool CanCalculateKngSup(object arg) { return true; }", "}"
    ].join("\n"),
    "Calc/Knight.cs": "public class Knight {\npublic void CalculateItemKnightSupports() {}\n}",
    "Tests/KnightSupportTests.cs": "public class KnightSupportTests {\n public void ChecksHelper(Knight calculator) { calculator.CalculateItemKnightSupports(); }\n}",
    "Controllers/Root.cs":"class Root {}", "Services/S.cs":"class S {}"
  });
  const summary = graphGuide("architecture", opts).architecture!;
  assert.match(summary, /WPF MVVM/);
  assert.doesNotMatch(summary, /MVC/);
  assert.ok(graphInspect("DiagramVM", opts).some(r => r.callers.some(s => s.file === "UI/wpfDiagram.xaml.cs")));
  const command = graphInspect("CalculateKnightSupportCommand", opts)[0];
  for (const name of ["DiagramVM.CalculateKngSup","DiagramVM.CanCalculateKngSup"]) {
    assert.ok(command.callees.some(r => r.name === name));
    assert.ok(graphImpact(name, opts).affectedFiles.includes("UI/wpfDiagram.xaml"));
  }
  assert.ok(!graphImpact("CalculateKngSup",opts).relatedTests.includes("Tests/KnightSupportTests.cs"));
  assert.ok(graphImpact("CalculateItemKnightSupports",opts).relatedTests.includes("Tests/KnightSupportTests.cs"));
});

it("reports exact binding, callback roles and test call sites for the GIS command shape", t => {
  const opts = project(t, {
    "Diagram.xaml": ['<View x:Class="GIS.Diagram">','<!-- {Binding CalculateCommand} -->',
      '<Button Command="{Binding CalculateCommand}"/>','</View>'].join("\n"),
    "DiagramVM.cs": ["public class DiagramVM {","public ICommand CalculateCommand { get; }",
      "public DiagramVM() {","CalculateCommand = new DelegateCommand(", "CalculateKngSup, CanCalculateKngSup);","}",
      "public void CalculateKngSup() { CalculateItemKnightSupports(); }",
      "public bool CanCalculateKngSup() { return true; }","public void CalculateItemKnightSupports() {}","}"].join("\n"),
    "KnightSupportTests.cs": ["public class KnightSupportTests {","[Test] public void Check() { var vm = new DiagramVM();",
      "// CalculateItemKnightSupports();","vm.CalculateItemKnightSupports();","vm.CalculateItemKnightSupports();","}","}"].join("\n")
  });
  const result = graphInspect("CalculateCommand", { ...opts, depth: 2 })[0];
  const evidence = result.evidence!;
  assert.deepEqual(evidence.filter(s => s.file === "Diagram.xaml").map(s => [s.line,s.text]), [[3,"{Binding CalculateCommand}"]]);
  assert.deepEqual(evidence.filter(s => s.file === "DiagramVM.cs").map(s => [s.line,s.role,s.target]),
    [[4,"Execute","DiagramVM.CalculateKngSup"],[4,"CanExecute","DiagramVM.CanCalculateKngSup"]]);
  const tests = evidence.filter(s => s.role === "Test call");
  assert.deepEqual(tests.map(s => [s.line,s.target]), [[4,"CalculateItemKnightSupports"],[5,"CalculateItemKnightSupports"]]);
  assert.equal(result.callers.find(c => c.file === "Diagram.xaml")?.line, 3);
  assert.deepEqual(tests[0].via, ["CalculateCommand", "DiagramVM.CalculateKngSup"]);
  const direct = graphInspect("CalculateItemKnightSupports", opts)[0].evidence?.filter(s=>s.role === "Test call");
  assert.deepEqual(direct, tests.map(s => ({ ...s, via: undefined })));
});

it("attributes command test evidence to the receiver type, including homonymous domain helpers", t => {
  const opts = project(t, {
    "FirstVM.cs": ["public class FirstVM {","public ICommand SaveCommand { get; }",
      "public FirstVM() { SaveCommand = new DelegateCommand(Save); }",
      "public void Save() { Measure(); text.ToString(); items.Contains(1); }",
      "public void Measure() {}","}"].join("\n"),
    "Other.cs": ["public class Other {","public void Measure() {}","public string ToString() { return null; }","public bool Contains(int x) { return true; }","}"].join("\n"),
    "MixedTests.cs": ["public class MixedTests {","public void Check(FirstVM first, Other other) {",
      "first.Measure();","other.Measure();","other.ToString();","other.Contains(1);","unknown.Measure();","}","}"].join("\n")
  });
  const result = graphInspect("SaveCommand",{...opts,depth:2})[0];
  assert.deepEqual(result.evidence!.filter(s=>s.role === "Test call").map(s=>[s.qualified,s.line]), [["FirstVM.Measure",3]]);
  assert.ok(!result.callees.some(c=>c.file === "Other.cs"));
});

for (const jit of [false, true]) it("scopes BOM command evidence and removes absent test paths, JIT=" + jit, t => {
  const files: Record<string,string> = {
    "BillOfMaterialVM.Tests/GlobalUsings.cs":"global using System;",
    "BillOfMaterialVM.Tests/DocumentOutputRegressionTests.cs":"class DocumentOutputRegressionTests {}",
    "BillOfMaterialVMTests.cs":"class BillOfMaterialVMTests {}"
  };
  for (const name of ["BillOfMaterial","Accessories"]) {
    files[name+"VM.cs"] = "public class "+name+"VM {\npublic ICommand GenerateCommand { get; }\n}";
    files[name+".xaml"] = '<View x:Class="'+name+'"><Button Command="{Binding GenerateCommand}"/></View>';
    files[name+".xaml.cs"] = "public partial class "+name+" {\npublic "+name+"() { DataContext = new "+name+"VM(); }\n}";
  }
  if (jit) for(let i=0;i<505;i++) files["f"+i+".ts"] = "export const x = 1;";
  const opts = project(t, files);
  const git = (...args: string[]) => execFileSync("git",args,{cwd:opts.projectRoot,stdio:"pipe"});
  git("init","-q"); git("add","."); git("-c","user.name=test","-c","user.email=t@example.invalid","commit","-qm","fixture");
  const key = "BillOfMaterialVM.cs#GenerateCommand";
  assert.ok(graphImpact("GenerateCommand",opts).alternatives?.includes(key));
  const inspect = graphInspect(key,opts)[0];
  assert.deepEqual(inspect.evidence?.filter(s=>s.role === "Binding").map(s=>s.file),["BillOfMaterial.xaml"]);
  assert.deepEqual(inspect.callers.map(s=>s.file),["BillOfMaterial.xaml"]);
  const before = graphImpact(key,opts);
  assert.deepEqual(before.namedTests,["BillOfMaterialVMTests.cs"]);
  assert.deepEqual(before.dependencyTests,[]);
  assert.ok(!before.affectedFiles.includes("Accessories.xaml"));
  fs.unlinkSync(path.join(opts.projectRoot,"BillOfMaterialVMTests.cs"));
  for(const query of [key,"BillOfMaterialVM.cs"]) assert.deepEqual(graphImpact(query,opts).relatedTests,[]);
});

it("resolves explicit C# and TypeScript implementations separately from consumers", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "graph-contract-"));
  try {
    for (const [file, source] of Object.entries({
      "IPort.cs": "public interface IPort {}",
      "Adapter.cs": "public class Adapter\n  : IPort\n{}",
      "Consumer.cs": "public class Consumer {\n public Consumer(IPort port) {}\n}",
      "port.ts": "export interface IPort {}",
      "adapter.ts": "import {IPort} from './port';\nexport class TsAdapter implements IPort {}"
    })) fs.writeFileSync(path.join(root,file),source);
    const result = graphInspect("IPort", { projectRoot:root });
    assert.deepEqual(result.find(m=>m.symbol.file==="IPort.cs")?.implementations.map(s=>s.name), ["Adapter"]);
    assert.deepEqual(result.find(m=>m.symbol.file==="port.ts")?.implementations.map(s=>s.name), ["TsAdapter"]);
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

it("distinguishes declared Rust and Python implementations from ordinary consumers", t => {
  const root = project(t,{
    "port.rs":"pub trait Port {}",
    "database.rs":"pub struct Db;\nimpl Port for Db {}",
    "consumer.rs":"fn consume(port: &dyn Port) {}",
    "port.py":"class Port:\n    pass",
    "database.py":"class Database(Port):\n    pass",
    "consume.py":"def consume(port: Port):\n    pass"
  });
  for (const [file,name] of [["port.rs","Db"],["port.py","Database"]]) {
    const [match] = graphInspect(file+"#Port",root);
    assert.deepEqual(match.implementations.map(x=>x.name),[name]);
    assert(isTestFile(file.endsWith(".rs")?"tests/port.rs":"tests/test_port.py"));
  }
});

it("returns a compact opt-in subgraph and excludes build directories", async t => {
  const opts = project(t,{"billing.py":"def billing():\n    return amount()\ndef amount():\n    return 1", "out/generated.py":"def billing(): pass"});
  const { formatGuide } = await import("../lib/gentle-graph/format.ts");
  const guide = graphGuide("billing",{...opts,includeSnippets:true});
  assert(guide.subgraph.some(m=>m.symbol.name==="billing" && m.callees.some(c=>c.name==="amount")));
  assert(!guide.subgraph.some(m=>m.symbol.file.startsWith("out/")));
  assert(formatGuide(guide).length<=3000);
  assert.equal(graphGuide("billing",opts).subgraph,undefined);
});

for (const fixture of [
  {ext:"java",port:"package demo;\npublic interface Port {}",impl:"package demo;\nimport demo.Port;\n@Service\npublic class Db implements Port {\n public void run() { write(); }\n}",consumer:"class Client {\n public void run(Port p) {}\n}",test:"src/test/java/DbIT.java"},
  {ext:"php",port:"<?php\nnamespace Demo;\ninterface Port {}",impl:"<?php\nuse Demo\\Port;\nclass Db implements Port {\n public function run() { write(); }\n}",consumer:"<?php\nclass Client {\n function usePort(Port $p) {}\n}",test:"tests/DbTest.php"},
  {ext:"rb",port:"module Port\nend",impl:"require_relative 'port'\nclass Db\n include Port\n def run\n  write()\n end\nend",consumer:"class Client\n def run\n  Port.call()\n end\nend",test:"spec/db_spec.rb"}
]) it(fixture.ext+" resolves declared contracts separately from consumers", t=>{
  const opts=project(t,{["port."+fixture.ext]:fixture.port,["db."+fixture.ext]:fixture.impl,["client."+fixture.ext]:fixture.consumer});
  assert.deepEqual(graphInspect("Port",opts)[0].implementations.map(s=>s.name),["Db"]);
  const parsed=parseSourceFile(".", "db."+fixture.ext,fixture.impl);
  assert(parsed.symbols.some(s=>s.name==="Db.run" && s.calls.includes("write")));
  assert(isTestFile(fixture.test));
});
it("SvelteKit links component use and script imports through $lib",async t=>{
  const opts=project(t,{"src/routes/+page.svelte":'<script lang="ts">\nimport Card from "$lib/Card.svelte";\nexport function loadData() { return fetchData(); }\n</script>\n<Card />',
    "src/lib/Card.svelte":"<article>Card</article>", "src/routes/+page.server.ts":"export function load() {}"});
  const page=graphInspect("src/routes/+page.svelte#+page",opts)[0];
  assert(page.callees.some(c=>c.name==="Card"));
  assert.deepEqual(page.implementations,[]);
  assert(graphGuide("page",opts).architecture.includes("SvelteKit"));
  const {resolveImport}=await import("../lib/gentle-graph/languages/registry.ts");
  assert.equal(resolveImport(page.symbol.file,"$lib/Card.svelte",new Set(["src/lib/Card.svelte"])),"src/lib/Card.svelte");
  assert(isTestFile("component.test.svelte"));
});

describeSvelte5();

function describeSvelte5() {
  const runes = `<script lang="ts">\n  let { title, count = $bindable(0) }: { title: string; count?: number } = $props();\n  let doubled = $derived(count * 2);\n  let raw = $state(0);\n  $effect(() => { console.log(doubled); });\n  function increment() { raw += 1; }\n</script>\n<h1>{title}</h1>\n<button on:click={increment} onclick={increment}>{doubled}</button>\n<slot name="footer" />`;

  it("Svelte 5 runes become addressable symbols with real source lines", t => {
    const parsed = parseSourceFile(".", "src/lib/Counter.svelte", runes);
    const props = parsed.symbols.find(s => s.name === "Counter.props");
    assert(props, "expected a props contract symbol");
    assert.equal(props.kind, "property");
    assert.equal(props.line, 2);
    for (const name of ["Counter.state", "Counter.derived", "Counter.effect"])
      assert(parsed.symbols.some(s => s.name === name), "expected " + name);
    const state = parsed.symbols.find(s => s.name === "Counter.state")!;
    assert.equal(state.line, 4);
    assert.equal(parsed.symbols.find(s => s.name === "increment")?.kind, "function");
  });

  it("Svelte 5 snippets, slots and events are evidence, not components", t => {
    const parsed = parseSourceFile(".", "src/lib/Counter.svelte",
      `<script>\n  import Badge from "$lib/Badge.svelte";\n</script>\n{#snippet row(item)}<li>{item}</li>{/snippet}\n{@render row(1)}\n<Badge />\n<slot name="footer" />\n<div on:click={noop} onclick={noop}></div>`);
    const component = parsed.symbols.find(s => s.name === "Counter")!;
    assert(component.calls.includes("Badge"), "component tags stay call evidence");
    assert(parsed.symbols.some(s => s.name === "row" && s.kind === "function"), "snippet symbol");
    const snippet = parsed.symbols.find(s => s.name === "row")!;
    assert.equal(snippet.line, 4);
    // `{@render row(1)}` invokes the snippet, so the render tag surfaces it.
    assert(component.calls.includes("row"), "{@render} records the rendered snippet");
    assert(parsed.symbols.some(s => s.name === "Counter.slot.footer" && s.kind === "property"), "named slot symbol");
  });

  it("Svelte template negatives never become callees", t => {
    const parsed = parseSourceFile(".", "src/routes/+page.svelte",
      `<svelte:head><title>Home</title></svelte:head>\n<div class="wrapper"><span>text</span></div>\n{#if true}<p>block</p>{/if}\n<lowercase />`);
    const component = parsed.symbols.find(s => s.name === "+page")!;
    for (const bad of ["svelte:head", "div", "span", "p", "title", "lowercase"])
      assert(!component.calls.includes(bad), "must not call " + bad);
    // The file declares its own component and, being a route, the route node.
    assert.deepEqual(parsed.symbols.filter(s => s.name !== "+page" && s.name !== "routes"), []);
  });

  it("SvelteKit routes normalize groups and params and link their server module", async t => {
    const opts = project(t, {
      "src/routes/(app)/shop/[id]/+page.svelte": `<script lang="ts">\n  import { load } from "./+page.server";\n</script>\n<h1>Item</h1>`,
      "src/routes/(app)/shop/[id]/+page.server.ts": "export function load() { fetchItem(); }",
      "src/routes/(app)/+layout.svelte": "<nav>Menu</nav>"
    });
    const page = parseSourceFile(opts.projectRoot, "src/routes/(app)/shop/[id]/+page.svelte",
      `<script lang="ts">\n  import { load } from "./+page.server";\n</script>\n<h1>Item</h1>`);
    assert(page.symbols.some(s => s.name === "+page"), "the route component keeps its address");
    assert.equal(page.namespace, "routes/shop/:id", "groups drop, params normalize");
    assert(page.imports.includes("./+page.server"), "the page states its server module dependency");
    const { resolveImport } = await import("../lib/gentle-graph/languages/registry.ts");
    assert.equal(resolveImport("src/routes/(app)/shop/[id]/+page.svelte", "./+page.server",
      new Set(["src/routes/(app)/shop/[id]/+page.server.ts"])), "src/routes/(app)/shop/[id]/+page.server.ts");
  });

  it("SvelteKit virtual modules and runes modules resolve honestly", async t => {
    const opts = project(t, {
      "src/lib/counter.svelte.ts": "export const counter = 0;",
      "src/routes/+page.svelte": `<script lang="ts">\n  import { counter } from "$lib/counter.svelte";\n  import { page } from "$app/stores";\n</script>`
    });
    const { resolveImport, isIndexableFile } = await import("../lib/gentle-graph/languages/registry.ts");
    const files = new Set(["src/lib/counter.svelte.ts"]);
    assert.equal(resolveImport("src/routes/+page.svelte", "$lib/counter.svelte", files), "src/lib/counter.svelte.ts");
    assert.equal(resolveImport("src/routes/+page.svelte", "$app/stores", files), null);
    // A runes module has no template, so it is addressed by its rune families.
    const runes = parseSourceFile(opts.projectRoot, "src/lib/counter.svelte.ts", "export function bump() { total = $state(0); }");
    assert(runes.symbols.some(s => s.name === "counter.state"), "runes module records its reactive families");
    assert.equal(runes.symbols.find(s => s.name === "bump")?.kind, "function");
    assert(isIndexableFile("src/lib/counter.svelte.ts"));
  });

  it("Svelte test-file conventions follow the SvelteKit project layout", () => {
    for (const file of ["src/lib/a.test.svelte.ts", "src/lib/a.spec.svelte.ts", "src/lib/Card.test.ts"])
      assert(isTestFile(file), "expected test file " + file);
    for (const file of ["src/lib/Card.svelte", "src/routes/+page.svelte"])
      assert(!isTestFile(file), "expected production file " + file);
  });

  it("SvelteKit route files carry a queryable route symbol and namespace", () => {
    const page = parseSourceFile(".", "src/routes/(app)/shop/[id]/+page.svelte", "<h1>Item</h1>");
    const route = page.symbols.find(s => s.name === "routes/shop/:id");
    assert(route, "the route is addressable by its normalized path");
    assert.equal(route.kind, "class");
    assert.equal(page.namespace, "routes/shop/:id");
    assert.equal(route.name, page.namespace, "route symbol and namespace agree");

    const layout = parseSourceFile(".", "src/routes/(app)/+layout.svelte", "<nav>Menu</nav>");
    assert.equal(layout.namespace, "routes");
    assert(layout.symbols.some(s => s.name === "routes"), "the root layout is the routes node");
  });

  it("Svelte exported props and dispatched events are the component's public surface", () => {
    // Svelte 4 declares props with `export let` and events through a dispatcher.
    const legacy = parseSourceFile(".", "src/lib/Counter.svelte",
      `<script lang="ts">\n  import { createEventDispatcher } from "svelte";\n  export let title: string;\n  export let count = 0;\n  const dispatch = createEventDispatcher();\n  function inc() { dispatch("change", count + 1); }\n  function save() { dispatch("save"); }\n</script>\n<button on:click={inc}>+</button>`);
    assert(legacy.symbols.some(s => s.name === "Counter.prop.title" && s.kind === "property"), "export let is a prop");
    assert(legacy.symbols.some(s => s.name === "Counter.prop.count" && s.kind === "property"), "export let with a default is a prop");
    assert(legacy.symbols.some(s => s.name === "Counter.event.change" && s.kind === "event"), "dispatched event name is public surface");
    assert(legacy.symbols.some(s => s.name === "Counter.event.save" && s.kind === "event"), "event without a payload too");
  });

  it("a consumer passing a prop is connected to that prop, not only to the component", t => {
    const opts = project(t, {
      "src/lib/Card.svelte": `<script lang="ts">\n  let { title, count = 0 } = $props();\n</script>\n<article>{title}{count}</article>`,
      "src/routes/+page.svelte": `<script lang="ts">\n  import Card from \"$lib/Card.svelte\";\n  let { data } = $props();\n</script>\n<Card title={data.name} count={3} />`
    });
    // The prop symbols exist today; the question is whether the consumer is an edge.
    const [title] = graphInspect("Card.prop.title", opts);
    assert(title, "the prop symbol is addressable");
    assert(title.callers.some(c => c.name === "+page"),
      "the page that passes title is a caller of that prop");
    const [body] = graphInspect("Card", opts);
    assert(body.callers.some(c => c.name === "+page"), "the component itself keeps its caller");
  });

  it("a consumer listening to a component event is a caller of that event", t => {
    const opts = project(t, {
      "src/lib/Counter.svelte": `<script>\n  import { createEventDispatcher } from "svelte";\n  const dispatch = createEventDispatcher();\n  export let label;\n  function pick() { dispatch("choose", label); }\n</script>\n<button on:click={pick}>{label}</button>`,
      "src/routes/+page.svelte": `<script>\n  import Counter from \"$lib/Counter.svelte\";\n  function onChoose(e) { console.log(e); }\n</script>\n<Counter label=\"x\" on:choose={onChoose} />`
    });
    const [event] = graphInspect("Counter.event.choose", opts);
    assert(event, "the dispatched event is addressable");
    assert.equal(event.symbol.kind, "event");
    assert(event.callers.some(c => c.name === "+page"), "the listener is a caller of that event");
    // A listener must not be mistaken for a prop named `on`.
    const [body] = graphInspect("Counter", opts);
    assert(!body.callees.some(c => c.name.includes("prop.on")), "on:choose is not a prop");
  });

  it("SvelteKit route server modules report their route namespace", () => {
    const server = parseSourceFile(".", "src/routes/(app)/shop/[id]/+page.server.ts", "export function load() {}");
    assert.equal(server.namespace, "routes/shop/:id", "+page.server.ts belongs to the same route");
    assert(server.symbols.some(s => s.name === "load"), "its load is still addressable");

    const endpoint = parseSourceFile(".", "src/routes/api/items/+server.ts", "export async function GET() {}");
    assert.equal(endpoint.namespace, "routes/api/items", "+server.ts belongs to its route");
    assert(endpoint.symbols.some(s => s.name === "GET"));

    const hooks = parseSourceFile(".", "src/hooks.server.ts", "export function handle() {}");
    assert.equal(hooks.namespace, undefined, "hooks are not a route");
  });

  it("SvelteKit page and its server module share one route, and impact crosses it", t => {
    const files = {
      "src/routes/(app)/shop/[id]/+page.svelte": `<script lang="ts">\n  import { load } from "./+page.server";\n</script>\n<h1>Item</h1>`,
      "src/routes/(app)/shop/[id]/+page.server.ts": "import { fetchItem } from \"$lib/api\";\nexport function load() { return fetchItem(); }",
      "src/lib/api.ts": "export function fetchItem() { return 1; }"
    };
    const opts = project(t, files);
    const hits = graphInspect("routes/shop/:id", opts);
    assert(hits.length >= 2, "the route resolves to every file that implements it");
    const routeFiles = new Set(hits.map(h => h.symbol.file));
    assert(routeFiles.has("src/routes/(app)/shop/[id]/+page.svelte"), "the page belongs to the route");
    assert(routeFiles.has("src/routes/(app)/shop/[id]/+page.server.ts"), "its server module belongs to the route");
    assert(graphImpact("fetchItem", opts).affectedFiles.includes("src/routes/(app)/shop/[id]/+page.server.ts"),
      "impact from a lib helper reaches the server module that uses it");
  });
}

for (const fixture of [
  {ext:"cpp",port:"class Port {\npublic:\n virtual int read() = 0;\n};",impl:'#include "port.h"\nnamespace demo {\nclass Db : public Port {\n int run() { return load(); }\n};\n}',consumer:"class Client {\n Port* port;\n};",test:"db_test.cpp"},
  {ext:"kt",port:"interface Port {}",impl:"package sample\nimport demo.Port\nclass Db(val id: Int) : Port {\n fun run() { load() }\n}",consumer:"class Client(val port: Port) {}",test:"DbTest.kt"},
  {ext:"swift",port:"protocol Port {}",impl:"import SwiftUI\nactor Db {}\nextension Db: Port {\n func run() { load() }\n}",consumer:"struct Client {\n let port: Port\n}",test:"DbTests.swift"},
  {ext:"dart",port:"abstract class Port {}",impl:"import 'port.dart';\nclass Db implements Port {\n void run() { load(); }\n}",consumer:"class Client {\n final Port port;\n}",test:"db_test.dart"}
]) it(fixture.ext+" resolves implementations and keeps consumers separate", t=>{
  const opts=project(t,{["port."+fixture.ext]:fixture.port,["db."+fixture.ext]:fixture.impl,["client."+fixture.ext]:fixture.consumer});
  assert.deepEqual(graphInspect("Port",opts)[0].implementations.map(s=>s.name),["Db"]);
  const parsed=parseSourceFile(".","db."+fixture.ext,fixture.impl);
  assert(parsed.symbols.some(s=>s.name==="Db.run" && s.calls.includes("load")));
  assert(isTestFile(fixture.test));
});

it("detects mobile frameworks from manifests and parsed Swift imports",t=>{
  const opts=project(t,{"android/build.gradle.kts":'plugins { id("com.android.application") }\ndependencies { implementation("io.ktor:ktor-client") }',
    "android/AppViewModel.kt":"class AppViewModel {}","ios/AppViewModel.swift":"import SwiftUI\nclass AppViewModel {}",
    "flutter/pubspec.yaml":"dependencies:\n  flutter:\n    sdk: flutter\n  flutter_bloc: any\n  hooks_riverpod: any"});
  const architecture=graphGuide("viewmodel",opts).architecture;
  for (const label of ["SwiftUI MVVM","Android MVVM","Ktor","Flutter","BLoC","Riverpod"]) assert(architecture.includes(label),label);
});

it("follows C and C++ local headers and locates an out-of-class method", async t=>{
  const opts=project(t,{"include/port.h":"struct Port {};","src/store.cc":'#include "../include/port.h"\nint Store::run() { return work(); }',
    "src/check.c":'#include "../include/port.h"\nint check(void) { return work(); }'});
  const {resolveImport}=await import("../lib/gentle-graph/languages/registry.ts");
  assert.equal(resolveImport("src/store.cc","../include/port.h",new Set(["include/port.h"])),"include/port.h");
  assert.equal(graphInspect("Store::run",opts)[0].symbol.file,"src/store.cc");
  assert(graphInspect("check",opts)[0].callees.some(s=>s.name==="work"));
  assert(isTestFile("src/check_test.c"));
});

it("classifies paths without loading adapters and indexes languages on demand", t => {
  const {projectRoot} = project(t, {"service.ts":"export function service() { return 42; }"});
  const registry = new URL("../lib/gentle-graph/languages/registry.ts", import.meta.url);
  const indexer = new URL("../lib/gentle-graph/indexer.ts", import.meta.url);
  const script = `
    import assert from "node:assert/strict";
    import {sourceExtensions, isIndexableFile, isTestFile, loadedLanguageAdapters, parseSourceFile} from ${JSON.stringify(registry.href)};
    import {syncGraphIndex} from ${JSON.stringify(indexer.href)};
    for (const ext of sourceExtensions) assert.ok(isIndexableFile("demo" + ext));
    assert.ok(isTestFile("OrderTests.cs"));
    assert.deepEqual(loadedLanguageAdapters(), []);
    const root = process.argv[1];
    const {index} = syncGraphIndex(root);
    assert.ok(index.files["service.ts"]);
    assert.deepEqual(loadedLanguageAdapters(), ["typescript"]);
    parseSourceFile(root, "Order.cs", "public class Order {}");
    assert.deepEqual(loadedLanguageAdapters(), ["typescript", "csharp"]);
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", script, projectRoot], {windowsHide:true});
});

it("indexes BOM and CRLF sources at their original lines in Unicode paths", t => {
  const file = "Vistas de José/Órdenes.xaml";
  const view = '<Window x:Class="App.Orders">\r\n<Button Command="{Binding SaveCommand}"/>\r\n</Window>';
  const cs = "using App.Services;\r\nnamespace App.Views;\r\npublic class Orders {}";
  const {projectRoot} = project(t, {[file]:"\uFEFF"+view, "Orders.cs":"\uFEFF"+cs, "empty.ts":""});
  for (const [name, source] of [[file,view],["Orders.cs",cs],["empty.ts",""]]) {
    const parsed = parseSourceFile(projectRoot,name,fs.readFileSync(path.join(projectRoot,name),"utf8"));
    assert.deepEqual(parsed,parseSourceFile(projectRoot,name,source));
  }
  const result = graphImpact("SaveCommand",{projectRoot});
  const index = loadGraphIndex(projectRoot);
  assert.ok(result && index.files[file] && index.files["empty.ts"]);
  assert.ok(index.files["Orders.cs"].imports.includes("App.Services"));
  const symbol = index.files[file].symbols.find(symbol => symbol.name === "Orders");
  assert.equal(symbol?.line, 1);
  assert.ok(symbol.sites?.some(site => site.target === "SaveCommand" && site.line === 2));
});
