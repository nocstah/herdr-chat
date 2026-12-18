import { truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { idle } from "./harness.ts";
import { codexHost } from "../fake-codex/host.ts";

const model = "gpt-6.3-astra";
const catalog = (id: string, levels: string[]) => ({
  id, model: id, displayName: id, defaultReasoningEffort: "medium",
  supportedReasoningEfforts: levels.map((reasoningEffort) => ({ reasoningEffort })),
  inputModalities: id === model ? ["text", "image", "audio"] : ["text"],
});
const models = [catalog(model, ["low", "medium", "high", "max", "ultra", "persistent"]), catalog("small", ["low", "medium"])];

test("Persistent is local to a supported chat, restores the last effort, and never starts a turn on its own", async () => {
  const h = await codexHost({ name: "persistent", scenario: { models, model, effort: "high" } });
  try {
    const c = h.client;
    await c.waitFor(idle, 10000);
    assert.deepEqual((await c.req("models")).models.map((m: any) => !!m.persistent), [true, false]);
    const menu = () => c.state.commands.filter((x: any) => ["persistent", "goal"].includes(x.name)).map((x: any) => x.name);
    assert.deepEqual(menu(), ["persistent", "goal"]);
    await assert.rejects(c.req("send", { text: "/goal !echo unsafe" }), /on its own/);
    await assert.rejects(c.req("send", { text: "/goal /new" }), /on its own/);
    await c.req("send", { text: "/persistent" });
    await c.waitFor((x) => x.state.thinking === "persistent", 3000);
    await c.req("send", { text: "/goal" });
    assert.equal(h.requests("thread/settings/update").length, 1);
    await c.req("send", { text: "/persistent off" });
    await c.waitFor((x) => x.state.thinking === "high", 3000);
    await assert.rejects(c.req("send", { text: "/persistent maybe" }), /Use \/persistent/);
    await c.req("set_thinking", { level: "persistent" });
    await c.req("set_model", { model: "openai/small" });
    await c.waitFor((x) => x.state.model?.id === "small" && x.state.thinking === "medium", 3000);
    assert.deepEqual(menu(), []);
    await assert.rejects(c.req("send", { text: "/persistent" }), /Select a model/);
    await assert.rejects(c.req("set_thinking", { level: "persistent" }), /does not offer/);
    assert.deepEqual(h.requests("thread/settings/update").map((r) => r.params.effort), ["persistent", "high", "persistent", "medium"]);
    assert.equal(h.requests("turn/start").length, 0);
    assert.equal(c.items.filter((i) => i.kind === "user").length, 0);
  } finally { await h.stop(); }
});

test("a Persistent goal can sleep, take a steer on the same turn and finish", async () => {
  const h = await codexHost({ name: "persistent-steer", speed: 1, scenario: {
    model, models, effort: "max", prompts: [{ match: "^Watch the fixture$", steps: [{ sleep: 750 }, { text: "Done" }] }],
  } });
  try {
    const c = h.client;
    await c.waitFor(idle, 10000);
    await c.req("send", { text: "/goal Watch the fixture" });
    await c.waitFor((x) => x.state.activityText === "∞ Sleeping", 4000);
    assert.equal(c.state.phase, "working");
    assert.equal(c.state.thinking, "persistent");
    await assert.rejects(c.req("send", { text: "/persistent" }), /current turn/);
    await c.req("send", { text: "Check the second fixture too" });
    await c.waitFor(idle, 5000);
    assert.equal(h.requests("turn/start").length, 1);
    assert.equal(h.requests("turn/start")[0].params.input[0].text, "Watch the fixture");
    assert.equal(h.requests("turn/steer").length, 1);
    assert.equal(c.state.activityText, null);
    assert.equal(c.state.thinking, "persistent");
  } finally { await h.stop(); }
});

test("a resumed Persistent effort can return to the catalog default and Plan mode keeps its permissions", async () => {
  const h = await codexHost({ name: "persistent-plan", scenario: { models, model, effort: "persistent" } });
  try {
    const c = h.client;
    await c.waitFor(idle, 10000);
    await c.req("set_permission_mode", { mode: "plan" });
    await c.req("send", { text: "/persistent" });
    await c.waitFor((x) => x.state.thinking === "medium", 3000);
    await c.req("send", { text: "/persistent on" });
    const last = h.requests("thread/settings/update").at(-1).params;
    assert.equal(last.collaborationMode.mode, "plan");
    assert.equal(last.collaborationMode.settings.reasoning_effort, "persistent");
    assert.equal(last.approvalPolicy, undefined);
    assert.equal(last.sandboxPolicy, undefined);
  } finally { await h.stop(); }
});

test("only explicit audio attachments travel as localAudio, including steers and edited follow-ups", async () => {
  const h = await codexHost({ name: "audio", speed: 1, scenario: {
    model, models, prompts: [{ match: "^Listen$", steps: [{ sleep: 900 }, { text: "Done" }] }],
  } });
  try {
    const c = h.client;
    await c.waitFor(idle, 10000);
    assert.equal(c.state.capabilities.audio, true);
    const path = join(h.dir, "test clip.wav");
    const wav = Buffer.alloc(46);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(38, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24);
    wav.writeUInt32LE(16000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(2, 40);
    writeFileSync(path, wav);
    await assert.rejects(c.req("send", { audio: [path] }), /Attach an MP3 or WAV/);
    const copy = await c.req("attach_file", { path, copy: true });
    const audio = [copy.path];
    const other = await c.req("attach_file", { path, copy: true });
    truncateSync(other.path, 32 * 1024 * 1024);
    await assert.rejects(c.req("send", { audio: [...audio, other.path] }), /32 MiB/);
    truncateSync(other.path, 0);
    await assert.rejects(c.req("send", { audio: [other.path] }), /non-empty/);
    await c.req("send", { text: "Listen", audio });
    await c.waitFor((x) => x.state.activityText === "∞ Sleeping", 3000);
    assert.deepEqual(h.requests("turn/start")[0].params.input.at(-1), { type: "localAudio", path: copy.path });
    assert.ok(c.items.some((i) => i.kind === "user" && i.text === "Listen\n[Audio: test clip.wav]"));
    await c.req("send", { text: "later", mode: "followUp", audio });
    await c.waitFor((x) => x.state.queue.followUp.length, 2000);
    const edit = await c.req("queue_edit", { message: c.state.queue.followUpIds[0] });
    assert.deepEqual(edit.audio, audio);
    await c.req("send", { audio: edit.audio, mode: "steer" });
    await c.waitFor(idle, 5000);
    assert.deepEqual(h.requests("turn/steer")[0].params.input, [{ type: "localAudio", path: copy.path }]);
    await c.req("set_model", { model: "openai/small" });
    await assert.rejects(c.req("send", { text: "Listen", audio }), /accepts audio/);
    await c.req("send", { text: "@test.wav" });
    assert.deepEqual(h.requests("turn/start").at(-1).params.input.map((x: any) => x.type), ["text"]);
  } finally { await h.stop(); }
});

test("Persistent on an older app-server applies on the next turn and preserves a queued task", async () => {
  const h = await codexHost({ name: "persistent-compat", speed: 1, scenario: {
    models, model, effort: "ultra", settingsUpdateUnsupported: true, default: [{ sleep: 400 }, { text: "Done" }],
  } });
  try {
    const c = h.client;
    await c.waitFor(idle, 10000);
    await c.req("send", { text: "/goal First task" });
    await c.waitFor((x) => x.state.activityText === "∞ Sleeping", 4000);
    await c.req("send", { text: "/goal edit the code", mode: "followUp" });
    await c.waitFor((x) => idle(x) && h.requests("turn/start").length === 2, 5000);
    // The first turn/start override also applies to subsequent turns.
    const turns = h.requests("turn/start");
    assert.deepEqual(turns.map(r => r.params.input[0].text), ["First task", "edit the code"]);
    assert.equal(turns[0].params.effort, "persistent");
    assert.equal(turns[1].params.effort, undefined);
    assert.equal(c.state.thinking, "persistent");
    await c.req("send", { text: "/persistent off" });
    await c.waitFor((x) => x.state.thinking === "ultra", 2000);
  } finally { await h.stop(); }
});
