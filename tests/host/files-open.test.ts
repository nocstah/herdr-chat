// Opening files and folders from chat links in Herdr's files viewer mod
// (`my-files` or `better-files`) via herdr-app/mods/chat/files-mod.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  externalFileOpener,
  findExistingEditorTerminal,
  findFilesMod,
  hasFilesPanel,
  isDefaultAppFallback,
  isDirectMedia,
  isMacPackage,
  isNonTextBinary,
  matchUniqueSuffix,
  openFileWithDeps,
  openInFilesMod,
  pageOpener,
  pickOpenExternalFolderCommand,
  pickOpenMediaCommand,
  relativeSearchSpecs,
  reuseEditorTerminal,
  revealFolderInFilesPanel,
  rootFor,
  // @ts-expect-error a plain JS module of the mod's
} from "../../herdr-app/mods/chat/files-mod.js";

function makeApi({
  spaces = [{ id: "s1", active: true, tabs: [{ id: "t1" }] }],
  panes = [{ pane: "p1", tab: "t1", mod: "chat" }] as Array<{ pane: string; tab: string; mod?: string; terminal?: string }>,
  terminals = [] as Array<Record<string, any>>,
  shared = {} as Record<string, any>,
  layout = { id: "root", children: [{ id: "files", content: { mod: "my-files" } }] },
  now = 1_700_000_000_000,
  nonce = "abc123",
} = {}) {
  const store: Record<string, any> = structuredClone(shared);
  const runs: Array<{ name: string; args?: Record<string, any> }> = [];
  let clock = now;
  return {
    store,
    runs,
    setNow: (v: number) => { clock = v; },
    api: {
      spaces: () => spaces,
      panes: () => panes,
      terminals: () => terminals,
      layout: () => layout,
      shared: (k: string) => store[k],
      setShared: (k: string, v: any) => { store[k] = v; },
      run: (name: string, args?: Record<string, any>) => { runs.push({ name, args }); },
      now: () => clock,
      nonce: () => nonce,
    },
  };
}

test("findFilesMod prefers my-files, detects better-files, and ignores built-in files", () => {
  assert.equal(findFilesMod({ id: "root", children: [{ id: "files", content: { mod: "my-files" } }] }), "my-files");
  assert.equal(findFilesMod({ id: "root", children: [{ id: "files", content: { mod: "better-files" } }] }), "better-files");
  assert.equal(
    findFilesMod({ id: "root", children: [{ id: "a", content: { mod: "better-files" } }, { id: "b", content: { mod: "my-files" } }] }),
    "my-files",
  );
  assert.equal(findFilesMod({ id: "root", children: [{ id: "files", content: { mod: "files" } }] }), null);
  assert.equal(hasFilesPanel({ id: "root", children: [{ id: "files", content: { mod: "files" } }] }), true);
  assert.equal(hasFilesPanel({ id: "root", children: [{ id: "main", content: { tab: "active" } }] }), false);
});

test("rootFor keeps project cwd for project files and uses parent dir for external artifacts", () => {
  assert.equal(rootFor("/home/noc/code/omarelay/docs/herdr-app.md", "/home/noc/code/omarelay"), "/home/noc/code/omarelay");
  assert.equal(
    rootFor("/home/noc/.gemini/antigravity-cli/brain/id/desktop-mobile-parity-plan.md", "/home/noc/code/omarelay"),
    "/home/noc/.gemini/antigravity-cli/brain/id",
  );
});

test("openInFilesMod opens an external markdown artifact in a new my-files preview tab without forcing a line jump", () => {
  const { api, store, runs } = makeApi();
  const path = "/home/noc/.gemini/antigravity-cli/brain/id/desktop-mobile-parity-plan.md";
  const res = openInFilesMod("my-files", { path, line: null, anchor: null, cwd: "/home/noc/code/omarelay", space: "s1", machine: null }, api);

  assert.equal(res?.how, "my-files");
  assert.equal(res?.action, "new");
  assert.equal(store["my-files.jump"], undefined, "no line/anchor jump so markdown opens in Preview");
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.name, "tab.new");
  assert.equal(runs[0]!.args?.mod, "my-files");
  assert.equal(runs[0]!.args?.name, "desktop-mobile-parity-plan.md");
  assert.deepEqual(runs[0]!.args?.props?.file, {
    path,
    root: "/home/noc/.gemini/antigravity-cli/brain/id",
    on: null,
  });
  const viewerId = runs[0]!.args?.props?.viewer;
  assert.equal(store["my-files.viewers"][viewerId].preview, true);
});

