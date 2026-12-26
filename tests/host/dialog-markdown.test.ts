// Rendered Markdown formatting guarantees for modal forms & dialogs:
// QuestionsForm (Codex/Claude/MCP/omp), DialogCard (select/confirm/input/editor/permission),
// artifact summaries, and echoed Codex question-reply bubbles.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

function setupGpuiMock() {
  const gpuiKitSrc = `
    function makeNode(tag, init = {}) {
      const node = {
        _tag: tag, _id: null, _children: [], _mouseDown: new Map(), _clicks: [],
        _selectable: false, _rawHtml: null, _onSelect: null, _onLink: null,
        _highlights: [], _text: init.text ?? null, _styles: {},
      };
      const proxy = new Proxy(node, {
        get(target, prop) {
          if (prop in target) return target[prop];
          if (prop === "id") return (v) => { target._id = v; return proxy; };
          if (prop === "selectable") return (v = true) => { target._selectable = Boolean(v); return proxy; };
          if (prop === "raw_html") return (v) => { target._rawHtml = v; return proxy; };
          if (prop === "on_selection_change") return (fn) => { target._onSelect = fn; return proxy; };
          if (prop === "on_link_click") return (fn) => { target._onLink = fn; return proxy; };
          if (prop === "highlight_range") return (start, end, color) => { target._highlights.push({ start, end, color }); return proxy; };
          if (prop === "on_mouse_down") return (btn, fn) => { target._mouseDown.set(btn, fn); return proxy; };
          if (prop === "on_click") return (fn) => { target._clicks.push(fn); return proxy; };
          if (prop === "child") return (ch) => { if (ch != null) target._children.push(ch); return proxy; };
          if (prop === "children") return (chs) => { if (Array.isArray(chs)) for (const ch of chs) if (ch != null) target._children.push(ch); return proxy; };
          if (prop === "when") return (cond, fn) => (cond ? fn(proxy) : proxy);
          if (prop === "hover") return (fn) => { fn(makeNode("hover")); return proxy; };
          if (["font_bold", "font_semibold", "font_medium", "italic", "line_through", "font_family", "text_color", "bg", "max_h", "overflow_y_scroll", "opacity"].includes(prop)) {
            return (...args) => { target._styles[prop] = args.length <= 1 ? (args[0] ?? true) : args; return proxy; };
          }
          return () => proxy;
        },
      });
      return proxy;
    }
    export class View {}
    export const div = () => makeNode("div");
    export const image = () => makeNode("image");
    export const svg = () => makeNode("svg");
    export const __makeNode = makeNode;
  `;
  const gpuiBaseSrc = `
    import { div, __makeNode } from "gpui-kit";
    export const v_flex = () => div();
    export const h_flex = () => div();
    export const Scrollbar = { horizontal: () => div(), vertical: () => div() };
    export const TextView = {
      markdown: (id, text) => { const n = __makeNode("TextView", { text }); n._id = id; return n; },
    };
    const makeFieldState = (init = {}) => {
      let val = init.value ?? "";
      return {
        on() {},
        value() { return val; },
        set_value(v) { val = String(v ?? ""); },
        focus() {},
        release() {},
        set_auto_grow() {},
      };
    };
    export const InputState = { new: makeFieldState };
    export const TextareaState = { new: makeFieldState };
    export const Input = { new: () => __makeNode("Input") };
    export const Textarea = { new: () => __makeNode("Textarea") };
  `;
  const herdrSrc = `
    export const appHome = () => "/tmp/herdr-test-home";
    export const home = () => "/home/noc";
    export const platform = () => "linux";
    export const exec = async () => ({ code: 0, stdout: "", stderr: "" });
    export const readTextFile = async () => null;
    export const shared = () => null;
    export const setShared = () => null;
    export const notify = () => null;
    export const run = () => null;
    export const settings = () => ({ zoom: 1, font_family: "monospace" });
    export const theme = () => ({
      background: "#111111", surface: "#181818", raised: "#222222", hover: "#2a2a2a", popover: "#191522",
      border: "#333333", input: "#444444", foreground: "#eeeeee", muted: "#aaaaaa", solid: "#ffffff", solid_foreground: "#111111",
      dim: "#777777", accent: "#5599ff", accent_foreground: "#111111", selection: "#334466",
      ansi1: "#ff5555", ansi2: "#55ff55", ansi3: "#ffff55", ansi4: "#5555ff", ansi5: "#ff55ff", ansi6: "#55ffff",
      blocked: "#ffaa00", working: "#5599ff",
    });
  `;
  return registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
        return { url: `dialog-md-mock:${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "dialog-md-mock:gpui-kit") return { format: "module", source: gpuiKitSrc, shortCircuit: true };
      if (url === "dialog-md-mock:gpui-base") return { format: "module", source: gpuiBaseSrc, shortCircuit: true };
      if (url === "dialog-md-mock:herdr") return { format: "module", source: herdrSrc, shortCircuit: true };
      return nextLoad(url, context);
    },
  });
}

function walkAll(node: any, pred: (n: any) => boolean, out: any[] = []): any[] {
  if (!node || typeof node !== "object") return out;
  if (pred(node)) out.push(node);
  for (const ch of node._children ?? []) walkAll(ch, pred, out);
  return out;
}

function collectText(node: any, out: string[] = []): string[] {
  if (typeof node === "string") { out.push(node); return out; }
  if (!node || typeof node !== "object") return out;
  if (typeof node._text === "string") out.push(node._text);
  for (const ch of node._children ?? []) collectText(ch, out);
  return out;
}

const THEME = {
  background: "#111111", surface: "#181818", raised: "#222222", hover: "#2a2a2a", popover: "#191522",
  border: "#333333", input: "#444444", foreground: "#eeeeee", muted: "#aaaaaa", solid: "#ffffff", solid_foreground: "#111111",
  dim: "#777777", accent: "#5599ff", accent_foreground: "#111111", selection: "#334466",
  ansi1: "#ff5555", ansi2: "#55ff55", ansi3: "#ffff55", ansi4: "#5555ff", ansi5: "#ff55ff", ansi6: "#55ffff",
  blocked: "#ffaa00", working: "#5599ff",
};

test("DialogCard and QuestionsForm render Markdown across questions, options, select/confirm/input/permission dialogs, and Codex replies", async () => {
  const hooks = setupGpuiMock();
  try {
    const { DialogCard }: any = await import(new URL("../../herdr-app/mods/chat/dialogs.js", import.meta.url).href);
    const { item }: any = await import(new URL("../../herdr-app/mods/chat/cards.js", import.meta.url).href);
    const { artifactDialogCard }: any = await import(new URL("../../herdr-app/mods/chat/artifacts.js", import.meta.url).href);

    const links: string[] = [];
    const selections: any[] = [];
    const copied: any[] = [];
    const answers: any[] = [];
    const c = {
      t: THEME,
      mono: "monospace",
      colW: 720,
      codeBg: "#111111",
      line: "#333333",
      expanded: new Set(),
      full: new Map(),
      cwd: "/tmp",
      now: Date.now(),
      hover: null,
      plainMode: false,
      readOnly: false,
      onLink: (url: string) => links.push(url),
      onSelect: (vid: string, sel: any, meta: any) => selections.push({ vid, sel, meta }),
      copy: (id: string, text: string) => copied.push({ id, text }),
      copied: () => false,
      setHover: () => {},
      toggle: () => {},
      more: () => {},
      quote: () => {},
      modelName: (m: string) => m,
      messageMenu: () => {},
      color: () => null,
    };
    let stopped = 0;
    const cx = { notify() {}, stop_propagation() { stopped++; }, open_url(u: string) { links.push(u); } };
    const answer = (kind: string, value: any) => answers.push({ kind, value });

    // 1. Codex-style multi-paragraph Markdown question with numbered list, bold, inline code, and formatted options
    const questionMd = [
      "Let’s find Inapse Spaces first. This won’t send messages or change Git.",
      "",
      "1. If Wrap Up isn’t open, press **Alt+Shift+W**. Choose **Projects** at the top.",
      "2. On the left, click **Inapse Spaces** or **inapse-spaces**. Run `git status` if unsure.",
      "",
      "What does that button say?",
    ].join("\n");
    const qDialog = {
      id: "dlg-codex-1",
      method: "questions",
      title: "Codex has a question",
      questions: [{
        id: "btn",
        context: "Check **Wrap Up** before answering (`Alt+Shift+W`).",
        question: questionMd,
        multiSelect: false,
        allowOther: true,
        options: [
          {
            label: "**Ask agents…** (`Alt+Shift+W`)",
            description: "Opens [Wrap Up docs](https://example.com/wrapup) and shows *live* state",
          },
          { label: "Review request" },
        ],
      }],
    };
    const card = new DialogCard(() => {}, () => {});
    card.sync(qDialog);
    const qTree = card.view(qDialog, 1, THEME, answer, c);

    // Question body is parsed into structured Markdown TextViews (with ordered list items & inline code highlight)
    const qTvs = walkAll(qTree, (n) => n._tag === "TextView");
    assert.ok(qTvs.length >= 4, `expected context + intro + 2 list items + closing prose TextViews, got ${qTvs.length}`);
    assert.ok(qTvs.every((tv) => tv._selectable === true && tv._rawHtml === false), "every dialog Markdown TextView must be selectable and disable raw HTML");
    assert.ok(qTvs.some((tv) => tv._text.includes("press **Alt+Shift+W**")), "list item 1 should render through TextView.markdown");
    const codeTv = qTvs.find((tv) => tv._text.includes("`git status`"));
    assert.ok(codeTv && codeTv._highlights.length > 0, "inline code in question Markdown should get highlight_range tint");
    // Selection callback forwards structured `{ itemId: null, source }` metadata
    codeTv._onSelect({ text: "git status" }, cx);
    assert.equal(selections.at(-1)?.meta?.itemId, null);
    assert.ok(selections.at(-1)?.meta?.source?.includes("`git status`"));
    // Ordered list markers `1.` and `2.` render as colored list bullets outside the TextView
    const allTexts = collectText(qTree);
    assert.ok(allTexts.includes("1.") && allTexts.includes("2."), "ordered list markers should be rendered cleanly");

    // Option label renders bold + monospace code spans without raw `**` or backticks, AND stays clickable to pick the exact raw label
    const opt0 = walkAll(qTree, (n) => n._id === "dlg-q-btn-0")[0];
    assert.ok(opt0, "option 0 row should exist");
    const opt0Text = collectText(opt0).join("");
    assert.equal(opt0Text.includes("**"), false, "option label should not show raw ** markers");
    assert.equal(opt0Text.includes("`"), false, "option label should not show raw backtick markers");
    assert.ok(opt0Text.includes("Ask agents…"), "option label text should be preserved");
    assert.ok(opt0Text.includes("Alt+Shift+W"), "inline code content should be preserved");
    assert.ok(walkAll(opt0, (n) => n._styles.font_bold === true).length > 0, "bold span should apply font_bold()");
    assert.ok(walkAll(opt0, (n) => Boolean(n._styles.font_family)).length > 0, "inline code span should apply monospace font_family()");
    assert.ok(walkAll(opt0, (n) => n._styles.italic === true).length > 0, "italic description span should apply italic()");

    // Clicking an inline link in the option description stops propagation and opens the URL without picking the option
    const optLink = walkAll(opt0, (n) => n._id?.startsWith("dlg-desc-dlg-codex-1-0-0-sp-"))[0];
    assert.ok(optLink, "markdown link inside option description should be clickable");
    optLink._clicks[0]({}, cx);
    assert.deepEqual(links, ["https://example.com/wrapup"]);
    assert.equal(stopped, 1);
    assert.equal(card.form.picked.get("btn").size, 0, "clicking link inside description must not accidentally pick the option");

    // Clicking the option row picks the exact raw `o.label` value for protocol submission
    opt0._clicks[0]({}, cx);
    assert.deepEqual(card.form.answers(), { btn: "**Ask agents…** (`Alt+Shift+W`)" });

    // 2. Select dialog: Markdown message + inline-Markdown options submit raw option string
    const selDialog = {
      id: "dlg-sel-1",
      method: "select",
      title: "Choose **mode** for `build`",
      message: "1. Use **Fast** for local dev\n2. Use `strict` before shipping",
      options: ["**Fast** (`dev`)", "Strict"],
    };
    card.sync(selDialog);
    const selTree = card.view(selDialog, 1, THEME, answer, c);
    const selTvs = walkAll(selTree, (n) => n._tag === "TextView");
    assert.ok(selTvs.length >= 2, "select dialog message should render Markdown list items via TextView.markdown");
    assert.ok(selTvs.every((tv) => tv._rawHtml === false));
    assert.equal(collectText(selTree).join("").includes("Choose **mode**"), false, "dialog title should format inline Markdown");
    const selOpt0 = walkAll(selTree, (n) => n._id === "dlg-opt-0")[0];
    assert.equal(collectText(selOpt0).join("").includes("**"), false, "select option should render formatted Markdown");
    selOpt0._clicks[0]({}, cx);
    assert.deepEqual(answers.at(-1), { kind: "value", value: "**Fast** (`dev`)" });

    // 3. Confirm dialog: Markdown message renders unescaped (not selectablePlain)
    const confDialog = {
      id: "dlg-conf-1",
      method: "confirm",
      title: "Proceed?",
      message: "Run `pnpm build` and update **dist/**?",
    };
    card.sync(confDialog);
    const confTree = card.view(confDialog, 1, THEME, answer, c);
    const confTv = walkAll(confTree, (n) => n._tag === "TextView")[0];
    assert.ok(confTv, "confirm message should render via TextView.markdown");
    assert.equal(confTv._text.includes("\\*\\*"), false, "confirm message must not escape Markdown markers");
    assert.ok(confTv._text.includes("**dist/**"), "confirm message should keep Markdown syntax for TextView rendering");

    // 4. Permission dialog: single-line inline code/bold AND multi-line Markdown both render through dialogMarkdown
    const permSingle = {
      id: "dlg-perm-1",
      method: "permission",
      title: "Run command?",
      message: "Checks `git status` for **dirty** files",
      choices: [{ id: "allow", label: "Allow", kind: "allow" }, { id: "deny", label: "Deny", kind: "deny" }],
    };
    card.sync(permSingle);
    const permSingleTree = card.view(permSingle, 1, THEME, answer, c);
    const permSingleTv = walkAll(permSingleTree, (n) => n._tag === "TextView")[0];
    assert.ok(permSingleTv, "single-line permission reason should render Markdown");
    assert.equal(permSingleTv._text.includes("\\`"), false, "inline code in single-line permission reason must not be escaped");
    assert.ok(permSingleTv._highlights.length > 0, "inline code in permission reason should get highlight_range");

    const permMulti = {
      id: "dlg-perm-2",
      method: "permission",
      title: "Plan ready",
      message: "# Plan\n\n- Update `dialogs.js`\n- Verify **tests**",
      choices: [{ id: "allow", label: "Approve", kind: "allow" }],
    };
    card.sync(permMulti);
    const permMultiTree = card.view(permMulti, 1, THEME, answer, c);
    assert.ok(walkAll(permMultiTree, (n) => n._id === "dlg-message")[0], "multi-line permission plan should render inside scrollable #dlg-message");
    const permMultiTvs = walkAll(permMultiTree, (n) => n._tag === "TextView");
    assert.ok(permMultiTvs.length >= 2, "plan list items should render through TextView.markdown");
    // Dialog Markdown TextView IDs stay stable across dialog id updates so GPUI updates TextViewState in place
    // rather than remounting an empty >4 KiB async-parsed TextView for 1 frame.
    const permMultiNext = { ...permMulti, id: "dlg-perm-3" };
    card.sync(permMultiNext);
    const permMultiNextTree = card.view(permMultiNext, 1, THEME, answer, c);
    assert.deepEqual(
      walkAll(permMultiNextTree, (n) => n._tag === "TextView").map((tv) => tv._id),
      permMultiTvs.map((tv) => tv._id),
      "permission dialog Markdown TextView IDs must stay stable across d.id updates",
    );

    // 5. Booldeck card title & context render Markdown
    const deckDialog = {
      id: "dlg-deck-1",
      method: "questions",
      title: "Review changes",
      questions: [{
        id: "__booldeck__",
        header: "Yes / No",
        question: "Review changes",
        inputType: "booldeck",
        booldeck: {
          yesLabel: "Approve",
          noLabel: "Reject",
          cards: [{ name: "c1", title: "Enable **strict** `mode`", context: "Applies to **all** routes." }],
        },
        options: [],
        multiSelect: false,
        allowOther: false,
      }],
    };
    card.sync(deckDialog);
    const deckTree = card.view(deckDialog, 1, THEME, answer, c);
    const deckCard = walkAll(deckTree, (n) => n._id === "dlg-deck-c1")[0];
    assert.equal(collectText(deckCard).join("").includes("Enable **strict**"), false, "booldeck card title should format inline Markdown");
    assert.ok(walkAll(deckCard, (n) => n._tag === "TextView").some((tv) => tv._text.includes("**all**")), "booldeck card context should render Markdown");

    // 6. Echoed Codex question-reply bubble in cards.js renders question Markdown too
    const replyPayload = `<send_user_message_question_reply>\n${JSON.stringify([
      { question: "1. Press **Alt+Shift+W**\n2. Click **Projects**", answer: "Ask agents…", questionItemId: "q1" },
    ])}\n</send_user_message_question_reply>`;
    const bubbleTree = item({ id: "u-codex-q", kind: "user", text: replyPayload, ts: Date.now() }, c);
    const bubbleTvs = walkAll(bubbleTree, (n) => n._tag === "TextView");
    assert.ok(bubbleTvs.some((tv) => tv._text.includes("Press **Alt+Shift+W**")), "echoed Codex question should render via TextView.markdown");

    // 7. Artifact review card summary renders Markdown
    const artTree = artifactDialogCard(
      {
        store: { state: { artifacts: [] } },
        artifacts: {
          modalOpen: false,
          activeName: "plan.md",
          loadingName: null,
          loadError: null,
          submitting: false,
          feedbackInput: null,
          feedbackValue: () => "",
          allArtifacts: () => [],
          select: () => {},
        },
        control: () => {},
      },
      {
        id: "dlg-art-1",
        method: "artifact",
        title: "Review plan",
        artifacts: [{ name: "plan.md", status: "pending", summary: "Adds **Markdown** support to `dialogs.js`.", content: "# Plan\n\nBody" }],
      },
      1,
      THEME,
      c,
    );
    const artTvs = walkAll(artTree, (n) => n._tag === "TextView");
    assert.ok(artTvs.some((tv) => tv._text.includes("Adds **Markdown** support")), "artifact summary should render through TextView.markdown");
  } finally {
    hooks.deregister();
  }
});
