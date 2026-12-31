// host/libs.ts: highlight.js and beautiful-mermaid are loaded when something needs them,
// and a release's host still can after its folder was replaced.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMON_LANGS, OTHER_LANGS } from "../../host/highlight-langs.ts";
import { AUTO_SUBSET } from "../../host/highlight.ts";
import { startHost, idle, HOST_NODE, ROOT, SCENARIOS } from "./harness.ts";

const temp = (name: string) => mkdtempSync(join(tmpdir(), `herdr-chat-${name}-`));

/** Runs `code` in a Node of its own, with a Renderer class; its `out`, and which libraries it loaded. */
function fresh(code: string): { out: any; loaded: string[] } {
  const script = `
    import { createRequire } from "node:module";
    const { Renderer } = await import(${JSON.stringify(join(ROOT, "host", "render.ts"))});
    let out = null;
    ${code}
    const files = Object.keys(createRequire(import.meta.url).cache).join("\\n");
    const loaded = [["mermaid", /beautiful-mermaid/], ["common", /highlight\\.js\\/lib\\/common/], ["full", /highlight\\.js\\/lib\\/index/]].filter(([, re]) => re.test(files)).map(([n]) => n);
    console.log(JSON.stringify({ out, loaded }));`;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" }));
}

const DIAGRAM = "```mermaid\ngraph TD\n  A --> B\n```\n";