test("openInFilesMod jumps to explicit line or heading anchor in my-files", () => {
  const { api, store, runs } = makeApi();
  openInFilesMod("my-files", {
    path: "/home/noc/code/omarelay/integrations/herdr-app/inapse-spaces/usage.js",
    line: 85,
    anchor: null,
    cwd: "/home/noc/code/omarelay",
    space: "s1",
    machine: null,
  }, api);

  assert.equal(store["my-files.jump"].line, 85);
  assert.equal(store["my-files.jump"].path, "/home/noc/code/omarelay/integrations/herdr-app/inapse-spaces/usage.js");
  assert.equal(runs[0]!.args?.props?.file.root, "/home/noc/code/omarelay");

  const { api: api2, store: store2 } = makeApi();
  openInFilesMod("my-files", {
    path: "/home/noc/code/omarelay/docs/herdr-app.md",
    line: null,
    anchor: "links",
    cwd: "/home/noc/code/omarelay",
    space: "s1",
    machine: null,
  }, api2);
  assert.equal(store2["my-files.jump"].line, 0);
  assert.equal(store2["my-files.jump"].anchor, "links");
});

test("openInFilesMod selects an already-open tab and reuses a preview tab while clearing sticky markdown mode", () => {
  const pathA = "/home/noc/code/omarelay/docs/a.md";
  const pathB = "/home/noc/code/omarelay/docs/b.md";
  const { api, store, runs } = makeApi({
    spaces: [{ id: "s1", active: true, tabs: [{ id: "t1" }, { id: "t2" }] }],
    panes: [
      { pane: "p1", tab: "t1", mod: "chat" },
      { pane: "p2", tab: "t2", mod: "my-files" },
    ],
    shared: {
      "my-files.viewers": {
        v1: { space: "s1", tab: "t2", preview: true, markdown: "code", file: { path: pathA, root: "/home/noc/code/omarelay", on: null } },
      },
    },
  });

  // Same file -> selects existing tab
  const r1 = openInFilesMod("my-files", { path: pathA, line: null, anchor: null, cwd: "/home/noc/code/omarelay", space: "s1", machine: null }, api);
  assert.equal(r1?.action, "select");
  assert.deepEqual(runs, [{ name: "tab.select", args: { id: "t2" } }]);

  // Different file -> reuses preview tab and resets sticky `markdown: "code"`
  runs.length = 0;
  const r2 = openInFilesMod("my-files", { path: pathB, line: null, anchor: null, cwd: "/home/noc/code/omarelay", space: "s1", machine: null }, api);
  assert.equal(r2?.action, "reuse");
  assert.equal(store["my-files.viewers"].v1.file.path, pathB);
  assert.equal("markdown" in store["my-files.viewers"].v1, false);
  assert.deepEqual(runs, [
    { name: "tab.rename", args: { id: "t2", name: "b.md" } },
    { name: "tab.select", args: { id: "t2" } },
  ]);
});

test("openInFilesMod supports remote spaces and better-files", () => {
  const { api, store, runs } = makeApi({
    spaces: [{ id: "cypherpunk/s1", active: true, tabs: [{ id: "cypherpunk/t1" }] }],
    panes: [{ pane: "cypherpunk/p1", tab: "cypherpunk/t1", mod: "chat" }],
  });
  const res = openInFilesMod("better-files", {
    path: "/remote/proj/README.md",
    line: 12,
    anchor: null,
    cwd: "/remote/proj",
    space: "cypherpunk/s1",
    machine: "cypherpunk",
  }, api);
  assert.equal(res?.how, "better-files");
  assert.equal(store["my-files.jump"], undefined, "better-files does not write my-files.jump");
  assert.equal(runs[0]!.args?.mod, "better-files");
  assert.equal(runs[0]!.args?.space, "cypherpunk/s1");
  assert.deepEqual(runs[0]!.args?.props?.file, { path: "/remote/proj/README.md", root: "/remote/proj", on: "cypherpunk" });
});

