// Clean chat-text copy formatter and Chat view copy-for-chat UI (chat-copy.js, cards.js, rich.js, artifacts.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
// @ts-expect-error plain JS mod module
import { formatForChat } from "../../herdr-app/mods/chat/chat-copy.js";

test("formatForChat turns realistic agent replies into clean Telegram/WhatsApp-ready plain text", () => {
  const md = [
    "## Summary",
    "",
    "I fixed the **timeout bug** in [`client.ts`](file:///home/noc/code/app/src/client.ts#L42-L58) and added retry support. See the [API docs](https://docs.example.com/retries) for details.",
    "",
    "### Changes",
    "",
    "| File | What changed | Status |",
    "| --- | --- | --- |",
    "| `src/client.ts` | Added exponential backoff (`max_retries = 3`) | Done |",
    "| `tests/client.test.ts` | Added unit tests | Done |",
    "",
    "### Next steps",
    "",
    "- [x] Run unit tests (`pnpm test`)",
    "- [ ] Deploy to staging",
    "  - Verify `retry_count` metrics",
    "",
    "> [!NOTE]",
    "> Backoff starts at **250ms** and caps at `5s`.",
    "",
    "```ts",
    "const delay = Math.min(250 * 2 ** attempt, 5000);",
    "```",
    "",
    "---",
    "",
    "Let me know if you want me to deploy now!",
  ].join("\n");

  assert.equal(formatForChat(md), [
    "Summary",
    "I fixed the timeout bug in client.ts and added retry support. See the API docs (https://docs.example.com/retries) for details.",
    "",
    "Changes",
    "• src/client.ts — What changed: Added exponential backoff (max_retries = 3) · Status: Done",
    "• tests/client.test.ts — What changed: Added unit tests · Status: Done",
    "",
    "Next steps",
    "✓ Run unit tests (pnpm test)",
    "○ Deploy to staging",
    "  - Verify retry_count metrics",
    "",
    "Note: Backoff starts at 250ms and caps at 5s.",
    "",
    "const delay = Math.min(250 * 2 ** attempt, 5000);",
    "",
    "Let me know if you want me to deploy now!",
  ].join("\n"));
});

test("formatForChat handles headings, emphasis, code spans, snake_case, math, and escapes cleanly", () => {
  assert.equal(formatForChat("# Main Title\n\n## Sub ##\n\nParagraph."), "Main Title\n\nSub\nParagraph.");
  assert.equal(formatForChat("Setext Title\n===\n\nBody text."), "Setext Title\nBody text.");
  assert.equal(formatForChat("Section\n---\n\nDetails."), "Section\nDetails.");
  assert.equal(
    formatForChat("***Both***, **bold**, __also bold__, *italic*, _also italic_, ~~strike~~."),
    "Both, bold, also bold, italic, also italic, strike.",
  );
  assert.equal(
    formatForChat("**bold with *nested italic* inside** and *italic with **bold** inside*"),
    "bold with nested italic inside and italic with bold inside",
  );
  // Preserves snake_case identifiers, arithmetic, angle-bracket types, and escaped punctuation.
  assert.equal(
    formatForChat("Keep foo_bar_baz, a_1 and b_2, 2 * 3 * 4, Array<string>, and \\*literal\\*."),
    "Keep foo_bar_baz, a_1 and b_2, 2 * 3 * 4, Array<string>, and *literal*.",
  );
  // Inline code spans keep literal markdown characters intact.
  assert.equal(
    formatForChat("Run ``a ` b`` and `**not bold**` and `[raw](https://x.com)` and ```inline```."),
    "Run a ` b and **not bold** and [raw](https://x.com) and inline.",
  );
  // HTML formatting tags and entities decode outside code; entities inside code stay literal.
  assert.equal(
    formatForChat("<b>Hi</b> &amp; <em>bye</em><br>next &quot;line&quot; `&amp;`"),
    "Hi & bye\nnext \"line\" &amp;",
  );
});

test("formatForChat formats web, mailto, reference, autolink, bare, local, and image links properly", () => {
  const md = [
    "Web: [Docs](https://example.com/docs \"Title\") and [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)).",
    "Same: [https://example.com](https://example.com) and [example.com/a](https://example.com/a/).",
    "Mail: [Support](mailto:help@example.com) and [help@example.com](mailto:help@example.com).",
    "Auto & bare: <https://a.test/x_y> and https://b.test/foo_bar_baz.",
    "Local: [cards.js](file:///home/noc/code/cards.js#L10) and [README](docs/README.md) and [Jump](#sec).",
    "Images: ![Diagram](/tmp/diag.png) ![](/tmp/blank.png) ![Hero](https://cdn.example.com/hero.png).",
    "Ref: [Guide][g] and [API].",
    "",
    "[g]: https://example.com/guide",
    "[API]: https://example.com/api",
  ].join("\n");

  assert.equal(formatForChat(md), [
    "Web: Docs (https://example.com/docs) and Wiki (https://en.wikipedia.org/wiki/Foo_(bar)).",
    "Same: https://example.com and https://example.com/a/.",
    "Mail: Support (help@example.com) and help@example.com.",
    "Auto & bare: https://a.test/x_y and https://b.test/foo_bar_baz.",
    "Local: cards.js and README and Jump.",
    "Images: Diagram  Hero (https://cdn.example.com/hero.png).",
    "Ref: Guide (https://example.com/guide) and API (https://example.com/api).",
  ].join("\n"));
});

