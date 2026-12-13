// Finished blocks' retained views (herdr-app/mods/chat/retained.js) and where the chat mounts them (rich.js
// blocks()): a view is asked for anywhere and made only in the chat's own call, and one found released (it was
// made while another view of the mod ran, and went with it) draws its block inline and is made again, instead of
// failing the chat's whole render ("render failed: this Entity has been released and can no longer be mounted").
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
// @ts-expect-error a plain JS module of the mod's
import { RetainedViews } from "../../herdr-app/mods/chat/retained.js";

const RELEASED_MOUNT = "this Entity has been released and can no longer be mounted";
const RELEASED_UPDATE = "this Entity has been released and can no longer be updated";
const same = (a: any, b: any) => a.text === b.text;

/** A stand-in for cx.new's entity: records its props; dead throws as Herdr's does. */
function entity(props: any) {
  const e: any = { __entity: true, props, dead: false, released: 0 };
  e.set_props = (p: any) => { if (e.dead) throw new TypeError(RELEASED_UPDATE); e.props = p; };
  e.release = () => { if (e.dead) throw new TypeError("this Entity has been released and can no longer be released"); e.released++; e.dead = true; };
  return e;
}

function views() {
  const made: any[] = [], dropped: string[] = [];
  const v = new RetainedViews((props: any) => { const e = entity(props); made.push(e); return e; }, (key: string) => dropped.push(key));
  return { v, made, dropped };
}

test("a block's view is only asked for until the chat's own call makes it, then updated in place", () => {
  const { v, made } = views();
  v.set("i1:0", { text: "a" }, { type: "code" }, same);
  assert.equal(v.entity("i1:0"), null, "not made where it was asked for");
  assert.deepEqual([...v.wanted.keys()], ["i1:0"]);
  // asked again before it is made: the newest props win
  v.set("i1:0", { text: "b" }, { type: "code" }, same);
  assert.equal(v.make({}), 1);
  assert.equal(made.length, 1);
  assert.deepEqual(made[0].props, { text: "b" });
  assert.equal(v.wanted.size, 0);
  assert.equal(v.make({}), 0, "nothing more to make");
  // same props: untouched; new props: set on the view it has
  v.set("i1:0", { text: "b" }, { type: "code" }, same);
  v.set("i1:0", { text: "c" }, { type: "code" }, same);
  assert.deepEqual(v.entity("i1:0").props, { text: "c" });
  assert.equal(made.length, 1);
});

test("a view found released, mounted or updated, is dropped, its block drawn inline and the view made again", () => {
  const { v, made, dropped } = views();
  v.set("i1:0", { text: "a" }, { type: "markdown" }, same);
  v.make({});
  const mount = (view: any) => { if (view.dead) throw new TypeError(RELEASED_MOUNT); return { mounted: view }; };
  assert.deepEqual(v.mount("i1:0", mount), { mounted: made[0] });
  assert.equal(v.mount("none", mount), null, "no view: the block draws inline");

  made[0].dead = true; // made in the viewer's call, gone with it
  assert.equal(v.mount("i1:0", mount), null, "released: drawn inline, the render goes on");
  assert.deepEqual(dropped, ["i1:0"], "its selection forgotten");
  assert.equal(v.dead, 1);
  assert.deepEqual(v.wanted.get("i1:0"), { props: { text: "a" }, block: { type: "markdown" } }, "asked for again");
  v.make({});
  assert.notEqual(v.entity("i1:0"), made[0]);
  assert.deepEqual(v.mount("i1:0", mount), { mounted: made[1] });

  // released and found by an update: asked for again with the new props
  made[1].dead = true;
  v.set("i1:0", { text: "z" }, { type: "markdown" }, same);
  assert.equal(v.entity("i1:0"), null);
  assert.deepEqual(v.wanted.get("i1:0")?.props, { text: "z" });
  assert.equal(v.dead, 2);
});

test("a view released three times stays inline, so the chat never redraws in a loop", () => {
  const { v, made } = views();
  const mount = (view: any) => { if (view.dead) throw new TypeError(RELEASED_MOUNT); return view; };
  v.set("k", { text: "a" }, {}, same);
  for (let n = 0; n < 3; n++) {
    v.make({});
    made.at(-1).dead = true;
    assert.equal(v.mount("k", mount), null);
  }
  assert.equal(v.wanted.size, 0, "not asked for a fourth time");
  v.set("k", { text: "a" }, {}, same);
  assert.equal(v.wanted.size, 0, "a sync doesn't ask for it again either");
  assert.equal(made.length, 3);
  // once its block has gone and comes back, it starts afresh
  v.keep(new Set());
  v.set("k", { text: "a" }, {}, same);
  assert.equal(v.wanted.size, 1);
});