test("revealFolderInFilesPanel opens the Files panel for folders inside cwd and ignores external ones", () => {
  const { api, store, runs } = makeApi();
  const r1 = revealFolderInFilesPanel({ path: "/home/noc/code/omarelay/docs", cwd: "/home/noc/code/omarelay", machine: null }, api);
  assert.deepEqual(r1, { how: "my-files" });
  assert.equal(store["my-files.reveal"].path, "/home/noc/code/omarelay/docs");
  assert.deepEqual(runs, [
    { name: "layout.select", args: { stack: "panel-body", child: "files" } },
    { name: "layout.show", args: { id: "panel" } },
  ]);

  const { api: api2, runs: runs2 } = makeApi();
  const r2 = revealFolderInFilesPanel({ path: "/etc", cwd: "/home/noc/code/omarelay", machine: null }, api2);
  assert.equal(r2, null);
  assert.equal(runs2.length, 0);
});

test("pageOpener: a page of this computer goes to the opener another mod shares for clicks on its type, not a line of its source", () => {
  const browser = { name: "this space's browser", command: ["/usr/bin/python3", "/o/scripts/ovis.py", "workspace-browsers", "app-browse"], types: ["html", "pdf"], clicks: ["html", "htm"] };
  const { api } = makeApi({ shared: { "my-files.open-with": { other: { name: "x", command: ["x"], types: ["md"] }, "inapse-spaces": browser } } });
  assert.deepEqual(pageOpener({ path: "/tmp/a/Report.HTML", line: null, machine: null }, api), { name: "this space's browser", command: browser.command });
  // a type it opens from a menu only, a line, another machine's file, no extension: the viewer as before
  assert.equal(pageOpener({ path: "/tmp/a/doc.pdf", line: null, machine: null }, api), null);
  assert.equal(pageOpener({ path: "/tmp/a/page.html", line: 42, machine: null }, api), null);
  assert.equal(pageOpener({ path: "/srv/page.html", line: null, machine: "box" }, api), null);
  assert.equal(pageOpener({ path: "/tmp/a/html", line: null, machine: null }, api), null);
  // nothing shared, or an entry without a whole command: none
  assert.equal(pageOpener({ path: "/tmp/a/page.html", machine: null }, makeApi().api), null);
  assert.equal(pageOpener({ path: "/tmp/a/page.html", machine: null }, makeApi({ shared: { "my-files.open-with": { b: { name: "b", command: ["x", ""], clicks: ["html"] } } } }).api), null);
});

test("isDirectMedia and pickOpenMediaCommand route local audio/video directly to the default desktop app", () => {
  assert.equal(isDirectMedia({ path: "/tmp/demo.mp4", line: null, machine: null }), true);
  assert.equal(isDirectMedia({ path: "/tmp/clip.WEBM", line: null, machine: null }), true);
  assert.equal(isDirectMedia({ path: "/tmp/audio.wav", line: null, machine: null }), true);
  assert.equal(isDirectMedia({ path: "/tmp/demo.mp4", line: 10, machine: null }), false);
  assert.equal(isDirectMedia({ path: "/tmp/demo.mp4", line: null, machine: "box" }), false);
  assert.equal(isDirectMedia({ path: "/tmp/sheet.png", line: null, machine: null }), false);

  const linux = pickOpenMediaCommand("/tmp/demo.mp4", "linux");
  assert.equal(linux.program, "/bin/sh");
  assert.equal(linux.args.at(-1), "/tmp/demo.mp4");
  const mac = pickOpenMediaCommand("/tmp/demo.mp4", "darwin");
  assert.deepEqual(mac, { program: "open", args: ["/tmp/demo.mp4"] });
  const win = pickOpenMediaCommand("C:/demo.mp4", "win32");
  assert.equal(win.program, "powershell.exe");
});

test("pickOpenExternalFolderCommand uses shared file manager, platform defaults, and blocks macOS bundles", () => {
  assert.equal(isMacPackage("/Applications/Safari.app"), true);
  assert.equal(isMacPackage("/Applications/Safari.app/"), true);
  assert.equal(isMacPackage("/Users/noc/.codex/pets"), false);

  assert.deepEqual(
    pickOpenExternalFolderCommand("/home/noc/.codex/pets", "linux", { command: ["nautilus", "--new-window"] }),
    { program: "nautilus", args: ["--new-window", "/home/noc/.codex/pets"] },
  );
  const linux = pickOpenExternalFolderCommand("/home/noc/.codex/pets", "linux", null);
  assert.equal(linux?.program, "/bin/sh");
  assert.equal(linux?.args.at(-1), "/home/noc/.codex/pets");
  assert.deepEqual(pickOpenExternalFolderCommand("/Users/noc/.codex/pets", "darwin", null), { program: "open", args: ["/Users/noc/.codex/pets"] });
  assert.equal(pickOpenExternalFolderCommand("/Applications/Foo.app", "darwin", null), null);
  assert.deepEqual(pickOpenExternalFolderCommand("C:/Users/noc/pets", "win32", null), { program: "explorer.exe", args: ["C:\\Users\\noc\\pets"] });
});