test("a library is loaded by the first thing that needs it, and only that one", () => {
  const blocks = (md: string, dir: string | null = null) => `out = new Renderer(${JSON.stringify(dir)}).renderBlocks(${JSON.stringify(md)}, false);`;
  assert.deepEqual(fresh(blocks("Plain **words** and `code`.\n\n- a list\n")).loaded, [], "words need none");
  assert.deepEqual(fresh(blocks("```nosuchlanguage\n" + "long ".repeat(600) + "\n```\n")).loaded, [], "nor does code in no known language, too long to guess at");

  const ts = fresh(blocks("```ts\nconst a = 1;\n```\n"));
  assert.deepEqual(ts.loaded, ["common"]);
  assert.equal(ts.out[0].lines[0][0].fg, "syn:keyword");
  const docker = fresh(blocks("```ts\nconst a = 1;\n```\n```dockerfile\nFROM node\n```\n```ts\nconst b = 2;\n```\n"));
  assert.deepEqual(docker.loaded, ["common", "full"], "a language outside the common ones takes the whole library");
  assert.deepEqual(docker.out.map((b: any) => b.lines[0][0].fg), ["syn:keyword", "syn:keyword", "syn:keyword"]);

  const dir = temp("diagram");
  try {
    const drawn = fresh(blocks(DIAGRAM, dir));
    assert.deepEqual(drawn.loaded, ["mermaid"]);
    const again = fresh(blocks(DIAGRAM, dir));
    assert.deepEqual(again.out, drawn.out, "the same picture");
    assert.deepEqual(again.loaded, [], "drawn by an earlier host: its file is enough");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the language names are the installed library's, and the common ones need nothing outside the common set", () => {
  const load = createRequire(import.meta.url);
  const names = (h: any) => new Set<string>(h.listLanguages().flatMap((l: string) => [l, ...(h.getLanguage(l).aliases ?? [])]).map((n: string) => n.toLowerCase()));
  // The two entries share one instance: the common set first.
  const common = load("highlight.js/lib/common");
  const perl = ["perl", ...common.getLanguage("perl").aliases];
  const commonNames = names(common);
  assert.deepEqual([...COMMON_LANGS].sort(), [...commonNames].filter((n) => !perl.includes(n)).sort());

  const outside = new Set<string>();
  const seen = new Set<unknown>();
  const walk = (x: any): void => {
    if (!x || typeof x !== "object" || x instanceof RegExp || seen.has(x)) return;
    seen.add(x);
    for (const s of x.subLanguage ? [x.subLanguage].flat() : []) if (!commonNames.has(s)) outside.add(s);
    Object.values(x).forEach(walk);
  };
  for (const n of COMMON_LANGS) walk(common.getLanguage(n));
  assert.deepEqual([...outside], [], "grammars the common ones embed");
  for (const l of AUTO_SUBSET) assert.ok(COMMON_LANGS.has(l), `${l}, tried by auto-detection`);

  const all = names(load("highlight.js"));
  assert.deepEqual([...COMMON_LANGS, ...OTHER_LANGS].sort(), [...all].sort());
});

/** Diagrams of each kind, with letters outside ASCII. */
const DIAGRAMS = [
  "graph TD\n  A[Start é] --> B{Ok?}\n  B -->|yes| C((漢字))\n  B -->|no| D[(DB)]",
  "graph LR\n  subgraph x\n    A --> B\n  end\n  B -.-> C{{h}}",
  "sequenceDiagram\n  A->>B: hi\n  B-->>A: yo",
  "classDiagram\n  A <|-- B\n  A : +int x",
  "erDiagram\n  A ||--o{ B : has",
  "stateDiagram-v2\n  [*] --> S\n  S --> [*]",
];

test("a release: the libraries are files of their own, and a chat still draws once its folder is gone", async () => {
  const out = temp("release");
  try {
    execFileSync(process.execPath, [join(ROOT, "scripts", "build.mjs"), "--out", out], { stdio: ["ignore", "ignore", "inherit"] });
    const tree = join(out, readdirSync(out).find((f) => existsSync(join(out, f, "host")))!);
    const files = readdirSync(join(tree, "host")).sort();
    assert.deepEqual(files.map((f) => f.replace(/-[0-9a-f]{8}\.cjs$/, "")), ["highlight-common", "highlight-full", "main.js", "mermaid"]);
    const main = readFileSync(join(tree, "host", "main.js"), "utf8");
    for (const f of files) if (f !== "main.js") assert.ok(main.includes(f), `main.js names ${f}`);
    assert.ok(!/renderMermaidSVG\s*=|registerLanguage\(/.test(main), "and holds neither library");

    // As host/libs.ts reads them; and they draw what the installed libraries do.
    const load = createRequire(import.meta.url);
    const at = (lib: string) => join(tree, "host", files.find((f) => f.startsWith(lib))!);
    for (const lib of ["highlight-common", "highlight-full", "mermaid"]) assert.doesNotMatch(readFileSync(at(lib), "utf8"), /[^\x00-\x7f]/, `${lib} is ASCII`);
    const [built, installed] = [load(at("mermaid")), await import("beautiful-mermaid")];
    for (const d of DIAGRAMS) {
      assert.equal(built.renderMermaidSVG(d, { padding: 16 }), installed.renderMermaidSVG(d, { padding: 16 }), d);
      assert.equal(built.renderMermaidASCII(d, { colorMode: "ansi16" }), installed.renderMermaidASCII(d, { colorMode: "ansi16" }), d);
    }
    const [common, full] = [load(at("highlight-common")), load(at("highlight-full"))];
    const source = readFileSync(join(ROOT, "host", "ansi.ts"), "utf8").slice(0, 3000) + "\n<style>a { b: c }</style><script>let x = 1</script>\n<?php echo 1; ?>\nkey: <%= 1 %>\n";
    for (const language of COMMON_LANGS) {
      assert.equal(common.highlight(source, { language, ignoreIllegals: true }).value, full.highlight(source, { language, ignoreIllegals: true }).value, language);
    }

    const build = JSON.parse(execFileSync(HOST_NODE, [join(tree, "host", "main.js"), "build"], { encoding: "utf8" })).build;
    assert.match(build, /^[0-9a-f]{12}$/);
    assert.equal(build, JSON.parse(readFileSync(join(tree, "package.json"), "utf8")).hostBuild);

    // rich.json: a ts fence, a diagram, a sh fence (here a language of the whole library's).
    const scenario = JSON.parse(readFileSync(join(SCENARIOS, "rich.json"), "utf8").replaceAll("~~~sh", "~~~dockerfile"));
    const h = await startHost({ name: "release-libs", scenario, speed: 8, entry: join(tree, "host", "main.js") });
    try {
      await h.client.waitFor(idle, 10_000);
      renameSync(tree, `${tree}-gone`);
      rmSync(`${tree}-gone`, { recursive: true });
      await h.client.req("send", { text: "Write the parser" });
      const done = (c: any) => idle(c) && c.items.some((i: any) => i.kind === "assistant" && i.text.startsWith("Done:") && !i.streaming);
      await h.client.waitFor(done, 20_000, "the run");
      const blocks: any[] = h.items("assistant").flatMap((i) => i.blocks);
      const ts = blocks.find((b) => b.type === "code" && b.lang === "ts");
      assert.ok(ts.lines.flat().some((s: any) => s.fg?.startsWith("syn:")), "TypeScript is highlighted");
      const docker = blocks.find((b) => b.type === "code" && b.lang === "dockerfile");
      assert.ok(docker?.lines.length, "a language of the whole library's is drawn");
      const diagram = blocks.find((b) => b.type === "mermaid");
      assert.ok(diagram.svg && existsSync(diagram.svg), `the diagram is a picture: ${JSON.stringify(diagram)}`);
    } finally {
      await h.stop();
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