test("other errors are not swallowed; blocks gone are released (a released one quietly) and no longer asked for", () => {
  const { v, made, dropped } = views();
  v.set("a", { text: "a" }, {}, same);
  v.set("b", { text: "b" }, {}, same);
  v.make({});
  assert.throws(() => v.mount("a", () => { throw new TypeError("a bug in the chat"); }), /a bug in the chat/);
  assert.ok(v.entity("a"), "kept: not a released view");
  made[1].dead = true; // b went with another view
  v.set("c", { text: "c" }, {}, same); // asked for, not made yet
  v.keep(new Set(["a"]));
  assert.deepEqual([...v.views.keys()], ["a"]);
  assert.deepEqual(dropped, ["b"]);
  assert.equal(v.wanted.size, 0);
  assert.equal(made[0].released, 0);
});

test("RetainedViews batches creation with batchLimit, prioritizes visible keys, and tracks version", () => {
  const { v, made } = views();
  assert.equal(v.version, 0);
  v.batchLimit = 2;
  v.prioritize = (k: string) => k === "m2";
  v.set("m0", { text: "0" }, {}, same);
  v.set("m1", { text: "1" }, {}, same);
  v.set("m2", { text: "2" }, {}, same);
  v.set("m3", { text: "3" }, {}, same);
  // First batch makes prioritized key ("m2") and newest remaining key ("m3").
  assert.equal(v.make({}), 2);
  assert.equal(v.version, 1);
  assert.ok(v.entity("m2"), "prioritized key created in first batch");
  assert.ok(v.entity("m3"), "newest key created next");
  assert.equal(v.wanted.size, 2);
  // Second batch finishes remaining keys.
  assert.equal(v.make({}), 2);
  assert.equal(v.version, 2);
  assert.equal(v.wanted.size, 0);
  assert.equal(made.length, 4);
  // Updating props bumps version; same props does not.
  v.set("m0", { text: "0" }, {}, same);
  assert.equal(v.version, 2);
  v.set("m0", { text: "0b" }, {}, same);
  assert.equal(v.version, 3);
  // Removing via keep bumps version.
  v.keep(new Set(["m0", "m2"]));
  assert.equal(v.version, 4);
});

test("rich.js mounts a live view where the block goes, and draws a released one inline", async () => {
  const gpuiKitSrc = `
    function node(tag) {
      const n = { tag, kids: [], calls: [] };
      const p = new Proxy(n, {
        get(t, prop) {
          if (prop in t) return t[prop];
          if (prop === "child") return (c) => {
            if (c && c.__entity === true && c.dead === true) throw new TypeError("this Entity has been released and can no longer be mounted");
            if (c != null) t.kids.push(c);
            return p;
          };
          if (prop === "children") return (cs) => { for (const c of cs ?? []) if (c != null) t.kids.push(c); return p; };
          if (prop === "when") return (on, fn) => (on ? fn(p) : p);
          return (...a) => { t.calls.push([prop, a]); return p; };
        },
      });
      return p;
    }
    export const div = () => node("div");
    export const image = () => node("image");
    export const svg = () => node("svg");
  `;
  const gpuiBaseSrc = `
    import { div } from "gpui-kit";
    export const v_flex = () => div();
    export const h_flex = () => div();
    export const TextView = new Proxy({}, { get: () => () => div() });
  `;
  const herdrSrc = `
    export const appHome = () => "/tmp/herdr-test-home";
    export const settings = () => ({});
  `;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") return { url: "retained-mock:" + specifier, shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "retained-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "retained-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "retained-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      return nextLoad(url, context);
    },
  });
  try {
    const richUrl = new URL("../../herdr-app/mods/chat/rich.js", import.meta.url).href + "?t=" + Date.now();
    const { blocks } = await import(richUrl);
    const { v, made } = views();
    const t = { foreground: "#ffffff", muted: "#999999", border: "#333333", background: "#000000", accent: "#88aaff" };
    const c: any = { t, mono: "mono", expanded: new Set(), full: new Map(), colW: 600, codeBg: "#000000", line: "#333333",
      copied: () => false, mountView: (key: string, mount: any) => v.mount(key, mount) };
    const it = { id: "i1", kind: "assistant", blocks: [
      { type: "markdown", text: "Before the code." },
      { type: "code", lang: "sh", code: "ls", lines: [[{ text: "ls" }]], open: false },
    ] };
    for (const [k, b] of it.blocks.entries()) v.set("i1:" + k, { text: (b as any).text ?? (b as any).code }, b, same);
    v.make({});
    const body = (el: any) => el.kids.map((row: any) => row.kids[0]);

    // live: each view is the only child of its block's row, as before
    const [md, code] = body(blocks(it, c));
    assert.equal(md, made[0]);
    assert.equal(code, made[1]);

    // the markdown block's view went with another view: drawn inline, the rest of the answer still there
    made[0].dead = true;
    const [mdInline, code2] = body(blocks(it, c));
    assert.notEqual(mdInline, made[0]);
    assert.notEqual(mdInline.__entity, true, "drawn inline");
    assert.equal(code2, made[1]);
    assert.ok(v.wanted.has("i1:0"), "made again by the chat's next timer");
    v.make({});
    assert.equal(body(blocks(it, c))[0], made[2]);

    // a released code view: inline too
    made[1].dead = true;
    const codeRow = body(blocks(it, c))[1];
    assert.notEqual(codeRow.__entity, true);
    assert.ok(v.wanted.has("i1:1"));
  } finally {
    hooks.deregister();
  }
});