test("relativeSearchSpecs and matchUniqueSuffix resolve sibling repos and unique suffixes safely", () => {
  const specs = relativeSearchSpecs("herdr-chat/pet.js", "/home/noc/code/inapse-spaces", [
    { id: "s1", folder: "/home/noc/code/inapse-spaces" },
    { id: "s2", folder: "/srv/other/herdr-chat" },
  ]);
  assert.deepEqual(specs, [
    { root: "/srv/other/herdr-chat", subPath: "pet.js", isDir: false },
    { root: "/home/noc/code/herdr-chat", subPath: "pet.js", isDir: false },
    { root: "/home/noc/code/inapse-spaces", subPath: "herdr-chat/pet.js", isDir: false },
  ]);
  assert.deepEqual(relativeSearchSpecs("../secret.txt", "/home/noc/code/inapse-spaces", []), []);
  assert.deepEqual(relativeSearchSpecs("/abs/file.js", "/home/noc/code/inapse-spaces", []), []);

  const repoFiles = [
    "integrations/claude-spaces/skills/omarchy-make-pet/scripts/pet_craft.py",
    "integrations/a/util.js",
    "integrations/b/util.js",
  ];
  assert.equal(matchUniqueSuffix(repoFiles, "scripts/pet_craft.py", false), "integrations/claude-spaces/skills/omarchy-make-pet/scripts/pet_craft.py");
  assert.equal(matchUniqueSuffix(repoFiles, "util.js", false), null, "ambiguous suffix returns null");
  assert.equal(matchUniqueSuffix(repoFiles, "scripts", true), "integrations/claude-spaces/skills/omarchy-make-pet/scripts");
  assert.equal(matchUniqueSuffix(repoFiles, "missing.py", false), null);
});

test("isDefaultAppFallback and isNonTextBinary protect terminal editors from binary files without executing scripts", () => {
  for (const p of ["/home/noc/Downloads/doc.pdf", "/tmp/shot.PNG", "/tmp/sheet.xlsx", "/tmp/clip.mp4"]) {
    assert.equal(isDefaultAppFallback({ path: p, machine: null }), true, p);
    assert.equal(isNonTextBinary({ path: p, machine: null }), true, p);
  }
  // Remote files never run local default apps, but are still blocked from terminal text editors
  assert.equal(isDefaultAppFallback({ path: "/srv/doc.pdf", machine: "omac" }), false);
  assert.equal(isNonTextBinary({ path: "/srv/doc.pdf", machine: "omac" }), true);

  // Archives/executables/fonts/databases: never opened in default app AND never opened in nvim
  for (const p of ["/tmp/a.zip", "/tmp/a.wasm", "/tmp/a.exe", "/tmp/a.sqlite", "/tmp/font.woff2", "/tmp/pkg.deb"]) {
    assert.equal(isDefaultAppFallback({ path: p, machine: null }), false, p);
    assert.equal(isNonTextBinary({ path: p, machine: null }), true, p);
  }

  // Scripts, source files, HTML, and SVG are text and never auto-dispatched to default app
  for (const p of ["/tmp/run.sh", "/tmp/index.html", "/tmp/logo.svg", "/tmp/app.desktop", "/tmp/notes.md"]) {
    assert.equal(isDefaultAppFallback({ path: p, machine: null }), false, p);
    assert.equal(isNonTextBinary({ path: p, machine: null }), false, p);
  }
});

