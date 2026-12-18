// Unit tests for Herdr Desktop ChatView Image Gallery pure logic & settings helpers.
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error: plain JS mod loaded directly
import { DEFAULT_IMAGE_GALLERY, GALLERY_WIDTH_DEFAULT, GALLERY_WIDTH_MAX, GALLERY_WIDTH_MIN, clampGalleryWidth, closeGalleryState, collectFallbackMedia, createGalleryState, dismissNarrowGalleryNotice, filterGalleryMedia, findGalleryIndex, normalizeImageGalleryMode, openGalleryState, resolveHomeRel, resolveSessionMedia, syncGalleryMedia, unseenGalleryCount } from "../../herdr-app/mods/chat/gallery-logic.js";
// @ts-expect-error: plain JS mod loaded directly
import { DEFAULT_IMAGE_GALLERY as FF_DEFAULT_IMAGE_GALLERY, imageGalleryOf, withImageGallery } from "../../herdr-app/mods/new-chat/first-face.js";

test("imageGalleryOf / withImageGallery settings round-trip cleanly", () => {
  assert.equal(DEFAULT_IMAGE_GALLERY, "auto");
  assert.equal(FF_DEFAULT_IMAGE_GALLERY, "auto");
  assert.equal(imageGalleryOf(null), "auto");
  assert.equal(imageGalleryOf({ display: { imageGallery: "manual" } }), "manual");
  assert.equal(imageGalleryOf({ display: { imageGallery: "off" } }), "off");
  assert.equal(imageGalleryOf({ display: { imageGallery: "bogus" } }), "auto");
  const next = withImageGallery({ display: { replyStyle: "plain" }, claude: { face: "chat" } }, "manual");
  assert.deepEqual(next, { display: { replyStyle: "plain", imageGallery: "manual" }, claude: { face: "chat" } });
  assert.equal(normalizeImageGalleryMode("off"), "off");
  assert.equal(normalizeImageGalleryMode("weird"), "auto");
});

test("clampGalleryWidth respects min, max, and 45% of outer width", () => {
  assert.equal(clampGalleryWidth(null, 1200), GALLERY_WIDTH_DEFAULT);
  assert.equal(clampGalleryWidth(120, 1200), GALLERY_WIDTH_MIN);
  assert.equal(clampGalleryWidth(900, 1600), GALLERY_WIDTH_MAX);
  assert.equal(clampGalleryWidth(500, 900), Math.floor(900 * 0.45));
});

test("filterGalleryMedia, findGalleryIndex, and fallback derivation work across origins and aliases", () => {
  const media = [
    { id: "m1", itemId: "x1", origin: "command", path: "/a/g1/hero.png", aliases: ["/a/p1/hero.png"], name: "hero.png", autoTrigger: true },
    { id: "m2", itemId: "u1", origin: "user", path: "/a/u1-1.png", name: "paste.png", autoTrigger: false },
    { id: "m3", itemId: "x2", origin: "write", path: "/a/g2/chart.svg", name: "chart.svg", autoTrigger: true },
  ];
  const outputs = filterGalleryMedia(media, "outputs");
  assert.deepEqual(outputs.map((m: any) => m.id), ["m3", "m1"], "newest-first outputs without user pastes");
  const all = filterGalleryMedia(media, "all");
  assert.deepEqual(all.map((m: any) => m.id), ["m3", "m2", "m1"]);
  assert.equal(findGalleryIndex(outputs, "/a/p1/hero.png"), 1, "matches deduped alias path");
  assert.equal(findGalleryIndex(outputs, "/a/g2/chart.svg"), 0);

  const fb = resolveSessionMedia({}, [
    { id: "x1", kind: "tool", title: "$ gen", images: ["/a/t1.png"], imageSizes: [{ w: 100, h: 80 }], ts: 10 },
    { id: "a1", kind: "assistant", blocks: [{ type: "image", alt: "fig", path: "/a/fig.png", size: { w: 50, h: 50 } }], ts: 20 },
  ]);
  assert.equal(fb.length, 2);
  assert.equal(fb[0].origin, "tool_result");
  assert.equal(fb[1].origin, "markdown");
  assert.equal(collectFallbackMedia([]).length, 0);
});