test("the chat makes code views only in a timer its own render starts", () => {
  const main = readFileSync(new URL("../../herdr-app/mods/chat/main.js", import.meta.url), "utf8");
  // one cx.new(CodeView, ...) in the chat, handed to RetainedViews, which calls it only from make()
  assert.deepEqual(main.match(/cx\.new\(\s*CodeView\b/g), ["cx.new(CodeView"]);
  assert.match(main, /new RetainedViews\(\(props, cx\) => cx\.new\(CodeView, props\)/);
  assert.equal([...main.matchAll(/this\.code\.make\(/g)].length, 1);
  const at = main.indexOf("  makeCodeSoon(cx) {");
  assert.match(main.slice(at, at + 400), /cx\.timer\.after\(0, \(cx\) => \{[\s\S]*this\.code\.make\(cx\)/, "made in a timer");
  // started from render() only (after a frame and after a failed one): the timer belongs to the view rendering, the chat
  const render = main.slice(main.indexOf("\n  render(cx) {"), main.indexOf("\n  renderChat(cx) {"));
  assert.equal((main.match(/this\.makeCodeSoon\(cx\)/g) ?? []).length, 2);
  assert.equal((render.match(/this\.makeCodeSoon\(cx\)/g) ?? []).length, 2);
  const retained = readFileSync(new URL("../../herdr-app/mods/chat/retained.js", import.meta.url), "utf8");
  assert.equal((retained.match(/this\.create\(/g) ?? []).length, 1);
  assert.match(retained.slice(retained.indexOf("  make(cx) {")), /^  make\(cx\) \{[\s\S]*?this\.create\(/);
});

test("retained markdown CodeView clicks wake HerdrChat so flashes and run cards render", () => {
  const codeview = readFileSync(new URL("../../herdr-app/mods/chat/codeview.js", import.meta.url), "utf8");
  assert.match(codeview, /owner\.onLink\(url,\s*cx,\s*\{\s*nested:\s*true\s*\}\)/);
  const main = readFileSync(new URL("../../herdr-app/mods/chat/main.js", import.meta.url), "utf8");
  assert.match(main, /onLink\(url,\s*cx,\s*\{\s*nested\s*=\s*false\s*\}\s*=\s*\{\}\)/);
  assert.match(main, /askRun\(commands,\s*cx,\s*nested\s*=\s*false\)[\s\S]*?this\.notifyChat\(cx,\s*nested\)/);
  assert.match(main, /openSession\(address,\s*cx,\s*\{[^}]*nested\s*=\s*false[^}]*\}\s*=\s*\{\}\)[\s\S]*?this\.notifyChat\(cx,\s*nested\)/);
  assert.match(main, /openFile\(path,\s*line,\s*cx,\s*\{[^}]*nested\s*=\s*false[^}]*\}\s*=\s*\{\}\)/);
});

test("onLink honors inapse-spaces.open-url EXIT_REFUSED (4) without opening externally and waits 25s for cold browser launch", () => {
  const main = readFileSync(new URL("../../herdr-app/mods/chat/main.js", import.meta.url), "utf8");
  const at = main.indexOf("  onLink(url, cx,");
  assert.ok(at > 0);
  const body = main.slice(at, at + 1400);
  assert.match(body, /exec\(cmd\[0\],\s*args,\s*\{\s*timeout:\s*25000\s*\}\)/);
  assert.match(body, /if\s*\(r\?\.code === 0 \|\| r\?\.code === 4\)\s*return;/);
});