test("openFileWithDeps opens PDFs/images/docs in default-app instead of nvim when layout has no files viewer (pop-out)", async () => {
  const popoutLayout = { id: "popout-root", children: [{ id: "chat-popout-body", content: { mod: "chat" } }] };
  const pdf = "/home/noc/Downloads/X870E-AORUS-MASTER-X3D-BIOS-Checklist.pdf";

  // 1. Pop-out without my-files.open-with -> falls back directly to default-app, never spawns editor
  {
    const { api } = makeApi({ layout: popoutLayout });
    const execs: Array<{ program: string; args: string[] }> = [];
    let spawned = 0;
    const res = await openFileWithDeps(
      { path: pdf, line: null, anchor: null, cwd: "/home/noc/Jarvis", tab: "tb1", space: "sp1", machine: null },
      {
        api,
        platform: "linux",
        execCmd: async (program: string, args: string[]) => { execs.push({ program, args }); return { code: 0, stdout: "", stderr: "" }; },
        spawnEditor: async () => { spawned++; return { how: "editor", terminal: "t99", argv: [] }; },
      },
    );
    assert.deepEqual(res, { how: "default-app" });
    assert.equal(spawned, 0);
    assert.equal(execs.length, 1);
    assert.equal(execs[0]!.args.at(-1), pdf);
  }

  // 2. Pop-out where pageOpener refuses -> falls back to default-app (not nvim) and preserves refused reason
  {
    const browser = { name: "this space's browser", command: ["python3", "/o/scripts/ovis.py", "workspace-browsers", "app-browse"], clicks: ["pdf"] };
    const { api } = makeApi({ layout: popoutLayout, shared: { "my-files.open-with": { "inapse-spaces": browser } } });
    const execs: Array<{ program: string; args: string[] }> = [];
    let spawned = 0;
    const res = await openFileWithDeps(
      { path: pdf, line: null, anchor: null, cwd: "/home/noc/Jarvis", tab: "tb1", space: "sp1", machine: null },
      {
        api,
        platform: "linux",
        execCmd: async (program: string, args: string[]) => {
          execs.push({ program, args });
          if (program === "python3") return { code: 4, stdout: "", stderr: "Outside workspace project\n" };
          return { code: 0, stdout: "", stderr: "" };
        },
        spawnEditor: async () => { spawned++; return { how: "editor", terminal: "t99", argv: [] }; },
      },
    );
    assert.deepEqual(res, { how: "default-app", refused: "Outside workspace project" });
    assert.equal(spawned, 0);
    assert.equal(execs.length, 2);
  }

  // 3. Main window (has my-files) where pageOpener refuses -> still opens in my-files with refused reason
  {
    const browser = { name: "this space's browser", command: ["python3", "/o/scripts/ovis.py", "workspace-browsers", "app-browse"], clicks: ["pdf"] };
    const { api } = makeApi({ shared: { "my-files.open-with": { "inapse-spaces": browser } } });
    const res = await openFileWithDeps(
      { path: pdf, line: null, anchor: null, cwd: "/home/noc/Jarvis", tab: "t1", space: "s1", machine: null },
      {
        api,
        platform: "linux",
        execCmd: async () => ({ code: 4, stdout: "", stderr: "Browser disabled\n" }),
        spawnEditor: async () => { throw new Error("should not spawn editor"); },
      },
    );
    assert.equal(res.how, "my-files");
    assert.equal(res.refused, "Browser disabled");
  }

  // 4. Default-app failure on PDF in pop-out throws instead of falling through to herdr-nvim or $EDITOR
  {
    const { api } = makeApi({ layout: popoutLayout });
    let nvimCalled = 0;
    let editorCalled = 0;
    await assert.rejects(
      () => openFileWithDeps(
        { path: pdf, line: null, anchor: null, cwd: "/home/noc/Jarvis", tab: "tb1", space: "sp1", machine: null },
        {
          api,
          platform: "linux",
          execCmd: async () => ({ code: 1, stdout: "", stderr: "No PDF viewer installed\n" }),
          openHerdrNvim: async () => { nvimCalled++; return { how: "herdr-nvim" }; },
          spawnEditor: async () => { editorCalled++; return { how: "editor", terminal: "t99", argv: [] }; },
        },
      ),
      /No PDF viewer installed/,
    );
    assert.equal(nvimCalled, 0);
    assert.equal(editorCalled, 0);
  }

  // 5. Non-allowlisted binaries (.zip) and remote binaries (.pdf on omac) are refused without spawning editor or default app
  for (const target of [
    { path: "/tmp/archive.zip", machine: null },
    { path: "/srv/report.pdf", machine: "omac" },
  ]) {
    const { api } = makeApi({ layout: popoutLayout });
    let execCalled = 0;
    let editorCalled = 0;
    await assert.rejects(
      () => openFileWithDeps(
        { ...target, line: null, anchor: null, cwd: "/tmp", tab: "tb1", space: "sp1" },
        {
          api,
          platform: "linux",
          execCmd: async () => { execCalled++; return { code: 0, stdout: "", stderr: "" }; },
          spawnEditor: async () => { editorCalled++; return { how: "editor", terminal: "t99", argv: [] }; },
        },
      ),
      /Cannot open binary file/,
    );
    assert.equal(execCalled, 0);
    assert.equal(editorCalled, 0);
  }

  // 6. Direct media (.mp4) failure in pop-out does not invoke default-app twice and never falls through to editor
  {
    const { api } = makeApi({ layout: popoutLayout });
    let execCalled = 0;
    let editorCalled = 0;
    await assert.rejects(
      () => openFileWithDeps(
        { path: "/tmp/demo.mp4", line: null, anchor: null, cwd: "/tmp", tab: "tb1", space: "sp1", machine: null },
        {
          api,
          platform: "linux",
          execCmd: async () => { execCalled++; return { code: 1, stdout: "", stderr: "gio failed\n" }; },
          spawnEditor: async () => { editorCalled++; return { how: "editor", terminal: "t99", argv: [] }; },
        },
      ),
      /gio failed/,
    );
    assert.equal(execCalled, 1);
    assert.equal(editorCalled, 0);
  }
});