test("formatForChat formats 2-column tables, 3+ column tables, escaped pipes, lists, quotes, and CJK/emoji", () => {
  const twoCol = [
    "| Setting | Value |",
    "| --- | --- |",
    "| Port | `3000` |",
    "| Host: | `127.0.0.1` |",
    "| Escaped | `a | b` \\| c<br>d |",
  ].join("\n");
  assert.equal(formatForChat(twoCol), [
    "• Port: 3000",
    "• Host: 127.0.0.1",
    "• Escaped: a | b | c / d",
  ].join("\n"));

  const listsAndQuotes = [
    "Steps:",
    "1. Install:",
    "   ```sh",
    "   pnpm install",
    "   ```",
    "2. Run tests",
    "",
    "- Apple",
    "- Banana",
    "",
    "> **Quoted** thought",
    "> second line",
    "",
    "# 計畫 Plan",
    "",
    "**重點** key points 🎉",
  ].join("\n");
  assert.equal(formatForChat(listsAndQuotes), [
    "Steps:",
    "1. Install:",
    "  pnpm install",
    "2. Run tests",
    "",
    "• Apple",
    "• Banana",
    "",
    "> Quoted thought",
    "> second line",
    "",
    "計畫 Plan",
    "重點 key points 🎉",
  ].join("\n"));
});

test("formatForChat stays linear O(n) on pathological inputs", () => {
  const start = performance.now();
  const brackets = "[".repeat(96 * 1024);
  assert.equal(formatForChat(brackets), brackets);
  assert.equal(formatForChat("```".repeat(32 * 1024)), "");
  const stars = "*a ".repeat(20 * 1024).trimEnd();
  assert.equal(formatForChat(stars), stars);
  assert.ok(performance.now() - start < 500, "pathological inputs should finish well under 500ms");
});

