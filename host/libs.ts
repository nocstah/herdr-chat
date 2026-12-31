// The libraries that draw: highlight.js (code) and beautiful-mermaid (diagrams).
// Loaded, they are more than half of an idle host's memory, and each chat has a
// host of its own: so one is loaded the first time something needs it, and a
// chat that shows no diagram never loads the diagram one.
//
// In a clone they come from node_modules. In a release they are files beside
// main.js, which scripts/build.mjs makes and names here (__HERDR_CHAT_LIBS__).
// A host outlives the folder it started from (an install replaces it while
// chats run), so it opens those files at its start and reads one when it is
// needed: an open file can still be read once its folder is gone.
import { closeSync, openSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";
import type { HLJSApi } from "highlight.js";

export type Libs = {
  /** highlight.js with its common languages (highlight-langs.ts), a third of the whole one's memory. */
  "highlight-common": HLJSApi;
  "highlight-full": HLJSApi;
  mermaid: Pick<typeof import("beautiful-mermaid"), "renderMermaidSVG" | "renderMermaidASCII">;
};

/** A release's: each library's file name in host/. Absent in a clone. */
declare const __HERDR_CHAT_LIBS__: Record<keyof Libs, string> | undefined;
const FILES = typeof __HERDR_CHAT_LIBS__ === "undefined" ? null : __HERDR_CHAT_LIBS__;

const HERE = dirname(fileURLToPath(import.meta.url));
const load = createRequire(import.meta.url);

/** Loads one library file: CommonJS, as build.mjs writes it. */
function evaluate(source: string, filename: string): unknown {
  const module: { exports: unknown } = { exports: {} };
  compileFunction(source, ["exports", "require", "module"], { filename })(module.exports, load, module);
  return module.exports;
}

const open = new Map<string, number>();
for (const name of Object.values(FILES ?? {})) {
  try {
    open.set(name, openSync(join(HERE, name), "r"));
  } catch {} // lib() says so when it is needed
}

function fromRelease(name: string): unknown {
  const path = join(HERE, name);
  const fd = open.get(name);
  // build.mjs writes ASCII. Read as UTF-8, the same text leaves some 13 MB more behind.
  const source = readFileSync(fd ?? path, "latin1");
  if (fd !== undefined) {
    open.delete(name);
    closeSync(fd);
  }
  return evaluate(source, path);
}

function fromClone(name: keyof Libs): unknown {
  if (name === "highlight-common") return load("highlight.js/lib/common");
  if (name === "highlight-full") return load("highlight.js");
  // An ES module that names no entry for require(): found as an import, then loaded by its path.
  return load(fileURLToPath(import.meta.resolve("beautiful-mermaid")));
}

const loaded: Partial<Libs> = {};

/** The library, loaded on its first use. Throws when it can't be. */
export function lib<K extends keyof Libs>(name: K): Libs[K] {
  return (loaded[name] ??= (FILES ? fromRelease(FILES[name]) : fromClone(name)) as Libs[K]);
}

/** Lets a loaded library go, once another one does its work. */
export function dropLib(name: keyof Libs): void {
  delete loaded[name];
}