test("findExistingEditorTerminal and openFileWithDeps reuse live/in-flight editor terminals instead of spawning duplicate splits", async () => {
  const popoutLayout = { id: "popout-root", children: [{ id: "chat-popout-body", content: { mod: "chat" } }] };
  const note = "/home/noc/Jarvis/notes.md";

  // 1. Live terminal matched via herdr-chat.editor-file or legacy argv is reused and its pane focused
  {
    const terminals = [
      {
        address: "t3cb",
        state: "live",
        argv: ["omarchy-launch-editor", "--inline", note],
        labels: { "herdr-chat.editor": "1", "herdr.space": "sp1", "herdr.tab": "tb1" },
      },
    ];
    const panes = [{ pane: "p-ed", tab: "tb1", terminal: "t3cb" }];
    const { api, runs } = makeApi({ layout: popoutLayout, terminals, panes });
    const found = findExistingEditorTerminal({ path: note, space: "sp1", tab: "tb1", machine: null }, api);
    assert.equal(found?.address, "t3cb");
    assert.equal(findExistingEditorTerminal({ path: note, space: "sp1", tab: "tb2", machine: null }, api), null);
    assert.equal(findExistingEditorTerminal({ path: note, space: "sp1", tab: "tb1", machine: "omac" }, api), null);
    assert.deepEqual(reuseEditorTerminal({ path: note, space: "sp1", tab: "tb1", machine: null }, api), {
      how: "editor",
      terminal: "t3cb",
      reused: true,
    });
    assert.deepEqual(runs, [{ name: "pane.focus", args: { pane: "p-ed" } }]);
  }

  // 2. Concurrent double-click and immediate follow-up click only spawn one editor; exiting allows fresh spawn
  {
    const terminals: Array<Record<string, any>> = [];
    const { api, setNow } = makeApi({ layout: popoutLayout, terminals, now: 1_700_000_000_000 });
    const editorInFlight = new Map();
    const editorRecent = new Map();
    let spawns = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });

    const deps = {
      api,
      platform: "linux",
      editorInFlight,
      editorRecent,
      execCmd: async () => ({ code: 0, stdout: "", stderr: "" }),
      spawnEditor: async (target: any) => {
        spawns++;
        if (spawns === 1) await gate;
        const addr = `t${100 + spawns}`;
        return { how: "editor", terminal: addr, argv: ["nvim", target.path] };
      },
    };
    const click = { path: note, line: null, anchor: null, cwd: "/home/noc/Jarvis", tab: "tb1", space: "sp1", machine: null };

    const p1 = openFileWithDeps(click, deps);
    const p2 = openFileWithDeps(click, deps);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(spawns, 1, "concurrent clicks share one in-flight spawn");
    assert.equal(r1.terminal, "t101");
    assert.equal(r2.terminal, "t101");
    assert.equal(r2.reused, true);

    // Immediate 3rd click before terminals() reflects t101 reuses recent spawn
    setNow(1_700_000_000_500);
    const r3 = await openFileWithDeps(click, deps);
    assert.equal(spawns, 1, "recent spawn deduplicates before terminals() updates");
    assert.equal(r3.terminal, "t101");
    assert.equal(r3.reused, true);

    // Once t101 exits, clicking again spawns a fresh editor
    terminals.push({
      address: "t101",
      state: "finished",
      argv: ["nvim", note],
      labels: { "herdr-chat.editor": "1", "herdr-chat.editor-file": note, "herdr.space": "sp1", "herdr.tab": "tb1" },
    });
    const r4 = await openFileWithDeps(click, deps);
    assert.equal(spawns, 2, "exited editor terminal is not reused");
    assert.equal(r4.terminal, "t102");
  }
});