test("cards.js and artifacts.js expose lazy Copy for chat buttons alongside Copy Markdown", async () => {
  const copied: Array<{ id: string; text: string }> = [];

  const gpuiKitSrc = `
    function makeNode(tag) {
      const node = { _tag: tag, _id: null, _tooltip: null, _children: [], _clicks: [] };
      const proxy = new Proxy(node, {
        get(target, prop) {
          if (prop in target) return target[prop];
          if (prop === "id") return (v) => { target._id = v; return proxy; };
          if (prop === "tooltip") return (v) => { target._tooltip = v; return proxy; };
          if (prop === "on_click") return (fn) => { target._clicks.push(fn); return proxy; };
          if (prop === "child") return (ch) => { if (ch != null) target._children.push(ch); return proxy; };
          if (prop === "children") return (chs) => { if (Array.isArray(chs)) for (const ch of chs) if (ch != null) target._children.push(ch); return proxy; };
          if (prop === "when") return (cond, fn) => (cond ? fn(proxy) : proxy);
          if (prop === "hover") return (fn) => { fn(makeNode("hover")); return proxy; };
          return () => proxy;
        },
      });
      return proxy;
    }
    export const div = () => makeNode("div");
    export const svg = (p) => { const n = makeNode("svg"); n._svg = p; return n; };
    export const image = () => makeNode("image");
  `;
  const gpuiBaseSrc = `
    import { div } from "gpui-kit";
    export const v_flex = () => div();
    export const h_flex = () => div();
    export const TextView = { markdown: () => div() };
    export const TextareaState = class { value() { return ""; } set_value() {} };
    export const Textarea = () => div();
    export const InputState = class { value() { return ""; } set_value() {} };
    export const Input = () => div();
    export const Popup = () => div();
    export const Scrollbar = { vertical: () => div() };
    export const ScrollHandle = class {};
  `;
  const herdrSrc = `
    export const exec = async () => ({ code: 1, stdout: "", stderr: "" }); // the composer's wl-paste read
    export const appHome = () => "/tmp/herdr-test";
    export const home = () => "/tmp";
    export const settings = () => ({});
    export const readTextFile = () => "";
    export const keys = () => [];
    export const platform = () => "linux";
  `;

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
        return { url: `chat-copy-mock:${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "chat-copy-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "chat-copy-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "chat-copy-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  const findById = (node: any, id: string): any => {
    if (!node || typeof node !== "object") return null;
    if (node._id === id) return node;
    for (const ch of node._children ?? []) {
      const hit = findById(ch, id);
      if (hit) return hit;
    }
    return null;
  };

  try {
    const q = `?t=${Date.now()}`;
    const { row }: any = await import(new URL("../../herdr-app/mods/chat/cards.js", import.meta.url).href + q);
    const { ArtifactReviewPanel, artifactModal }: any = await import(new URL("../../herdr-app/mods/chat/artifacts.js", import.meta.url).href + q);

    const theme = {
      background: "#18181b", foreground: "#ffffff", muted: "#a1a1aa", dim: "#71717a",
      border: "#27272a", hover: "#27272a", raised: "#202024", surface: "#1c1c20",
      popover: "#1c1c20", accent: "#60a5fa", ansi1: "#ef4444", ansi2: "#22c55e",
      ansi3: "#eab308", ansi4: "#3b82f6", ansi5: "#a855f7", ansi6: "#06b6d4",
      blocked: "#f59e0b", working: "#60a5fa",
    };
    const makeCtx = (hoverId: string) => ({
      t: theme,
      mono: "monospace",
      line: "#27272a",
      codeBg: "#111114",
      colW: 720,
      now: 1_700_000_000_000,
      hover: hoverId,
      expanded: new Set(),
      full: new Set(),
      setHover: () => {},
      copy: (id: string, text: string) => copied.push({ id, text }),
      copied: () => false,
      quote: () => {},
      editResend: () => {},
      toggle: () => {},
      modelName: (m: string) => m,
    });

    const md = "## Done\n\nFixed **bug** in [app.ts](file:///repo/app.ts).";
    const assistantTree = row({
      kind: "item",
      item: { id: "a1", kind: "assistant", ts: 1_700_000_000_000, text: md },
      slot: true,
    }, makeCtx("a1"));

    const mdBtn = findById(assistantTree, "copy-msg:a1");
    const chatBtn = findById(assistantTree, "copy-msg-chat:a1");
    assert.ok(mdBtn, "assistant hover row renders Copy Markdown button");
    assert.ok(chatBtn, "assistant hover row renders Copy for chat button");
    assert.equal(mdBtn._tooltip, "Copy Markdown");
    assert.equal(chatBtn._tooltip, "Copy for chat (Telegram, WhatsApp…)");

    mdBtn._clicks[0]({}, {});
    chatBtn._clicks[0]({}, {});
    assert.deepEqual(copied, [
      { id: "msg:a1", text: md },
      { id: "msg-chat:a1", text: "Done\nFixed bug in app.ts." },
    ]);

    // Subagent report card gets Copy for chat too.
    const reportTree = row({
      kind: "item",
      item: { id: "r1", kind: "user", from: "t7 review", ts: 1_700_000_000_000, text: "**Found** issue" },
    }, makeCtx("r1"));
    assert.ok(findById(reportTree, "copy-msg-chat:r1"));

    // Plain user bubble stays compact without the extra hover button.
    const userTree = row({
      kind: "item",
      item: { id: "u1", kind: "user", ts: 1_700_000_000_000, text: "Hello" },
    }, makeCtx("u1"));
    assert.ok(findById(userTree, "copy-msg:u1"));
    assert.equal(findById(userTree, "copy-msg-chat:u1"), null);

    // Antigravity artifact modal exposes both Copy (Markdown) and Copy for chat.
    const artifactCopied: Array<{ id: string; text: string }> = [];
    const controls: string[] = [];
    const artifact = { name: "plan.md", status: "pending", content: "# Plan\n\n- **Step 1**\n- [Docs](https://example.com)" };
    const fakeView: any = {
      store: { state: { artifacts: [artifact] } },
      copiedAt: new Set(),
      view: "t1",
      copy: (id: string, text: string) => artifactCopied.push({ id, text }),
      control: (cmd: string) => controls.push(cmd),
    };
    const panel = new ArtifactReviewPanel(fakeView, { focus_handle: () => ({ focus() {}, release() {} }) });
    panel.modalOpen = true;
    panel.activeName = "plan.md";
    fakeView.artifacts = panel;

    const modalTree = artifactModal(fakeView, fakeView.store.state, theme, makeCtx(""));
    const artChatBtn = findById(modalTree, "art-modal-copy-chat");
    assert.ok(artChatBtn, "artifact modal renders Copy for chat button");
    artChatBtn._clicks[0]({}, {});
    assert.deepEqual(controls, ["artifact:copy-chat:plan.md"]);

    panel.control("copy-chat:plan.md", {});
    assert.deepEqual(artifactCopied, [
      { id: "artifact-chat:plan.md", text: "Plan\n• Step 1\n• Docs (https://example.com)" },
    ]);
  } finally {
    hooks.deregister();
  }
});