test("syncGalleryMedia smart auto-trigger: ignores snapshot & user pastes, auto-opens on wide, shows bar on narrow, respects close until next batch", () => {
  let g = createGalleryState();
  const mOld = { id: "m1", itemId: "x1", origin: "command", path: "/p/1.png", name: "1.png", autoTrigger: true };
  // 1. Initial snapshot never auto-opens or marks unseen.
  let r = syncGalleryMedia(g, [mOld], { isSnapshot: true, mode: "auto", canDock: true });
  g = r.state;
  assert.equal(g.open, false);
  assert.equal(r.autoOpened, false);
  assert.equal(unseenGalleryCount(g, [mOld]), 0);

  // 2. Live user paste never auto-opens.
  const mUser = { id: "m2", itemId: "u1", origin: "user", path: "/p/u.png", name: "u.png", autoTrigger: false };
  r = syncGalleryMedia(g, [mOld, mUser], { isSnapshot: false, mode: "auto", canDock: true });
  g = r.state;
  assert.equal(g.open, false);
  assert.equal(unseenGalleryCount(g, [mOld, mUser]), 0);

  // 3. Live command output on wide pane auto-opens and selects newest!
  const mCmd1 = { id: "m3", itemId: "x2", origin: "command", path: "/p/2.png", name: "2.png", autoTrigger: true };
  r = syncGalleryMedia(g, [mOld, mUser, mCmd1], { isSnapshot: false, mode: "auto", canDock: true });
  g = r.state;
  assert.equal(g.open, true);
  assert.equal(r.autoOpened, true);
  assert.equal(g.selectedId, "m3");
  assert.ok(g.newBatchIds.has("m3"));

  // 4. User closes gallery; re-syncing same media keeps it closed.
  g = closeGalleryState(g, [mOld, mUser, mCmd1]);
  assert.equal(g.open, false);
  r = syncGalleryMedia(g, [mOld, mUser, mCmd1], { isSnapshot: false, mode: "auto", canDock: true });
  assert.equal(r.state.open, false);

  // 5. On narrow pane (< 880px), live command output does NOT auto-cover chat; shows narrow bar instead.
  const mCmd2 = { id: "m4", itemId: "x3", origin: "command", path: "/p/3.png", name: "3.png", autoTrigger: true };
  r = syncGalleryMedia(g, [mOld, mUser, mCmd1, mCmd2], { isSnapshot: false, mode: "auto", canDock: false });
  g = r.state;
  assert.equal(g.open, false);
  assert.equal(r.narrowNotified, true);
  assert.equal(g.narrowNoticeCount, 1);

  // Dismissing narrow bar clears count and unseen.
  g = dismissNarrowGalleryNotice(g, [mOld, mUser, mCmd1, mCmd2]);
  assert.equal(g.narrowNoticeCount, 0);
  assert.equal(unseenGalleryCount(g, [mOld, mUser, mCmd1, mCmd2]), 0);

  // 6. Manual mode: never auto-opens, increments unseen badge dot until user opens.
  const mCmd3 = { id: "m5", itemId: "x4", origin: "command", path: "/p/4.png", name: "4.png", autoTrigger: true };
  r = syncGalleryMedia(g, [mOld, mUser, mCmd1, mCmd2, mCmd3], { isSnapshot: false, mode: "manual", canDock: true });
  g = r.state;
  assert.equal(g.open, false);
  assert.equal(unseenGalleryCount(g, [mOld, mUser, mCmd1, mCmd2, mCmd3]), 1);
  g = openGalleryState(g, [mOld, mUser, mCmd1, mCmd2, mCmd3]);
  assert.equal(g.open, true);
  assert.equal(unseenGalleryCount(g, [mOld, mUser, mCmd1, mCmd2, mCmd3]), 0);
});

test("resolveHomeRel handles direct appHome paths and shared data/herdr-chat across pop-out windows", () => {
  const mainHome = "/home/noc/.config/herdr-app";
  const popoutHome = "/home/noc/.local/state/omarelay/popout-windows/chat-tv-6e03700965e6";
  const popoutThumb = `${popoutHome}/data/herdr-chat/gallery/tv-6e03700965e6/gallery-25f3/thumb.png`;
  const mainThumb = `${mainHome}/data/herdr-chat/gallery/tv-6e03700965e6/gallery-25f3/thumb.png`;

  assert.equal(resolveHomeRel(mainThumb, mainHome), "data/herdr-chat/gallery/tv-6e03700965e6/gallery-25f3/thumb.png");
  assert.equal(resolveHomeRel(popoutThumb, mainHome), "data/herdr-chat/gallery/tv-6e03700965e6/gallery-25f3/thumb.png");
  assert.equal(resolveHomeRel(mainThumb, popoutHome), "data/herdr-chat/gallery/tv-6e03700965e6/gallery-25f3/thumb.png");
  assert.equal(resolveHomeRel("/etc/passwd", mainHome), null);
  assert.equal(resolveHomeRel("/tmp/random/data/herdr-chat/images/x.png", mainHome), null);
  assert.equal(resolveHomeRel(`${popoutHome}/data/herdr-chat/../secret.txt`, mainHome), null);
  assert.equal(resolveHomeRel(`${mainHome}/../../etc/passwd`, mainHome), null);
  assert.equal(resolveHomeRel(`${mainHome}/data\\herdr-chat\\x.png`, mainHome), null);
  assert.equal(resolveHomeRel(`${mainHome}/data/herdr-chat/x.png\0.png`, mainHome), null);
});