test("pop-out window forwards non-page files to Main Herdr via inapse-spaces.open-file and falls back when bridge fails", async () => {
  const popoutLayout = { id: "popout-root", children: [{ id: "chat-popout-body", content: { mod: "chat" } }] };
  const opener = { command: ["python3", "/opt/omarelay/scripts/popout_window.py", "open-file"] };

  // 1. Pop-out window (no my-files in layout) forwards markdown/code/line/anchor/space/cwd to Main Herdr
  {
    const { api } = makeApi({ layout: popoutLayout, shared: { "inapse-spaces.open-file": opener } });
    const execs: Array<{ program: string; args: string[] }> = [];
    let editorSpawns = 0;
    const target = {
      path: "/home/noc/Jarvis/AGENTS.md",
      line: 24,
      anchor: null,
      cwd: "/home/noc/Jarvis",
      tab: "tb1",
      space: "sp-jarvis",
      machine: null,
    };
    assert.deepEqual(externalFileOpener(target, api), {
      program: "python3",
      args: [
        "/opt/omarelay/scripts/popout_window.py",
        "open-file",
        "--path", "/home/noc/Jarvis/AGENTS.md",
        "--space", "sp-jarvis",
        "--cwd", "/home/noc/Jarvis",
        "--line", "24",
      ],
    });
    const res = await openFileWithDeps(target, {
      api,
      platform: "linux",
      execCmd: async (program: string, args: string[]) => {
        execs.push({ program, args });
        return { code: 0, stdout: '{"ok":true}', stderr: "" };
      },
      spawnEditor: async () => { editorSpawns++; return { how: "editor", terminal: "t99" }; },
    });
    assert.deepEqual(res, { how: "my-files", action: "external" });
    assert.equal(execs.length, 1);
    assert.equal(editorSpawns, 0, "forwarded files never spawn $EDITOR");
  }

  // 2. When the external bridge fails (e.g. Main Herdr closed), text files still fall back to editor
  {
    const { api } = makeApi({ layout: popoutLayout, shared: { "inapse-spaces.open-file": opener } });
    let editorSpawns = 0;
    const res = await openFileWithDeps(
      { path: "/home/noc/Jarvis/notes.md", line: null, anchor: null, cwd: "/home/noc/Jarvis", tab: "tb1", space: "sp-jarvis", machine: null },
      {
        api,
        platform: "linux",
        execCmd: async () => ({ code: 1, stdout: "", stderr: "Main Herdr window is not open" }),
        spawnEditor: async () => { editorSpawns++; return { how: "editor", terminal: "t200" }; },
      },
    );
    assert.equal(res.how, "editor");
    assert.equal(editorSpawns, 1);
  }

  // 3. Inside Main Herdr (my-files present in layout), local openInFilesMod runs directly without calling external bridge
  {
    const { api, runs } = makeApi({ shared: { "inapse-spaces.open-file": opener } });
    let execs = 0;
    const res = await openFileWithDeps(
      { path: "/home/noc/Jarvis/AGENTS.md", line: null, anchor: null, cwd: "/home/noc/Jarvis", tab: "t1", space: "s1", machine: null },
      {
        api,
        platform: "linux",
        execCmd: async () => { execs++; return { code: 0, stdout: "", stderr: "" }; },
      },
    );
    assert.equal(res.how, "my-files");
    assert.equal(res.action, "new");
    assert.equal(execs, 0);
    assert.equal(runs[0]?.name, "tab.new");
  }
});
