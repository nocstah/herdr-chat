// chat (the herdr-chat mod): an agent (Pi, Claude Code, Codex) as a native chat in a Herdr tab. A `tab.new {mod: "chat",
// props: {chat, cwd}}` pane. It finds (or starts) the chat's herdr-chat-host in
// a herdr-core terminal whose pane sits in this tab, hidden (hostpane.js: the
// tab and the agents list show the agent's status, nothing draws the host),
// connects over TCP and renders the host's timeline. It never talks to Pi directly.
//
// Modules: connection (host life + socket), hostpane (the host's hidden pane), store (state + items), rows
// (items → timeline rows: work groups, footers, activity), timeline (own
// measured scroller), cards (rows), rich (blocks, code, diffs, output),
// composer (text, keys, the card), chrome (footer controls, statuses,
// widgets, queue, the plan strip, empty state), menus (slash/@ menus, pickers), dialogs,
// files (open in an editor), keymap (its key bindings, kept when Herdr rebuilds
// the app's keymap), debug (E2E dump).
//
// Commands (`chat.<c>`, also how E2E drives what a click does):
//   focus · toggle:<id> (an item, a group `g-…`, `code:…`) · click:<control>
//   · scroll:up|down · hover:<itemId> · svghover:<itemId>:<k> (a diagram's ⤢ hint) · key:<k> · drop:<paths> · clear · type:<text>
//   · wheel:<dy> (the open menu or picker, as the mouse wheel does) · outside (a press outside it)
//   · shortcut:<action> (keys.default.json's actions, as their keys do)
//   controls: chip:model|thinking|permission, latest, send, stop, restart,
//   dialog:submit|cancel|choice:<id>|reason:<text>|other:<q>:<text>,
//   picker:<n>, picker:scope:<n> (its scope tabs: /resume's folder/all, /model's accounts), copy:<itemId>, edit:<itemId>, open:<itemId>, enlarge:<itemId>:<k> (the viewer: viewer.js, its own viewer:… commands),
//   enlarge:chip:<i>, chip-x:<i> (a composer image chip's thumbnail and ✕),
//   widget:<key>, status:hide|show:<key>, queue:edit|move|remove:<message id> (a queued row),
//   status:toggle-hidden, statuses (the +N popover), plan (opens or closes the plan strip's steps),
//   handoff:return|show|close|cancel (the hand-off banner), conflict:go|take

import { View, div } from "gpui-kit";
import { fps_monitor } from "gpui-fps";
import { v_flex, h_flex, Popup, ScrollHandle } from "gpui-base";
import * as herdr from "herdr";
import { ConversationMemory } from "./continuity.js";
import { conversationRows } from "./continuity-view.js";
import { RetainedViews } from "./retained.js";
import { agents, appHome, closeOverlay, focused, hc, home, keys, layout, nextCommand, notify, openOverlay, panes, props, run, settings, setShared, shared, spaces, terminals, theme, updates, window as appWindow } from "herdr";
import { UNSENT, faceOf, facesOf, flip, sharedFace } from "./faces.js";
import {
  activityMenuItems,
  agentSelectionForChat,
  appendQuoteToDraft,
  assistantCopyText,
  formatActivityLog,
  formatSelectionQuote,
  messageMenuItems,
  noticeText,
  placeSelectionPill,
  planCopyText,
  quotaErrorCopyText,
  selectionForQuote,
  toolCopyText,
  updateCodeSelection,
  updateSelection,
  visibleActivityEntries,
} from "./selcopy.js";
import { buildChatMenu, paneMenuItems, resolveChatPane } from "./panemenu.js";
import { groupVerificationBlocks, verificationOpen } from "./verification.js";
import { MessageMenu } from "./msgmenu.js";
import { formatForChat } from "./chat-copy.js";
import { HOVER_CLAIM_MS, consumeShieldedTyping, isKeysBusy, markTypingShielded, mayClaim, typedChar } from "./claim.js";

/** Lightweight retained child view for the inline Chat companion pet so sprite ticks,
 *  roaming, dragging, and 60fps gravity drops re-render only the pet node instead of the
 *  entire Chat timeline + glass gradient stack. */
class ChatPetView extends View {
  init(props) {
    this.ownerId = props?.ownerId ?? null;
    this.rev = props?.rev ?? 0;
  }

  update(props) {
    this.ownerId = props?.ownerId ?? this.ownerId;
    this.rev = props?.rev ?? 0;
  }

  render(cx) {
    const owner = owners.get(this.ownerId);
    if (!owner || owner.closed || !owner.lastPetInput) return div().size(0);
    const chatPet = owner.chatPet?.render({ ...owner.lastPetInput, cx }) ?? null;
    if (!chatPet) return div().size(0);
    // On its own box it's drawn in that box's row (`rowLeft`, `rowTop`), else over the composer.
    const top = chatPet.rowTop ?? chatPet.top ?? -(chatPet.height - 6);
    const left = chatPet.rowLeft ?? chatPet.left;
    const placed = left !== null && left !== undefined
      ? div().absolute().top(top).left(left).transition("left", { duration: chatPet.glide ? 95 : 1, easing: "linear" }).child(chatPet.el)
      : div().absolute().top(top).right(10).child(chatPet.el);
    return div().relative().w_full().h(0).child(placed);
  }
}

// What each chat pane shows, for the agents list (mods/chat-agents/chat-focus.js): pane → agent's terminal.
const SHOWS = "herdr-chat.panes";
// A terminal view's pane → its terminal, for the top bar's switch (mods/chat-switch).
const VIEW_PANES = "herdr-chat.views";
// Agent terminal address → live chat id (ids only, never message text), so sibling mods (inapse-spaces) can enqueue follow-ups directly into this chat's host.
const CHATS = "herdr-chat.chats";
import os from "os";
import { randomBytes } from "crypto";
import * as fs from "fs/promises";
import { Buffer } from "buffer";
import { exec } from "herdr";
import { allModPanes, modPanes, readDoc } from "./place.js";
import { bare, machineOf, qualify } from "./machines.js";
import { getDoc, hideHost, locate } from "./hostpane.js";
import { SHORTCUTS, actionName, errors as keyErrors, keyHint, loadShortcuts, shortcuts, withKey } from "./shortcuts.js";
import { keepKeys } from "./keymap.js";
import { Connection, hostSide, hostTerminal, readConfig, readSharedStatus, runsHost } from "./connection.js";
import { KEEP_ITEMS, MAX_VIEW_ITEMS, Store, TRIM_AT } from "./store.js";
import { OVERSCAN, Timeline, appZoom } from "./timeline.js";
import { TOOL_PREVIEW, asLines, findMark, lineOf, planProgress, row, toolOutputSpec } from "./cards.js";
import { copyButton, replyBlocks, selectablePlain } from "./rich.js";
import { nextPlanOpen, samePlan } from "./plan-logic.js";
import { fileLink, resolveFilePath } from "./paths.js";
import { buildChatSessionIndex, extractSessionTokens, linkSessions, resolveSessionTarget, sessionLink } from "./session-links.js";
import { findAutoRan, hasTabBlock, localFolderCandidates, oneLine as bangLine, pickLocalSpace, pickSpawnTerminalCommand, runLink, runMarkKey, shouldSpawnTerminalWindow, tabScript, terminalScript } from "./bang.js";
import { Find, searchLoaded } from "./find.js";
import { buildHandoffBrief, formatProviderTab, isLoopbackUrl, loopbackModelsUrl, parseOpenAiModelsPayload, prepareModelPicker } from "./model-picker.js";
import { buildRows, cardLive, defaultOpen, groupCards, plainProgress } from "./rows.js";
import { space } from "./space.js";
import { ACTIVITY_HEIGHT_MIN, activityDrawer, backgroundStrip, clampActivityHeight, editingQueuedBar, effortLabel, emptyState, micButton, planStrip, plusButton, preparingState, queueChips, queueLabels, sharedUnavailableState, underRow, widgetTray } from "./chrome.js";
import { SwarmPanel, swarmDrawer, swarmModal, swarmStrip } from "./swarm.js";
import { ArtifactReviewPanel, artifactDialogCard, artifactModal, artifactStrip } from "./artifacts.js";
import { BtwPane, btwStrip } from "./btw.js";
import { BTW_PANES_SHARED, BTW_QUOTE_SHARED, btwQuoteStale, btwSplitPending, findLiveBtwPane, parseBtwInput } from "./btw-logic.js";
import { pendingArtifactsOf } from "./artifact-logic.js";
import { RecapReplies } from "./recap-replies.js";
import { DEFAULT_RECAP_FOOTER, DEFAULT_RECAP_REPLIES, RECAP_FOOTER_SHARED, RECAP_REPLIES_SHARED, normalizeRecapFooterMode, resolveActivityAutoCollapse, resolvePlanAutoCollapse } from "./recap-replies-logic.js";
import {
  DEFAULT_IMAGE_GALLERY,
  DEFAULT_INLINE_IMAGES,
  GALLERY_JUMP_SHARED,
  GALLERY_PANES_SHARED,
  GALLERY_QUOTE_SHARED,
  GALLERY_TOGGLE_SHARED,
  GALLERY_WIDTH_DEFAULT,
  GALLERY_WIDTH_MIN,
  IMAGE_GALLERY_MODES,
  IMAGE_GALLERY_SHARED,
  PANE_GALLERY_SWITCH_SHARED,
  clampGalleryWidth,
  closeGalleryState,
  copyImageFileToClipboard,
  createGalleryState,
  dismissNarrowGalleryNotice,
  filterGalleryMedia,
  findComparePair,
  findGalleryIndex,
  formatImageQuoteRef,
  isOutputMedia,
  normalizeImageGalleryMode,
  normalizeInlineImagesMode,
  openGalleryState,
  resolveSessionMedia,
  syncGalleryMedia,
  unseenGalleryCount,
} from "./gallery-logic.js";
import { galleryNarrowBar, galleryPanel } from "./gallery.js";
import { bgDetailCopyText, bgDetailLines, bgTicking } from "./background.js";
import { openExternalFolder, openFile, openFolder, resolveRelativeFallback } from "./files.js";
import { Composer, composerRenderSnapshot, shouldNotifyOnComposerChange } from "./composer.js";
import { Picker, menuView, slashItems, wheel as wheelMenu } from "./menus.js";
import { DialogCard } from "./dialogs.js";
import { Debug } from "./debug.js";
import { Updater, quiet } from "./update.js";
import { CodeView, owners } from "./codeview.js";
import { Viewer, readSvgSize } from "./viewer.js";
import { TermBar } from "./termbar.js";
import { DOCK_MIN, ModUi } from "./modui.js";
import { DEFAULT_PROVIDER, MOD, PROVIDERS, PROVIDER_NAMES, alpha, beginChatFrame, endChatFrame, frameWindow, homeRel, icon, isLazyImage, message, monoFont, plural, relTime, spansText, spinner, tildePath, typedText, unwrapHc, unwrapTeammate } from "./util.js";
import { isSystemItem, parseSystemEnvelope } from "./envelopes.js";
import { themeSig } from "./flavor.js";
import { MAC } from "./platform.js";
import { pickFiles } from "./file-picker.js";
import {
  ATTACHMENTS_POLICY_SHARED,
  DEFAULT_ATTACHMENTS_POLICY,
  chipSendPath,
  docChipBadge,
  hasConvertingDocs,
  isConvertibleDocPath,
  isImagePath,
  nextToggleMode,
  normalizeAttachmentsPolicy,
  recommendFileMode,
} from "./doc-logic.js";
import { assembleMessageWithPastes, canUnpackInline, createPastedChip, findMatchingPasteChip, formatCount, pasteChipTitle, rebalancePasteModes } from "./paste.js";
import { failedSendSummary, mergeDraftIntoComposer, removeFailedSend, retainFailedSend } from "./unsent.js";
import { beginEditingQueued, discardEditingQueued, resolveComposerUp, resolveEmptyComposerEnter } from "./queue-logic.js";
import { GLASS_SHARED, glassColumnPalette, glassTint, resolveChatGlass } from "./glass.js";
import { ChatPet, resolveChatPetAsset, resolveChatPetHeight, resolveDoneUserBubblePerch } from "./pet.js";
import { ChatBoxes, carriedPet } from "./pet-boxes.js";
import { DEFAULT_REPLY_STYLE, REPLY_STYLE_SHARED, REPLY_STYLES, normalizeReplyStyle, styleLabel, styleOptions } from "./reply-style.js";
import { COVER_SHARED, READY_SHARED, instantLaunch, startupStatus, matchesStartupDraft, isChatPreparing, isCoveredByLauncher, preparingProgress } from "./preparing.js";
import { SHARED_PANES, buildSharedPaneEntry, formatSharedDiagnostics, mergeSharedPaneMap, nextSharedStatus, removeSharedPaneEntry, resolveSharedConnState } from "./teammate.js";
import { shouldVisitTerminalForSlash } from "./slash-policy.js";

function streamingAnswer(item) {
  return item.kind === "assistant" && item.streaming && !item.parent && !item.error &&
    !item.stopReason && Boolean(item.text?.trim());
}

const COL_MAX = 800;
const APP_READ_AFTER_ECHO = 380; // ms from seeing a label echo to just before the app's next read (beforeAppRead)
const CONSUMED_INITIAL_PROMPTS = new Set();
const INITIAL_PROMPT_MAX_AGE_MS = 120_000;
let VIEWS = 0;
const MAINTENANCE_TICKS = 5;
const POLL_GROUP_MS = 100;
let nextMaintenancePhase = 0;
// A visibility hint for idle chats sharing this window. Keep just pane ids, never
// terminal records. Actions and the active chat always use a fresh tick snapshot.
let visiblePanes = null;
let backgroundStatuses = null;

// Only passive chat/terminal face polls can join a nearby read of this machine.
// Drop it on settlement. Focus, resize, edits and orphan checks need fresh data.
const faceReads = new Map();
function pollFaces(machine, fresh) {
  const at = Date.now();
  const pending = faceReads.get(machine);
  if (!fresh && pending && at >= pending.at && at - pending.at < POLL_GROUP_MS) return pending;
  const read = { at, doc: readDoc(machine).finally(() => {
    if (faceReads.get(machine) === read) faceReads.delete(machine);
  }) };
  faceReads.set(machine, read);
  return read;
}

const IMAGE = /\.(png|jpe?g|gif|webp)$/i;

// A model provider's name for the model picker's scope tabs: its id with the dashes
// out. The agent names its providers (two Claude Code logins are two providers, so an
// account is a tab); the mod names none of them.
const modelTab = formatProviderTab;

const LINE_IDS = new WeakMap();
let NEXT_LINE_ID = 0;
/** In-memory cache of recently observed Herdr sessions (never persisted to shared.json). */
const RECENT_SESSIONS = new Map();
// How long a view reuses its session index. A draw links every prose chunk (and syncCode signs every markdown block),
// and each build reads every agent, terminal, space and pane: built per chunk, a long chat's draw ran past Herdr's
// 50 ms render budget and was cut off ("interrupted"), leaving the view blank. A link can lag a session by this much.
const SESSION_INDEX_MS = 1000;
const NO_SESSIONS = { resolve: () => null, signatureFor: () => "" };
const linesIdOf = (lines) => {
  if (!lines || typeof lines !== "object") return 0;
  let id = LINE_IDS.get(lines);
  if (!id) { id = ++NEXT_LINE_ID; LINE_IDS.set(lines, id); }
  return id;
};

// Whether a block's view needs new props (main.js setCodeProps / setOutputProps / setDiffProps).
const sameCodeProps = (p, props) => {
  if (Boolean(p.output) !== Boolean(props.output) || Boolean(p.diff) !== Boolean(props.diff)) return false;
  if (p.output) {
    return p.linesId === props.linesId && p.first === props.first && p.headFirst === props.headFirst && p.folded === props.folded && p.previewCap === props.previewCap && p.colorKey === props.colorKey && p.themeKey === props.themeKey;
  }
  if (p.diff) {
    return p.linesId === props.linesId && p.itemId === props.itemId && p.themeKey === props.themeKey;
  }
  return p.markdown === props.markdown && p.code === props.code && p.lang === props.lang && p.full === props.full && p.copied === props.copied && p.themeKey === props.themeKey && p.findQuery === props.findQuery && p.sessionKey === props.sessionKey && p.linesId === props.linesId;
};

export default class HerdrChat extends View {
  init(_props, cx) {
    const p = props() ?? {};
    if (p.messageMenu) {
      // Right-click menu (copy + pane actions), opened by a chat as a popup (msgmenu.js).
      this.messageMenuView = new MessageMenu(p.messageMenu, cx);
      return;
    }
    if (p.viewer) {
      // An enlarged image or diagram, opened by a chat as an overlay (viewer.js: zoom and pan).
      this.viewer = new Viewer(p.viewer, cx);
      return;
    }
    if (p.termbar) {
      // The bar over an agent's terminal a chat opened in a dialog (termbar.js).
      this.termbar = new TermBar(p.termbar, cx);
      return;
    }
    if (p.btw) {
      // Split-right ephemeral `/btw` side-chat pane connected to the parent chat's host (btw.js).
      this.btwView = new BtwPane(p.btw, cx);
      return;
    }
    this.chat = p.chat ?? "c-unknown";
    // A sub-agent's chat (docs/dev/research/subagent-chat.md): its host is another agent's child, started
    // with `hc run` (bin/herdr-chat-subagent), and is the parent's to end. This view never starts, kills,
    // restarts, hides or moves it. `peek`: the chat as the agents list's peek dialog (no place, no
    // layout writes); `subagent`: the chat in a tab of its own (Open as tab), the host left paneless.
    this.sub = p.peek || p.subagent || null;
    this.peekMode = Boolean(p.peek);
    // Popped-out ChatView (in-window floating overlay or standalone OS window): ChatPopoutBar owns the
    // top-bar Chat <-> Terminal toggle and Gallery stays in the bottom composer footer.
    let extChatHost = false;
    try { extChatHost = shared("inapse-spaces.ext-host")?.target === "chat"; } catch {}
    this.popoutMode = Boolean(p.popout || extChatHost);
    // Team Chat Sharing guest view (props.shared): attaches to a local ViewerShareBridge speaking v1 WS, never runs hc or a local agent host.
    this.sharedChat = p.shared && typeof p.shared === "object" ? p.shared : null;
    this.sharedEndedReason = null;
    this.sharedEndedMessage = null;
    this.sharedLogOpen = false;
    this.sharedStatusDiag = null;
    this._sharedJoinedAt = Date.now();
    this._sharedTracker = { wasWorking: false, done: false, statusKey: null, statusAt: this._sharedJoinedAt };
    this._sharedPaneId = null;
    // The terminal view (faces.js): this chat is the chat face of a Claude Code or Codex terminal. Its host
    // reads the TUI's session and types into it; it has no pane of its own, and the tab is the terminal's.
    // The props name the terminal as its machine's document does ("t5"): `view` is the app's name for it.
    this.viewAttach = !this.sub && !this.sharedChat && typeof p.attach === "string" ? bare(p.attach) : null;
    this.provider = p.provider ?? null; // an id of PROVIDERS; null: the registry's, else DEFAULT_PROVIDER
    this.launch = this.viewAttach && !this.popoutMode && !p.initialPrompt
      ? instantLaunch(shared("inapse-spaces.chat-launches")?.[p.attach], this.viewAttach, this.provider, this.chat)
      : null;
    this.cwd = p.cwd || null;
    this.store = new Store();
    // What the agent's mods draw (Claude Code: panes, the band above the composer): modui.js.
    this.modUi = new ModUi(this);
    this.timeline = new Timeline("herdr-chat-timeline");
    this.expanded = new Set();
    this._expandedVer = 0;
    this.full = new Map();
    this.dialog = new DialogCard((cx) => { this.debug?.mark(); cx?.notify(); }, () => this.composer.focus());
    this.dismissedQuotaId = null;
    this.activityOpen = true;
    this._activityRestoreOnWork = false;
    this._activityPinnedForRecap = false;
    this._recapVisibleLastFrame = false;
    this.planOpen = false;
    this.planShown = null;
    this._planRestoreOnWork = false;
    this._planPinnedForRecap = false;
    this.activityFollow = true;
    this.activityScroll = ScrollHandle.new();
    this.activityScrollCount = 0;
    this.activityPointerDown = false;
    this.activityHeight = null; // per-tab dragged height in layout px (null: auto-fit up to prefs.activityHeight || 240)
    this.activityMeasuredH = 0; // last measured logical height of #activity-log
    this.activityResize = null; // active top-edge drag state while resizing #activity-drawer
    this.activityResizeHover = false;
    this._activityResizeTapAt = 0;
    this._activityOtherBottomH = 0;
    this.swarm = new SwarmPanel(this, cx);
    this.artifacts = new ArtifactReviewPanel(this, cx);
    this.recapReplies = new RecapReplies(this);
    this._hasInapseSpaces = null;
    if (typeof herdr.readTextFile === "function" && !(typeof herdr.checking === "function" && herdr.checking())) {
      cx.spawn(async (cx2) => {
        try {
          const raw = await herdr.readTextFile(`${appHome()}/mods/inapse-spaces/mod.json`);
          if (raw != null && !this._hasInapseSpaces) {
            this._hasInapseSpaces = true;
            cx2.notify();
          }
        } catch {}
      });
    }
    this.picker = null;
    this.handoff = null;
    this.transcript = false;
    this.flashText = null;
    this.ops = [];
    this.logLines = [];
    this.loadingOlder = false;
    this.autoOlderPaused = false;
    this.editorAcked = null;
    this.hover = null; // the message under the pointer (its action row shows)
    this.copiedAt = new Map(); // copy button id → when (✓ for 1.5 s)
    this._copiedVer = 0;
    this.sessionIdxGen = 0;
    this._sessionIndexWanted = false;
    this._retainedSessCache = null;
    this._barSwitchLayout = null;
    this._lastBarSwitch = null;
    this._syncItemCache = new WeakMap();
    this.groups = new Map(); // work group id → open (the person's choice)
    /** @type {Find | null} find in the chat, while its bar is open */
    this.find = null;
    this.groupAnims = new Map(); // work group id → {target, step, h} while it slides
    this.groupH = new Map(); // work group id → its cards' natural height
    // Finished blocks' retained views, made only in the chat's own call (retained.js says why).
    this.code = new RetainedViews((props, cx) => cx.new(CodeView, props), (key) => {
      this.codeSel.delete(key);
      if (this.codeSelection?.key === key) {
        this.codeSelection = null;
        this.codeSelectionTop = null;
      }
    });
    this.code.batchLimit = 24;
    this.code.prioritize = (key) => this.isKeyNearViewport(key);
    this.codeViews = this.code.views;
    this.codeHop = null; // the timer that makes the views asked for (makeCodeSoon)
    this.codeSel = new Map(); // code block key → its CodeView (codeview.js registers itself): the E2E's chat.codesel // "<item>:<block>" → {entity, props}: finished code blocks (codeview.js)
    this.uid = `v${++VIEWS}`;
    owners.set(this.uid, this);
    this.svgSizes = new Map(); // image path → {w, h} | null (loading)
    this.lazyGen = 0;
    this.lazyResolved = new Map(); // lazy-img:// ref → { path, thumbPath, size, bytes }
    this.lazyState = new Map(); // lazy-img:// ref → "wanted" | "loading" | "ready" | "retry" | "failed"
    this.lazyWanted = new Set();
    this.lazyRetries = new Map(); // lazy-img:// ref → retry count on transient errors
    this.lazyLoading = false;
    this.mirrorInFlight = new Map(); // rel → Promise<"here" | "too_large" | "failed">
    this.thumbsSeen = null; // debug only: image path → [[ms, w, h]…], the boxes its thumbnail was drawn at
    this.width = 0;
    this.height = 0;
    this.homeDir = home();
    this.prefs = loadPrefs();
    this.replyStyleFile = DEFAULT_REPLY_STYLE;
    this.replyStyleOverride = null; // null follows the live default
    this.recapRepliesFile = DEFAULT_RECAP_REPLIES;
    this.recapFooterFile = DEFAULT_RECAP_FOOTER;
    this.galleryModeFile = DEFAULT_IMAGE_GALLERY;
    this.galleryModeOverride = null; // null: follow global setting; "auto" | "manual" | "off"
    this.galleryState = createGalleryState();
    this.rightDockTab = "gallery";
    this.galleryResize = null;
    this.galleryResizeHover = false;
    this._galleryResizeTapAt = 0;
    this.jumpHighlightId = null;
    this.jumpHighlightRowId = null;
    this.jumpSeq = 0;
    this.lastGalleryJumpAt = 0;
    this.lastGalleryToggleAt = 0;
    this._galleryPaneId = null;
    this._galleryPubSig = null;
    this.attachmentsPolicyFile = DEFAULT_ATTACHMENTS_POLICY;
    this._timelineRowsCache = null;
    this.seenReplyStyle = this.replyStyle();
    if (shared(REPLY_STYLE_SHARED) === undefined || shared(RECAP_REPLIES_SHARED) === undefined || shared(RECAP_FOOTER_SHARED) === undefined || shared(IMAGE_GALLERY_SHARED) === undefined || shared(ATTACHMENTS_POLICY_SHARED) === undefined) {
      cx.spawn(async (cx) => {
        try {
          const text = await fs.readFile(`${appHome()}/data/herdr-chat/settings.json`, "utf8");
          const parsed = JSON.parse(text);
          let dirty = false;
          const style = normalizeReplyStyle(parsed?.display?.replyStyle);
          if (style !== this.replyStyleFile) {
            this.replyStyleFile = style;
            this.seenReplyStyle = this.replyStyle();
            dirty = true;
          }
          const recapOn = typeof parsed?.display?.recapReplies === "boolean" ? parsed.display.recapReplies : DEFAULT_RECAP_REPLIES;
          if (recapOn !== this.recapRepliesFile) {
            this.recapRepliesFile = recapOn;
            dirty = true;
          }
          const footerMode = normalizeRecapFooterMode(parsed?.display?.recapFooter);
          if (footerMode !== this.recapFooterFile) {
            this.recapFooterFile = footerMode;
            dirty = true;
          }
          const galleryMode = normalizeImageGalleryMode(parsed?.display?.imageGallery);
          if (galleryMode !== this.galleryModeFile) {
            this.galleryModeFile = galleryMode;
            dirty = true;
          }
          const attPol = normalizeAttachmentsPolicy(parsed?.attachments);
          this.attachmentsPolicyFile = attPol;
          if (dirty) cx.notify();
        } catch {}
      });
    }
    this.glassFile = null;
    this.chatPet = new ChatPet();
    this.petView = typeof cx?.new === "function" ? cx.new(ChatPetView, { ownerId: this.uid, rev: 0 }) : null;
    this.petRev = 0;
    this.lastPetSig = "";
    this.lastPetInput = null;
    this.bgTickSkip = null;
    if (shared(GLASS_SHARED) === undefined) {
      cx.spawn(async (cx) => {
        try {
          const text = await fs.readFile(`${appHome()}/glass.json`, "utf8");
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === "object") { this.glassFile = parsed; cx.notify(); }
        } catch {}
      });
    }
    this.place = null; // {pane, tab, space}: this chat's own pane, from the layout document (place.js)
    this.placeFrom = null; // "doc" | "guess" (no document to read)
    this.hide = null; // the host's pane in the layout document: {terminal, pane, hidden, …} (keepHostHidden)
    this.fallback = null; // {terminal, reason, at}: the hidden flag can't be written, the pane is 0 px instead
    this.debug = new Debug(cx, this.peekMode ? `${this.chat}.peek` : this.chat, () => this.dump(), () => {
      this.timeline.trace(this.debug);
      this.thumbsSeen = this.debug.trace();
    });
    if (!this.peekMode) this.lookupPlace(cx);
    // Chat-scoped shortcuts (shortcuts.js): defaults, then the person's keys.json; then the
    // chat's bindings in the app's keymap, kept there when Herdr rebuilds it (keymap.js).
    cx.spawn(async (cx) => {
      await loadShortcuts();
      keepKeys(cx);
      this.keysReady = true;
      this.debug.mark();
      cx.notify();
    });
    // The composer's mic (chrome.js micButton): the desktop's dictation toggle, where there is one.
    this.dictation = null;
    cx.spawn(async (cx) => {
      await cx.sleep(0);
      try {
        const r = await exec("/bin/sh", ["-c", "command -v omarchy-dictation"]);
        if (r.code === 0 && r.stdout.trim()) { this.dictation = r.stdout.trim(); this.debug.mark(); cx.notify(); }
      } catch {}
    });
    this.pasteSeq = 0;
    this.pastePreviewId = null;
    this.pastePreviewFocus = cx.focus_handle();
    this.docSeq = 0;
    this.docPreviewId = null;
    this.docPreviewFocus = cx.focus_handle();
    this.docPreviewBody = null;
    this.docPreviewLoading = false;
    this.sendSeq = 0;
    this.sendOrigin = Math.random().toString(36).slice(2);
    this.failedSends = [];
    this.inflightSends = new Map();
    this.memory = new ConversationMemory(this, herdr);
    this.retryingSendId = null;
    this.queueForkingId = null;
    const initPrompt = p.initialPrompt;
    this.pendingInitialPrompt =
      initPrompt &&
      typeof initPrompt.nonce === "string" &&
      !CONSUMED_INITIAL_PROMPTS.has(initPrompt.nonce) &&
      Date.now() - Number(initPrompt.at ?? 0) < INITIAL_PROMPT_MAX_AGE_MS
        ? { nonce: initPrompt.nonce, text: String(initPrompt.text ?? ""), images: Array.isArray(initPrompt.images) ? initPrompt.images : [] }
        : null;
    this.ranTabIds = new Set();
    /** In-memory executed/queued `!` command state for this chat (hashes only). @type {Map<string, { where: "agent" | "tab", queued: boolean }>} */
    this.ranBangs = new Map();
    this.ranBangsLoadedKey = null;
    this.persistedRanBangs = {};
    this._lastComposerRenderSig = null;
    this._tickSnap = null;
    this.filesDebounceTimer = null;
    this.composer = new Composer(cx, {
      placeholder: `Message ${PROVIDER_NAMES[this.provider ?? DEFAULT_PROVIDER] ?? "the agent"}…`,
      onChange: (cx, meta = {}) => {
        const prevSig = this._lastComposerRenderSig;
        let startupCancelled = false;
        if (this.launch?.queued) {
          this.cancelStartupSend(cx);
          startupCancelled = true;
        }
        this.updateMenu(cx);
        this.rebalancePastes(cx);
        this.debug.mark();
        const nextSig = this.composerRenderSig();
        this._lastComposerRenderSig = nextSig;
        if (shouldNotifyOnComposerChange(prevSig, nextSig, { ...meta, startupCancelled })) {
          cx.notify();
        }
      },
      onPasteOther: (cx) => this.pasteImage(cx, { silentIfEmpty: true }),
      onPasteCollapse: (text, cx) => this.collapsePaste(text, cx),
      onPasteDebug: (info) => { this.lastPaste = info; this.debug.mark(); },
      // req logs a failure. An older host has no detach_image / detach_file: its chips aren't the chat's copies.
      onRemoveChip: (ch, cx) => this.handleRemoveChip(ch, cx),
      skills: () => this.commandList().filter((c) => c.source === "skill").map((c) => ({ command: c.name, name: c.name.replace(/^skill:/, "") })),
    });
    // Live TextView & CodeView selections (Herdr 0.1.18+): drives Copy, right-click menus, and Ctrl+L quote-to-chat.
    this.textSelection = null;
    this.textSelectionTop = null;
    this.codeSelection = null;
    this.codeSelectionTop = null;
    this.timelineBounds = null;
    this.closed = false;
    this.wakeRender = null;
    // Nested retained CodeView entities receive their own Context in callbacks; waking this owner-scoped
    // task lets their selection changes and flashes re-render HerdrChat on the very next frame.
    cx.spawn(async (cx) => {
      while (!this.closed) {
        await new Promise((r) => { this.wakeRender = r; });
        this.wakeRender = null;
        if (this.closed) break;
        cx.notify();
      }
    });
    // A copy key in the composer with no text of its own selected: copy the active chat selection.
    this.composer.copyMiss = (cx) => this.copySelectedText(cx);
    // The chat's own hold on the keyboard: a click on the conversation keeps the keys here, for typeAnywhere.
    this.rootFocus = cx.focus_handle();

    this.conn = new Connection({
      chat: this.chat,
      cwd: this.cwd ?? home(),
      session: p.session ?? null,
      forkFrom: p.forkFrom ?? null,
      provider: this.provider,
      hostEnv: p.hostEnv ?? null,
      // Continue as chat on a top-level Pi TUI (new-chat's continueInPlace): its pid, model and thinking.
      handOver: p.afterPid ? { pid: p.afterPid, model: p.model ?? null, thinking: p.thinking ?? null } : null,
      attachOnly: Boolean(this.sub || this.sharedChat),
      shared: Boolean(this.sharedChat),
      sharedExpiresAt: () => this.sharedMeta()?.expiresAt ?? null,
      onSharedDiag: (res, st) => {
        this.sharedStatusDiag = st ?? null;
        if (res?.status === "stopped" && res.reason && !this.sharedEndedReason) {
          this.sharedEndedReason = res.reason;
          this.sharedEndedMessage = res.error ?? null;
        }
      },
      attach: this.viewAttach, // the host runs on the terminal's machine: its own name for it
      place: () => this.findPlace(),
      // A chat in another machine's space: its host runs there (machines.js). Shared guest chats always connect locally to ViewerShareBridge.
      machine: () => (this.sharedChat ? null : this.place ? machineOf(this.place.pane) : null),
      onRecord: (rec, cx) => this.onRecord(rec, cx),
      onFlush: (cx) => { this.debug.mark(); cx.notify(); },
      onChange: (cx) => { if (this.sharedChat) this.publishShared(); this.checkStartup(cx); this.debug.mark(); cx.notify(); },
      log: (m) => this.log(m),
    });
    if (!this.cwd) this.cwd = p.cwd ?? null;
    this.updater = new Updater({ sub: Boolean(this.sub || this.sharedChat), log: (m) => this.log(m) }); // a host older than the install (update.js)
    cx.spawn(async (cx) => { await this.updater.load(); this.debug.mark(); cx.notify(); });
    this.openedAt = Date.now();
    this.preparingBarMax = 0;
    if (this.viewAttach && !this.sub) this.refreshBarSwitch(true);
    this.conn.start(cx);
    this.commands(cx);
    // Data, not animation: where the host pane is, a TUI that finished, a
    // dialog's countdown. Cheap when nothing changed (no notify).
    cx.timer.every(400, (cx) => this.tick(cx));
    // Smooth monotonic progress updates only during initial load; exits the instant the first snapshot lands.
    if (!(typeof herdr.checking === "function" && herdr.checking())) {
      cx.spawn(async (cx) => {
        while (!this.closed && !this.store.loaded) {
          await cx.sleep(120);
          if (this.closed || this.store.loaded) break;
          if (!this.isPreparing() || this.isCoveredByLauncher()) continue;
          if (appWindow()?.visible === false) continue;
          const curTab = focused()?.tab ?? null;
          if (this.place?.tab && curTab && curTab !== this.place.tab) continue;
          cx.notify();
        }
      });
    }
    if (!this.isSharedReadOnly()) {
      this.focusInput();
      if (this.launch) {
        // The native textarea takes focus once mounted. Don't wait for the
        // first host snapshot, or reclaim focus after the user switches tabs.
        for (const delay of [0, 35, 90]) cx.timer.after(delay, () => {
          if (this.launch && focused()?.tab === this.launch.tab && !this.composer.focused) this.focusInput();
        });
      }
      cx.timer.after(400, () => this.focusInput());
    }
    // The right-click menu's Open as a chat tab (chat-menu): straight on to the tab.
    if (this.peekMode && p.then === "tab") this.openAsTab(cx);
  }

  log(m) {
    this.logLines.push(`${new Date().toISOString().slice(11, 23)} ${m}`);
    if (this.logLines.length > 60) this.logLines.shift();
    this.debug?.mark();
  }

  /** Requests a re-render of HerdrChat even when called from a nested retained CodeView callback. */
  notifyChat(cx, nested = false) {
    cx?.notify?.();
    if (nested || !cx?.notify) this.wakeRender?.();
  }

  flash(text, cx, nested = false) {
    this.flashText = text ? { text, at: Date.now() } : null;
    this.debug.mark();
    this.notifyChat(cx, nested);
  }

  composerRenderSig() {
    const working = Boolean(this.store?.working?.());
    return composerRenderSnapshot(this.composer, {
      picker: this.picker,
      launchQueued: Boolean(this.launch?.queued),
      hasDialog: Boolean(this.store?.state?.dialog),
      hasRunAsk: Boolean(this.runAsk),
      editingQueued: Boolean(this.editingQueued),
      peekMode: Boolean(this.peekMode),
      hasFlash: Boolean(this.flashText),
      working,
      stoppable: working || Boolean(this.hasRunningBang?.()),
    });
  }

  _snapPanes() {
    if (!this._tickSnap) return panes();
    return (this._tickSnap.panes ??= panes());
  }

  _snapSpaces() {
    if (!this._tickSnap) return spaces();
    return (this._tickSnap.spaces ??= spaces());
  }

  _snapFocused() {
    if (!this._tickSnap) return focused();
    if (this._tickSnap.focused === undefined) this._tickSnap.focused = focused();
    return this._tickSnap.focused;
  }

  _snapTerminals() {
    if (!this._tickSnap) return terminals();
    return (this._tickSnap.terminals ??= terminals());
  }

  _snapAgents() {
    if (!this._tickSnap) return agents();
    return (this._tickSnap.agents ??= agents());
  }

  _snapHost() {
    if (!this._tickSnap) return hostTerminal(this.chat);
    if (this._tickSnap.host === undefined) this._tickSnap.host = hostTerminal(this.chat, this._snapTerminals());
    return this._tickSnap.host;
  }

  _snapWindow() {
    if (!this._tickSnap) return appWindow();
    if (this._tickSnap.win === undefined) this._tickSnap.win = appWindow();
    return this._tickSnap.win;
  }

  // ---- where this chat lives ---------------------------------------------------

  // This chat's pane, tab and space, or null until known. Never guessed from
  // focus (feedback row 12): lookupPlace() reads it from the layout document.
  findPlace() {
    if (!this.place) return null;
    const p = this._snapPanes().find((x) => x.pane === this.place.pane);
    if (!p) {
      this.log(`place lost: pane ${this.place.pane} is gone`);
      this.place = null;
      this.placeFrom = null;
      return null;
    }
    // A whole tab can move between spaces without changing its id. Never
    // reuse the last space when the new layout has not arrived yet.
    const liveSpace = this._snapSpaces().find((sp) => sp.tabs.some((x) => x.id === p.tab))?.id;
    if (!liveSpace) {
      this.place = null;
      this.placeFrom = null;
      return null;
    }
    this.place.tab = p.tab;
    this.place.space = liveSpace;
    return this.place;
  }

  // Ask the core's layout document which pane has this chat's props. The
  // document may lag a new tab by a moment: tick() asks again until it knows.
  lookupPlace(cx) {
    if (this.placeLooking || Date.now() - (this.placeTried ?? 0) < 600) return;
    if (this.place && this.findPlace()) return;
    this.placeLooking = true;
    this.placeTried = Date.now();
    cx.spawn(async (cx) => {
      try {
        // This computer's document, and those of the machines whose spaces the app shows: a chat
        // in another machine's space is in that machine's (its host then runs there).
        this.docPanes = await allModPanes(MOD);
        this.docAt = Date.now();
        const live = this.docPanes.filter((x) => x.props?.chat === this.chat).find((x) => panes().some((p) => p.pane === x.pane));
        if (live) {
          this.place = { pane: live.pane, tab: live.tab, space: live.space };
          this.placeFrom = "doc";
          this.log(`place: pane ${live.pane} in tab ${live.tab} (layout document${live.machine ? ` of ${live.machine}` : ""})`);
          if (this.store.loaded) this.publishReady();
          if (this.sharedChat) this.publishShared();
          // Its host's install is that machine's: the update check compares with it, and its files
          // (images, diagrams) are under that machine's app home (imageRel).
          if (live.machine) cx.spawn(async (cx) => {
            this.remoteHome = (await hostSide(live.machine).catch(() => null))?.home ?? null;
            await this.updater.load(live.machine);
            this.debug.mark();
            cx.notify();
          });
        } else this.placeMisses = (this.placeMisses ?? 0) + 1;
      } catch (e) {
        this.placeError = message(e);
        this.placeErrors = (this.placeErrors ?? 0) + 1;
        if (this.placeErrors === 1) this.log(`layout document: ${this.placeError}`);
        if (this.placeErrors >= 3 && !this.place) this.guessPlace();
      } finally {
        this.placeLooking = false;
      }
      this.debug.mark();
      cx.notify();
    });
  }

  // No layout document (no hc on PATH?): the host's tab label, else the only chat pane.
  guessPlace() {
    const mine = panes().filter((p) => p.mod === MOD);
    const host = hostTerminal(this.chat);
    const hostTab = qualify(machineOf(host?.address), host?.labels?.["herdr.tab"]);
    const pane = (hostTab && mine.find((p) => p.tab === hostTab)) || (mine.length === 1 ? mine[0] : null);
    if (!pane || String(pane.tab).includes("/")) return;
    const space = spaces().find((sp) => sp.tabs.some((x) => x.id === pane.tab))?.id;
    if (!space) return;
    this.place = { pane: pane.pane, tab: pane.tab, space };
    this.placeFrom = "guess";
    this.log(`place guessed: pane ${pane.pane} (${this.placeError})`);
  }

  // What the chat is called: the session's name, an extension's title, else
  // the first thing the person asked (trimmed), else "New chat".
  displayName() {
    const s = this.store.state;
    if (s.sessionName) return s.sessionName;
    if (s.title) return s.title;
    const first = this.store.items.find((it) => it.kind === "user" && !isSystemItem(it) && (it.text?.trim() || it.skill));
    if (first) {
      const line = (first.text.trim() ? first.text : typedText(first)).replace(/<hc [^>]*>|<\/hc>/g, "").trim().split("\n")[0].replace(/\s+/g, " ");
      return line.length > 48 ? line.slice(0, 47).trimEnd() + "…" : line;
    }
    return "New chat";
  }

  // The Herdr tab follows the chat's name while nobody renamed it: only when
  // it's unnamed, still the launcher's initial agent id, or the name we gave it last.
  renameTab() {
    const me = this.myPane();
    const name = this.displayName();
    if (!me || name === "New chat") return;
    const tab = this._snapSpaces().flatMap((sp) => sp.tabs).find((t) => t.id === me.tab);
    if (!tab) return;
    const locked = shared("inapse-spaces.names")?.tabs?.[me.tab]?.u === 1;
    if (locked && tab.named) { this.tabName = null; this.tabAutoNamed = true; return; }
    if (!tab.named) { this.tabName = null; this.tabAutoNamed = false; }
    const initial = !this.tabAutoNamed && PROVIDERS.includes(tab.name);
    const ours = !tab.named || tab.name === this.tabName || initial; // the launcher names it after the agent
    if (!ours) { this.tabName = null; this.tabAutoNamed = true; return; }
    const short = name.length > 32 ? name.slice(0, 31).trimEnd() + "…" : name;
    if (tab.name === short) return;
    this.tabName = short;
    this.tabAutoNamed = true;
    run("tab.rename", { id: me.tab, name: short });
  }

  myPane() {
    return this.place ? this._snapPanes().find((p) => p.pane === this.place.pane) ?? null : null;
  }

  // The terminal view's terminal as this app names it: "t5", or "cypherpunk/t5" in that machine's
  // space (faces.js). Its machine is the pane's, known once the place is.
  get view() {
    return this.viewAttach ? qualify(this.place ? machineOf(this.place.pane) : null, this.viewAttach) : null;
  }

  hostPane() {
    const term = this._snapHost();
    return term ? this._snapPanes().find((p) => p.terminal === term.address) ?? null : null;
  }

  // Zoom another pane of this tab over the rest (a hand-off's terminal, the
  // editor): one pane fills the tab. The app may not take it while focus is
  // moving, so tick() retries for a few seconds. (pane null: the chat's own.)
  zoomPane(pane, on = true) {
    this.zoomWant = { pane, on, until: Date.now() + 3000, last: 0 };
    this.applyZoom();
  }

  applyZoom() {
    const w = this.zoomWant;
    const me = this.myPane();
    if (!w || !me) return;
    if (this._snapFocused()?.tab !== me.tab) return; // not while another tab shows
    const target = w.pane ? this._snapPanes().find((p) => p.pane === w.pane) : me;
    if (!target || Boolean(target.zoomed) === w.on || Date.now() > w.until) {
      this.zoomWant = null;
      return;
    }
    if (Date.now() - w.last < 700) return;
    w.last = Date.now();
    run("pane.zoom", { pane: target.pane });
  }

  // The app hands the keyboard to the pane a moment after pane.focus: take
  // it into the composer (or the open picker / dialog field) then.
  refocus(cx) {
    cx.timer.after(150, () => this.focusInput());
    cx.timer.after(500, () => this.focusInput());
  }

  focusInput() {
    if (this.launch && focused()?.tab !== this.launch.tab) return;
    const me = this.myPane();
    if (me && focused()?.tab !== me.tab) return; // never take the keyboard from another tab
    if (this.isPreparing()) { this.rootFocus?.focus?.(); return; }
    if (this.picker) this.picker.focus();
    else if (this.pastePreviewId) this.pastePreviewFocus?.focus();
    else if (this.artifacts?.modalOpen) this.artifacts.activeInput()?.focus();
    else if (this.swarm?.activeInput?.()) this.swarm.activeInput().focus();
    else if (this.find) this.find.focus();
    else if (this.store.state.dialog && this.dialog.field && ["input", "editor"].includes(this.store.state.dialog.method)) this.dialog.field.focus();
    else if (this.modUi?.activeInput?.()) this.modUi.activeInput().focus();
    else this.composer.focus();
  }

  tick(cx) {
    this._tickSnap = {};
    try {
      this._tickBody(cx);
    } finally {
      this._tickSnap = null;
    }
  }

  // A pane can move to a split in the current tab between layout reads. Check
  // that once for nearby background timers, bypassing the hint on direct focus.
  _outsideTab(focus) {
    if (!this.place || this.place.pane === focus?.pane) return false;
    if (!focus?.tab) return true;
    if (this.place.tab === focus.tab) return false;
    const now = Date.now();
    if (!visiblePanes || visiblePanes.tab !== focus.tab || now < visiblePanes.at || now - visiblePanes.at >= POLL_GROUP_MS) {
      const ids = new Set();
      for (const p of this._snapPanes()) if (p.tab === focus.tab) ids.add(p.pane);
      visiblePanes = { tab: focus.tab, ids, at: now };
    }
    return !visiblePanes.ids.has(this.place.pane);
  }

  // A hidden working chat still checks its terminal every 400 ms. A changed
  // status wakes the full poll. Never use this hint to focus or manage a host.
  _sameBackgroundStatus() {
    if (!this.view || (this.viewStatus !== "working" && this.viewStatus !== "idle")) return false;
    const at = Date.now();
    if (!backgroundStatuses || at < backgroundStatuses.at || at - backgroundStatuses.at >= POLL_GROUP_MS) {
      const byAddress = new Map();
      for (const t of this._snapTerminals()) if (t.state === "live") byAddress.set(t.address, t.status);
      backgroundStatuses = { at, byAddress };
    }
    return backgroundStatuses.byAddress.get(this.view) === this.viewStatus;
  }

  _tickBody(cx) {
    this.checkStartup(cx);
    this.publishUnsent();
    const curFocus = this._snapFocused();
    const working = this.store.working();
    const workChanged = working !== (this.wasWorkingOnTick ?? false);
    this.wasWorkingOnTick = working;
    const canDefer = this.place && !this.launch
      && !workChanged
      && (!working || (this.viewAttach && this.store.loaded && this.conn.status === "connected" && !this.replacing()))
      && !this.faceAgain && this.faceReadAt !== 0
      && !this.handoff
      && !this.editorTerm
      && !this.olderWanted
      && !this.svgWanted?.size
      && !this.mirrorWanted?.size
      && !this.lazyWanted?.size
      && !this.copiedAt.size
      && !this.flashText
      && !this.confirmClose
      && !this.store.state.dialog && !this.store.state.dialogsPending;
    if (canDefer && this._outsideTab(curFocus)) {
      // Spread the two-second checks of chats restored together across five polls.
      this.bgTickSkip ??= nextMaintenancePhase++ % MAINTENANCE_TICKS;
      if (++this.bgTickSkip % MAINTENANCE_TICKS !== 0 && (!working || this._sameBackgroundStatus())) {
        // Keep draft persistence, delivery timeouts and away tracking at 400 ms.
        this.memory.observe(cx, false);
        return;
      }
    }
    const me = this.myPane();
    const win = this._snapWindow();
    const visible = win?.visible !== false;
    // Layout moves only while this tab is the shown one: a chat in a
    // background tab must never pull the person over to it.
    const shown = Boolean(me) && curFocus?.tab === me.tab;
    this.memory.observe(cx, shown && win?.active !== false && visible &&
      (!this.view || this.face === "chat") && (curFocus?.pane === me.pane || !this._snapPanes().some(p => p.tab === me.tab && p.zoomed && p.pane !== me.pane)));
    if (!this.peekMode && !this.findPlace()) this.lookupPlace(cx);
    this.applyZoom();
    if (this.store.loaded && !this.sub && !this.view && !this.sharedChat) this.renameTab();
    let changed = false;
    const zk = `${Boolean(me?.zoomed)}:${this._snapPanes().find((p) => p.tab === me?.tab && p.zoomed)?.pane ?? ""}`;
    if (zk !== this.lastZoomed) { this.lastZoomed = zk; this.debug.mark(); } // the dump shows it
    if (!this.sub && !this.sharedChat) {
      if (this.healHost(cx)) changed = true;
      if (this.updateTick(cx)) changed = true;
      if (!this.view) this.keepHostHidden(me, cx);
      if (this.redirectFocus(cx)) changed = true;
    }
    if (this.view && this.viewTick(me, cx)) changed = true;
    if (this.view && !this.sub && (shown || !this._barSwitchLayout)) {
      this.refreshBarSwitch();
      const bs = this.barSwitch();
      if (this._lastBarSwitch !== null && bs !== this._lastBarSwitch) changed = true;
      this._lastBarSwitch = bs;
    }
    if (this.swarm?.tick(cx)) changed = true;
    if (this.consumeBtwQuote(cx)) changed = true;
    if (this.consumeGalleryJump(cx)) changed = true;
    if (this.consumeGalleryQuote(cx)) changed = true;
    if (this.consumeGalleryToggle(cx)) changed = true;
    if (this.checkBtwPaneClosed(cx)) changed = true;
    // The background strip's times move on once a second while open and visible; an opened row reads its detail again.
    const bgTasks = this.store.state.background?.tasks ?? [];
    if (this.bgOpenId && !bgTasks.some((x) => x.id === this.bgOpenId)) {
      this.bgOpenGen = (this.bgOpenGen ?? 0) + 1;
      this.bgOpenId = null; // it left the strip
      this.bgDetail = null;
      this.bgFetchQueued = false;
      changed = true;
    }
    const bgVisible = this.bgIsVisible(me, win, curFocus);
    const bgPollDetail = bgVisible && Boolean(this.bgOpenId) && !this.bgDetailUnsupportedForConn();
    if (bgVisible && (bgTicking(this.store.state.background) || bgPollDetail)) {
      const sec = Math.floor(Date.now() / 1000);
      if (sec !== this.bgSecond) {
        this.bgSecond = sec;
        changed = true;
        if (bgPollDetail) this.bgFetch(cx);
      }
    }
    if (me && !this.sub && !this.sharedChat) this.publishShows(me);
    if (me && this.sharedChat) this.publishShared(me);
    if (me && this.view) this.publishView(me);
    if (me && this.store.loaded) this.publishReady(me);
    if (shown && !this.sharedChat) this.markSeen(me, cx);
    if (this.sub && this.subKey() !== this.lastSubKey) { this.lastSubKey = this.subKey(); changed = true; } // the header bar
    // The hand-off's terminal (in its dialog): finished, back to the chat (the
    // host resumes the agent by itself).
    if (this.handoff?.terminal) {
      const t = this._snapTerminals().find((x) => x.address === this.handoff.terminal);
      // terminals() learns of a new terminal a moment after hc run returns.
      if (t?.state === "live") this.handoff.seen = true;
      const gone = this.handoff.seen ? t?.state !== "live" : Date.now() - this.handoff.at > 15000;
      if (gone) this.finishHandoff(cx);
    }
    // A reopened chat in a hand-off: its TUI gone (closed while the mod was away), resume;
    // still running but never reported (the mod reloaded before it could), report it.
    if (this.store.loaded && !this.handoffChecked && Date.now() - (this.loadedAt ?? 0) > 1500) {
      this.handoffChecked = true;
      const h = this.store.state.handoff;
      const liveTerms = this._snapTerminals();
      const live = (a) => liveTerms.some((x) => x.address === a && x.state === "live");
      if (this.store.state.phase === "handoff" && h && !this.handoff) {
        const tui = h.terminal ?? liveTerms.find((x) => x.state === "live" && x.labels?.["herdr-chat.tui"] === this.chat)?.address ?? null;
        if (h.terminal && !live(h.terminal)) {
          this.log(`the hand-off's terminal ${h.terminal} is gone: resume`);
          this.fire("resume", {}, cx);
        } else if (tui) {
          this.log(`hand-off in ${tui}: reported again`);
          this.req("handoff_started", { terminal: tui }, cx).catch(() => {});
        }
      }
    }
    if (this.olderWanted && !this.loadingOlder && this.conn.status === "connected") this.fetchOlder(cx);
    // The editor, zoomed over the tab; closed, its pane goes (and the zoom with it): back to the chat.
    if (this.editorTerm) {
      const t = this._snapTerminals().find((x) => x.address === this.editorTerm.address);
      if (t?.state === "live") this.editorTerm.seen = true;
      const tp = !this.editorTerm.focused && this._snapPanes().find((p) => p.terminal === this.editorTerm.address);
      if (tp && shown) { run("pane.focus", { pane: tp.pane }); this.zoomPane(tp.pane, true); this.editorTerm.focused = true; }
      if (this.editorTerm.seen ? t?.state !== "live" : Date.now() - this.editorTerm.at > 15000) {
        this.editorTerm = null;
        changed = true;
        if (shown) {
          if (me) run("pane.focus", { pane: me.pane });
          this.refocus(cx);
        }
      }
    }
    if (this.conn.status === "connected" && this.store.loaded) this.syncTheme(cx);
    if (!this.sharedChat && this.store.loaded && (this._sessionIndexWanted || !this.sessionIdx || this.hasRetainedSessionCandidates())) {
      const wanted = this._sessionIndexWanted;
      this._sessionIndexWanted = false;
      const hadIdx = Boolean(this.sessionIdx);
      const prevGen = this.sessionIdxGen;
      this.sessionIndex();
      const sessionSig = this.retainedSessionSig();
      if (sessionSig !== (this.seenSessionSig ?? "")) {
        this.seenSessionSig = sessionSig;
        const verBefore = this.code.version;
        const wantedBefore = this.code.wanted.size;
        this.syncCode(cx);
        if (this.code.version !== verBefore || this.code.wanted.size !== wantedBefore) changed = true;
      } else if (wanted && (!hadIdx || (this.sessionIdxGen !== prevGen && this.store.working()))) {
        changed = true;
      }
    }
    if (this.svgWanted?.size) this.loadSizes(cx);
    if (this.mirrorWanted?.size) this.loadMirrors(cx);
    if (this.lazyWanted?.size && !this.lazyLoading && this.conn.status === "connected") this.loadLazyImages(cx);
    if (!this.sharedChat && Date.now() - (this.sweptAt ?? 0) > 30000) this.sweepOrphans(cx);
    // Elapsed seconds (thinking, the activity line) while working: once a second only when this tab is shown.
    const sec = Math.floor(Date.now() / 1000);
    if (visible && shown && (this.store.working() || this.store.state.dialog) && sec !== this.lastSec) { this.lastSec = sec; changed = true; }
    if (this.copiedAt.size) for (const [k, at] of this.copiedAt) if (Date.now() - at > 1500) {
      this.copiedAt.delete(k);
      this._copiedVer++;
      changed = true;
      if (k.startsWith("code:")) this.setCodeProps(k.slice(5), null, cx);
    }
    if (this.flashText && Date.now() - this.flashText.at > 6000) { this.flashText = null; changed = true; }
    if (this.confirmClose && Date.now() - this.confirmClose > 10000) { this.confirmClose = null; changed = true; }
    if (visible && shown && this.store.state.dialog?.timeoutAt) changed = true;
    if (changed) { this.debug.mark(); cx.notify(); }
  }

  // ---- the host's pane ------------------------------------------------------------

  // Feedback row 12: a host that sits in another tab (labeled for it, or its
  // pane there in the layout document) is restarted in this chat's own tab,
  // on the same session (the registry keeps it). Only once the place is
  // certain (the layout document). The new host gets a new hidden pane.
  healHost(cx) {
    // The old host, shutting down, can still take a reconnect (its welcome clears
    // autoStart): once its terminal has ended, start the new one for certain.
    const hl = this.healing;
    // An old host that said bye but hangs on its way out (hosts before 0.3 waited on their clients): ended for it.
    if (hl && !hl.restarted && !hl.killed && Date.now() - hl.at > 5000 && this.conn.status !== "connected" && this._snapTerminals().some((t) => t.address === hl.terminal && t.state === "live")) {
      hl.killed = true;
      this.log(`the old host ${hl.terminal} didn't end after its shutdown: killing it`);
      run("terminal.kill", { terminal: hl.terminal });
    }
    if (hl && !hl.restarted && !this._snapTerminals().some((t) => t.address === hl.terminal && t.state === "live") && this.conn.status !== "connected") {
      hl.restarted = true;
      this.byeAt = null; // (its bye was ours, not another chat's)
      this.conn.restart();
      this.log(`the old host ${hl.terminal} ended: starting its replacement`);
    }
    const term = this._snapHost();
    if (term?.parent) return false; // a sub-agent is its parent's: never restarted from here
    // Labels name tabs as the terminal's own machine does ("tb1"); the place as the app does ("box/tb1").
    const label = qualify(machineOf(term?.address), term?.labels?.["herdr.tab"]);
    const docTab = this.hide?.terminal === term?.address ? this.hide?.tab : null;
    const tab = label || docTab;
    if (!term || !tab || this.placeFrom !== "doc" || !this.place || tab === this.place.tab) return false;
    if (this.healing && Date.now() - this.healing.at < 15000) return false;
    this.healed = (this.healed ?? 0) + 1;
    this.log(`host ${term.address} sits in tab ${tab}, not this chat's ${this.place.tab}: restarting it here on the same session`);
    this.replaceHost(term, tab, cx);
    return true;
  }

  // A new host on the same session (the registry keeps it): the old one shuts
  // down (killed if it doesn't answer), and healHost starts the new one once
  // the old terminal has ended. `from`: why, for the dump (a tab, "update").
  replaceHost(term, from, cx) {
    this.healing = { at: Date.now(), from, terminal: term.address, oldPid: this.conn.welcome?.host?.pid ?? null };
    this.conn.restart();
    const kill = () => run("terminal.kill", { terminal: term.address });
    if (this.conn.status === "connected") this.req("shutdown", {}, cx, { timeout: 5000 }).catch(kill);
    else kill();
  }

  // A replacement host is on its way (replaceHost): the old one's bye and welcome are ours.
  replacing() {
    return Boolean(this.healing && !this.healing.restarted);
  }

  // A host older than the install (update.js): restart it once the person asked and the chat is quiet.
  updateTick(cx) {
    if (this.conn.status !== "connected" || !this.store.loaded) return false;
    const host = this._snapHost();
    if (!this.updater.due({ welcome: this.conn.welcome, state: this.store.state, host, replacing: this.replacing() })) return false;
    this.replaceHost(host, "update", cx);
    return true;
  }

  // Feedback row 11 (docs/dev/research/split-glitch.md): the host's pane stays in
  // the chat's tab for the chat's whole life, hidden (hostpane.js), so a
  // split is one ordinary reflow and the chat stays in Herdr's agents list.
  // A new host (started without herdr.* labels) gets a hidden node, then its
  // labels; a host that shows (an older chat's, a client that dropped the
  // flag) gets the flag; a parked one (an older chat's) gets a node. The
  // document is checked when the tab's panes change, and every 5 s while
  // the tab shows (30 s when it doesn't), and written only when the tab is quiet. If the flag can't be written or
  // doesn't stick, the pane is resized to 0 px instead (fallbackHide).
  keepHostHidden(me, cx) {
    const term = this._snapHost();
    if (!me || !term || this.placeFrom !== "doc" || !this.place) return;
    let h = this.hide;
    if (h?.terminal !== term.address) {
      h = this.hide = { terminal: term.address, at: Date.now(), pane: null, tab: null, hidden: null, checkedAt: 0, writes: [], errors: 0, stale: true };
      this.debug.mark();
    }
    const allPanes = this._snapPanes();
    const sig = allPanes.filter((p) => p.tab === me.tab).map((p) => p.pane).sort().join(",");
    if (sig !== this.tabSig) { this.tabSig = sig; this.tabSigAt = Date.now(); h.stale = true; }
    // Quiet: no pane or tab moved in the last second, here or in any tab (see beforeAppRead).
    const world = `${this._snapSpaces().flatMap((s) => s.tabs.map((t) => t.id)).join(",")}|${allPanes.map((p) => p.pane).join(",")}`;
    if (world !== this.worldSig) { this.worldSig = world; this.worldSigAt = Date.now(); }
    const quiet = Date.now() - (this.tabSigAt ?? 0) > 400 && Date.now() - (this.worldSigAt ?? 0) > 1000;
    // Another client can drop the flag without moving a pane: checked every 5 s while the tab shows.
    const period = this._snapFocused()?.tab === me.tab ? 5000 : 30000;
    const due = h.stale || h.hidden !== true || Date.now() - h.checkedAt > period;
    if (h.busy || !quiet || !due || Date.now() - h.checkedAt < 900) return;
    h.busy = true;
    h.stale = false;
    cx.spawn(async (cx) => {
      try {
        const machine = machineOf(this.place.tab);
        const { value } = await getDoc(machine);
        const at = locate(value, this.chat, term.address, machine);
        h.checkedAt = Date.now();
        const was = h.hidden;
        h.pane = at.host?.pane ?? null;
        h.tab = at.host?.tab ?? null;
        h.hidden = at.host ? at.host.hidden : null;
        if (was !== h.hidden) this.log(`host ${term.address}: ${at.host ? `pane ${at.host.pane}${at.host.hidden ? ", hidden" : ", shown"}` : "no pane"} in the layout document`);
        // No pane of this chat in the document: closing, or not written yet. Never write then.
        if (!at.chat || at.chat.tab !== this.place.tab) return;
        if (this.fallback?.terminal === term.address) return this.fallbackHide(term, null, cx, at.host?.px);
        if (at.host && at.host.tab !== this.place.tab) return; // another tab's: healHost restarts it here
        if (!h.hidden) {
          const recent = h.writes.filter((t) => Date.now() - t < 20000);
          if (recent.length >= 3) return this.fallbackHide(term, `the hidden flag didn't stick (${recent.length} writes in 20 s)`, cx);
          // The app's own change goes first; after ~20 s of that (a mismatch inStep can't explain), write anyway.
          const r = await hideHost(this.place.tab, term.address, { force: (h.waiting ?? 0) >= 20, beforeWrite: () => this.beforeAppRead(term.address, cx) });
          if (r.did === "waiting") {
            h.waits = (h.waits ?? 0) + 1;
            h.waiting = (h.waiting ?? 0) + 1;
            h.stale = true;
            if (h.waiting === 20) this.log(`host ${term.address}: the layout document still differs from the app's tabs: writing anyway`);
            return;
          }
          h.waiting = 0;
          h.writes.push(Date.now());
          h.stale = true; // read it back
          this.log(`host ${term.address}: ${r.did === "added" ? `hidden pane ${r.pane} added` : r.did === "flagged" ? `pane ${r.pane} hidden` : `pane ${r.pane} already hidden`} (layout document)`);
          return;
        }
        h.errors = 0;
        // In the document, hidden: now its labels, so `hc ls` and every client agree where it is.
        // (A host labeled for another tab is healHost's.)
        if (!term.labels?.["herdr.tab"] && !h.labeling) {
          h.labeling = true;
          const { space, tab } = this.place;
          // As the host's own machine names them (the app's own labels there are bare).
          const r = await hc(["label", term.address, `herdr.space=${bare(space)}`, `herdr.tab=${bare(tab)}`]);
          h.labeling = false;
          if (r.code !== 0) this.log(`hc label ${term.address}: ${(r.stderr || r.stdout).trim()}`);
          else this.log(`host ${term.address}: labeled for tab ${tab}`);
        }
        // An older chat was zoomed over its host: the host hidden now, the zoom has nothing to hide.
        // (Once, while its tab shows: layout moves never happen in a background tab.)
        const mine = this.myPane();
        if (!this.unzoomed && mine && focused()?.tab === mine.tab && !this.handoff && !this.editorTerm && this.store.state.phase !== "handoff") {
          this.unzoomed = true;
          const others = panes().filter((p) => p.tab === mine.tab && p.pane !== mine.pane && p.pane !== h.pane);
          if (mine.zoomed && !others.length) { this.log("the host is hidden: the chat's zoom goes"); this.zoomPane(null, false); }
        }
      } catch (e) {
        h.errors++;
        h.error = message(e);
        this.log(`hiding the host ${term.address}: ${h.error}`);
        if (h.errors >= 3) this.fallbackHide(term, `the layout document can't be written: ${h.error}`, cx);
      } finally {
        h.busy = false;
        this.debug.mark();
        cx.notify();
      }
    });
  }

  // The app reads the layout document once per loop of its own (500 ms
  // apart). A change it makes between a write of ours and that read is lost:
  // its own write then conflicts, and it takes our document instead ("Layout
  // changed elsewhere": a tab just opened with a mod in it is gone). So the
  // write is rare (once per host), waits for a second with no tab or pane
  // moving, and lands just before the app's next read: a label written now
  // shows in terminals() when the app's loop takes it in, and the next loop
  // runs about 500 ms later. The write's process is started ahead and sends
  // at that time (hostpane.js rpc `at`), so its start-up doesn't push it
  // past the read. A host that can't take the label (it just ended) gets no write.
  async beforeAppRead(address, cx) {
    const n = String(Date.now());
    const r = await hc(["label", address, `herdr-chat.sync=${n}`]);
    if (r.code !== 0) return false;
    const until = Date.now() + 1500;
    while (Date.now() < until) {
      if (terminals().find((t) => t.address === address)?.labels?.["herdr-chat.sync"] === n) {
        this.phased = (this.phased ?? 0) + 1;
        return Date.now() + APP_READ_AFTER_ECHO;
      }
      await cx.sleep(10);
    }
    this.unphased = (this.unphased ?? 0) + 1; // no echo: written anyway
    return null;
  }

  // The fallback (split-glitch.md §4-E): the host's pane at 0 px
  // (layout.resize, a documented command), an 8 px seam instead of a hidden
  // pane. Never parked. A host without a pane is labeled for this tab first,
  // so the app adopts it.
  fallbackHide(term, reason, cx, px = null) {
    if (reason && this.fallback?.terminal !== term.address) {
      this.fallback = { terminal: term.address, reason, at: Date.now(), resized: null, resizedAt: 0 };
      this.log(`fallback for the host ${term.address}: ${reason}`);
      this.noticeFallback(reason);
    }
    const f = this.fallback;
    const pane = panes().find((p) => p.terminal === term.address);
    if (!pane) {
      if (term.labels?.["herdr.tab"] || f.labeled) return;
      f.labeled = true;
      const { space, tab } = this.place;
      cx.spawn(async () => { await hc(["label", term.address, `herdr.space=${bare(space)}`, `herdr.tab=${bare(tab)}`]); });
      return;
    }
    if (px === 0 || (f.resized === pane.pane && Date.now() - f.resizedAt < 3000)) return; // (px: what the document says)
    f.resized = pane.pane;
    f.resizedAt = Date.now();
    run("layout.resize", { id: pane.pane, px: 0 });
    this.log(`fallback: the host's pane ${pane.pane} resized to 0 px`);
  }

  // The fallback's notice: once per Herdr version (shared, so not once per
  // chat), naming the likely cause: the hidden flag is a Herdr internal.
  noticeFallback(reason) {
    let version = null;
    try { version = updates()?.app?.version ?? null; } catch {}
    const key = "chat.hiddenPaneFallback";
    if (shared(key) === (version ?? "unknown")) return;
    setShared(key, version ?? "unknown");
    notify({
      title: "Chat",
      body: `Herdr${version ? ` ${version}` : ""} changed how panes hide; the chat uses a fallback: the agent's terminal sits in a thin seam at the tab's edge. (${reason})`,
      level: "warning",
    });
  }

  // Any route to the agent (the agents list, agent.next, a notification)
  // lands on the host's hidden pane: give the chat the focus back at once.
  // From render too (focused() changes re-render), not only the 400 ms tick.
  redirectFocus(cx) {
    const me = this.myPane();
    const host = this.hostPane();
    if (!me || !host || host.tab !== me.tab || focused()?.pane !== host.pane || this.handoff) return false;
    if (Date.now() - (this.redirectAt ?? 0) < 250) return false;
    this.redirectAt = Date.now();
    this.redirects = (this.redirects ?? 0) + 1;
    run("pane.focus", { pane: me.pane });
    this.refocus(cx);
    return true;
  }

  // The agents list marks the agent this chat shows while its pane has the
  // keyboard (mods/chat-agents/chat-focus.js): the host's terminal, or the
  // terminal view's. Stale panes go out with the next change.
  /** @param {any} me */
  publishShows(me) {
    const addr = this.view ?? this._snapHost()?.address ?? null;
    if (!addr) return;
    const map = /** @type {Record<string, string>} */ (shared(SHOWS) ?? {});
    const chats = /** @type {Record<string, string>} */ (shared(CHATS) ?? {});
    if (map[me.pane] === addr && chats[addr] === this.chat) return;
    const live = new Set(this._snapPanes().map((p) => p.pane));
    let nextShows = map;
    if (map[me.pane] !== addr) {
      nextShows = Object.fromEntries(Object.entries(map).filter(([p]) => live.has(p)));
      nextShows[me.pane] = addr;
      setShared(SHOWS, nextShows);
    }
    if (chats[addr] !== this.chat) {
      const liveAddrs = new Set([...Object.entries(nextShows).filter(([p]) => live.has(p)).map(([, a]) => a), addr]);
      const nextChats = Object.fromEntries(Object.entries(chats).filter(([a]) => liveAddrs.has(a)));
      nextChats[addr] = this.chat;
      setShared(CHATS, nextChats);
    }
  }

  // The top bar's switch (mods/chat-switch) shows the face of the agent whose
  // pane has the keyboard: for this pane, the terminal the view shows.
  /** @param {any} me */
  publishView(me) {
    const map = /** @type {Record<string, string>} */ (shared(VIEW_PANES) ?? {});
    if (map[me.pane] === this.view) return;
    const live = new Set(this._snapPanes().map((p) => p.pane));
    const next = Object.fromEntries(Object.entries(map).filter(([p]) => live.has(p)));
    next[me.pane] = /** @type {string} */ (this.view);
    setShared(VIEW_PANES, next);
  }

  // What closing this view would lose: a draft, a message not sent or not confirmed yet, one the host holds until the
  // run ends, an open side question. "All agents to their terminals" (mods/new-chat) hides such a view, never closes it.
  hasUnsent() {
    const c = this.composer, s = this.store.state;
    return Boolean(c?.value?.trim() || c?.chips?.length || this.editingQueued || this.failedSends?.length || this.inflightSends?.size
      || s.queue?.followUp?.length || s.btw?.threads?.length);
  }

  publishUnsent(on = this.hasUnsent()) {
    if (!this.view || this.sub || this.popoutMode || this.peekMode || this.sharedChat) return;
    const map = /** @type {Record<string, true>} */ (shared(UNSENT) ?? {});
    if (Boolean(map[this.chat]) === on) return;
    const { [this.chat]: _was, ...rest } = map;
    setShared(UNSENT, on ? { ...rest, [this.chat]: true } : rest);
  }

  /** Broadcasts that this chat pane has received its initial snapshot so launch overlays can reveal it cleanly. */
  publishReady(me = this.myPane()) {
    if (!this.store.loaded || !me?.pane) return;
    const map = /** @type {Record<string, any>} */ (shared(READY_SHARED) ?? {});
    const cur = map[me.pane];
    const term = this.view ?? this._snapHost()?.address ?? null;
    if (cur && cur.loaded === true && cur.chat === this.chat && cur.terminal === term) return;
    const live = new Set(this._snapPanes().map((p) => p.pane));
    const next = Object.fromEntries(Object.entries(map).filter(([p]) => live.has(p)));
    next[me.pane] = { loaded: true, chat: this.chat, terminal: term, at: Date.now() };
    setShared(READY_SHARED, next);
  }

  /** Broadcasts non-secret live metadata & status of a joined shared-chat tab (`herdr-chat.shared`) so Spaces, Agents, and Switcher list it. */
  publishShared(me = this.myPane()) {
    if (!this.sharedChat || this.peekMode || this.closed || !me?.pane) return;
    if (typeof herdr.checking === "function" && herdr.checking()) return;
    const m = this.sharedMeta();
    const health = this.sharedHealth();
    const ended = health.ended;
    const working = !ended && health.connState === "live" && Boolean(this.store?.working?.());
    const blocked = !ended && health.connState === "live" && !working && Boolean(m?.hostApproval || this.store?.state?.dialog);
    const shown = Boolean(focused()?.tab === me.tab && appWindow()?.active !== false);
    const st = nextSharedStatus(this._sharedTracker, { working, blocked, ended, shown, now: Date.now() });
    this._sharedTracker = st;
    this._sharedPaneId = me.pane;
    const allSpaces = this._snapSpaces() ?? [];
    const space = this.place?.space
      ?? allSpaces.find((s) => (s.tabs ?? []).some((tb) => tb.id === me.tab))?.id
      ?? null;
    const entry = buildSharedPaneEntry({
      chat: this.chat,
      pane: me.pane,
      tab: me.tab ?? null,
      space,
      meta: m,
      provider: this.provider,
      providerName: this.providerName(),
      status: st.status,
      ended,
      endedReason: health.endedReason,
      connState: health.connState,
      connDetail: health.connDetail,
      loaded: Boolean(this.store?.loaded),
      statusAt: st.statusAt,
      joinedAt: this._sharedJoinedAt,
    });
    if (!entry) return;
    const live = new Set((this._snapPanes() ?? []).map((p) => p.pane));
    live.add(me.pane);
    const { changed, next } = mergeSharedPaneMap(shared(SHARED_PANES), entry, live);
    if (changed) setShared(SHARED_PANES, next);
  }

  /** Live glass settings: shared("herdr.glass") while present, else <appHome>/glass.json read at start. */
  glassCfg() {
    const live = shared(GLASS_SHARED);
    return live && typeof live === "object" ? live : this.glassFile;
  }

  /** Global default reply style from shared state or settings.json. */
  defaultReplyStyle() {
    const live = shared(REPLY_STYLE_SHARED);
    return typeof live === "string" ? normalizeReplyStyle(live) : this.replyStyleFile;
  }

  /** Whether Recap predefined-answer buttons show above the Chat composer. */
  recapRepliesEnabled() {
    const live = shared(RECAP_REPLIES_SHARED);
    return typeof live === "boolean" ? live : this.recapRepliesFile;
  }

  /** In-stream End-of-Turn Recap mode ("smart" | "expanded" | "compact" | "off"). */
  recapFooterMode() {
    const live = shared(RECAP_FOOTER_SHARED);
    return typeof live === "string" ? normalizeRecapFooterMode(live) : this.recapFooterFile;
  }

  /** Effective Image Gallery auto-trigger mode ("auto" | "manual" | "off"). */
  imageGalleryMode() {
    if (this.galleryModeOverride) return this.galleryModeOverride;
    const live = shared(IMAGE_GALLERY_SHARED);
    return typeof live === "string" ? normalizeImageGalleryMode(live) : this.galleryModeFile;
  }

  setImageGalleryMode(mode, cx, { persist = true } = {}) {
    const next = normalizeImageGalleryMode(mode);
    if (persist) {
      this.galleryModeOverride = null;
      this.galleryModeFile = next;
      try { run(`new-chat.image-gallery:${next}`); } catch {}
    } else {
      this.galleryModeOverride = next;
    }
    this.flash(
      next === "auto"
        ? "Image gallery auto-open enabled"
        : next === "manual"
          ? "Image gallery set to manual (badge only)"
          : "Image gallery auto-trigger turned off",
      cx,
    );
    this.debug.mark();
    cx.notify();
  }

  /** Authoritative session media list (`state.media`, falling back to timeline items on older hosts). */
  sessionMedia() {
    return resolveSessionMedia(this.store.state, this.store.items);
  }

  canDockRight() {
    const w = this.rightDockOpen ? (this.outerW ?? this.width) : this.width;
    return Boolean(w && w >= DOCK_MIN);
  }

  galleryDocked() {
    return Boolean(this.galleryState?.open && this.canDockRight());
  }

  galleryWidth() {
    const outer = this.outerW ?? this.width ?? 1200;
    const raw = this.galleryResize?.moved ? this.galleryResize.width : this.prefs?.galleryWidth;
    return clampGalleryWidth(raw ?? GALLERY_WIDTH_DEFAULT, outer);
  }

  syncGallery(isSnapshot, cx) {
    const media = this.sessionMedia();
    const res = syncGalleryMedia(this.galleryState, media, {
      isSnapshot,
      mode: this.imageGalleryMode(),
      canDock: this.canDockRight(),
    });
    if (res.state !== this.galleryState) {
      this.galleryState = res.state;
      if (res.autoOpened) this.rightDockTab = "gallery";
      this.publishGalleryPane();
      this.debug.mark();
      if (cx) cx.notify();
    } else {
      this.publishGalleryPane();
    }
  }

  inlineImagesMode() {
    return normalizeInlineImagesMode(this.prefs?.inlineImages);
  }

  toggleInlineImages(cx) {
    const next = this.inlineImagesMode() === "always" ? "when-closed" : "always";
    this.prefs.inlineImages = next;
    savePrefs(this.prefs);
    this.flash(
      next === "always"
        ? "Inline chat thumbnails always shown"
        : "Inline chat thumbnails hidden while gallery is open",
      cx,
    );
    this.debug.mark();
    cx.notify();
  }

  openGallery(cx) {
    this.galleryState = openGalleryState(this.galleryState, this.sessionMedia());
    this.rightDockTab = "gallery";
    this.publishGalleryPane();
    this.scheduleLazyFlush(cx);
    this.debug.mark();
    cx.notify();
  }

  openGalleryForItem(itemId, cx) {
    const media = this.sessionMedia();
    const outputs = filterGalleryMedia(media, "outputs");
    const allItems = filterGalleryMedia(media, "all");
    const inOutputs = outputs.some((m) => m.itemId === itemId);
    const inAll = allItems.some((m) => m.itemId === itemId);
    let nextFilter = this.galleryState.filter;
    if (!inOutputs && inAll) nextFilter = "all";
    const pool = nextFilter === "all" ? allItems : outputs;
    const match = pool.find((m) => m.itemId === itemId);
    const opened = openGalleryState({ ...this.galleryState, filter: nextFilter }, media);
    this.galleryState = {
      ...opened,
      filter: nextFilter,
      highlightItemId: itemId || null,
      highlightOnly: false,
      ...(match ? { selectedId: match.id } : {}),
    };
    this.rightDockTab = "gallery";
    this.publishGalleryPane();
    this.scheduleLazyFlush(cx);
    this.debug.mark();
    cx.notify();
  }

  quoteImage(m, cx) {
    if (!m || this.isSharedReadOnly()) return;
    const snippet = formatImageQuoteRef(m, this.cwd);
    const cur = this.composer.value ?? "";
    const sep = cur && !/\s$/.test(cur) ? " " : "";
    this.composer.set(`${cur}${sep}${snippet}`);
    this.composer.focus();
    this.flash(`Referenced ${m.name || "image"} in composer`, cx);
    this.debug.mark();
    cx.notify();
  }

  copyImageToClipboard(m, cx) {
    if (!m) return;
    const key = `gal-img:${m.id}`;
    const gen = this.lazyGen ?? 0;
    const isRemote = Boolean(this.remoteMachine());
    cx.spawn(async (cx) => {
      if (isLazyImage(m.path) || isRemote) {
        this.flash(isRemote ? `Fetching ${m.name || "image"} from ${this.remoteMachine()}…` : `Loading ${m.name || "image"}…`, cx);
      }
      const ensured = await this.ensureLocalImage(m.path, cx, { full: true });
      if (gen !== (this.lazyGen ?? 0)) return;
      // On a remote machine, ONLY copy a verified local mirrored copy — never pass a remote path to a local clipboard command.
      const absTarget = ensured.ok && ensured.localPath
        ? ensured.localPath
        : (!isRemote ? (m.sourcePath || (ensured.path && !isLazyImage(ensured.path) ? ensured.path : "")) : "");
      const ok = absTarget ? await copyImageFileToClipboard(exec, absTarget, m.mimeType, { mac: MAC }) : false;
      if (ok) {
        this.copiedAt.set(key, Date.now());
        this.flash(`Copied ${m.name || "image"} to clipboard`, cx);
        cx.notify();
        await cx.sleep(1550);
        if (Date.now() - (this.copiedAt.get(key) ?? 0) >= 1500) {
          this.copiedAt.delete(key);
          cx.notify();
        }
      } else {
        if (isRemote && ensured.reason === "too_large") {
          this.flash("Image is over 20 MB — copied path instead", cx);
        } else if (isRemote) {
          this.flash("Could not mirror remote image — copied path instead", cx);
        }
        const fallbackText = m.sourcePath || (ensured.path && !isLazyImage(ensured.path) ? ensured.path : m.name || "");
        this.copy(`gal:${m.id}`, fallbackText, cx);
      }
    });
  }

  consumeGalleryQuote(cx) {
    const q = /** @type {{ chat?: string, name?: string, sourcePath?: string | null, revision?: number | null, at?: number } | null} */ (shared(GALLERY_QUOTE_SHARED));
    if (!q || q.chat !== this.chat || !q.at || q.at === this.lastGalleryQuoteAt) return false;
    this.lastGalleryQuoteAt = q.at;
    setShared(GALLERY_QUOTE_SHARED, null);
    this.quoteImage(q, cx);
    return true;
  }

  closeGallery(cx) {
    this.galleryState = closeGalleryState(this.galleryState, this.sessionMedia());
    this.galleryResize = null;
    this.publishGalleryPane();
    this.debug.mark();
    cx.notify();
  }

  toggleGallery(cx) {
    if (this.galleryState?.open) {
      if (this.modUi?.ui?.panes?.length && this.rightDockTab !== "gallery" && this.canDockRight()) {
        this.rightDockTab = "gallery";
        this.debug.mark();
        cx.notify();
        return;
      }
      this.closeGallery(cx);
    } else {
      this.openGallery(cx);
    }
  }

  /** Scroll the timeline to the command/message that produced a gallery image and briefly highlight it. */
  jumpToItem(itemId, cx, expectedTime = null) {
    if (!itemId) return;
    const seq = ++this.jumpSeq;
    const session = this.store.state.sessionFile;
    cx.spawn(async (cx) => {
      // Shared jumps arrive during render. spawn begins synchronously, so even
      // an already-loaded row must wait for the frame before calling notify.
      await cx.sleep(0);
      if (seq !== this.jumpSeq || this.closed || session !== this.store.state.sessionFile) return;
      while (!this.store.get(itemId) && this.store.hasOlder && this.store.items.length) {
        try {
          const before = this.store.items[0].id;
          const d = await this.req("history", { before, limit: 500, lazyImages: true }, cx);
          if (seq !== this.jumpSeq || this.closed || session !== this.store.state.sessionFile) return;
          if (!d?.items?.length || d.items[0]?.id === before) break;
          this.timeline.prepended();
          this.store.prepend(d?.items ?? [], d?.hasOlder);
        } catch (e) {
          this.flash(`history: ${message(e)}`, cx);
          break;
        }
        if (this.jumpSeq !== seq) return;
      }
      if (expectedTime && this.store.get(itemId)?.ts !== expectedTime) {
        this.flash("This reply is no longer available. Refresh Resources.", cx);
        return;
      }
      const rows = buildRows(this.store.items, this.store.state, { plainMode: this.isPlainMode() });
      const r = rows.find((x) => x.id === itemId || (x.kind === "group" && x.items.some((it) => it.id === itemId)));
      if (!r) {
        this.flash("That message is no longer in the loaded timeline", cx);
        return;
      }
      if (r.kind === "group" && !(this.groups.get(r.id) ?? defaultOpen(r))) this.groups.set(r.id, true);
      this.jumpHighlightId = itemId;
      this.jumpHighlightRowId = r.id;
      this.timeline.reveal(r.id);
      this.debug.mark();
      cx.notify();
      cx.timer.after(2400, (cx) => {
        if (this.jumpSeq === seq) {
          this.jumpHighlightId = null;
          this.jumpHighlightRowId = null;
          cx.notify();
        }
      });
    });
  }

  consumeGalleryJump(cx) {
    const j = /** @type {{ chat?: string, pane?: string, itemId?: string, at?: number, ts?: number } | null} */ (shared(GALLERY_JUMP_SHARED));
    if (!j || j.chat !== this.chat || !j.itemId || !j.at || j.at === this.lastGalleryJumpAt) return false;
    if (j.pane && (j.pane !== this.place?.pane || Date.now() - j.at > 10000)) return false;
    this.lastGalleryJumpAt = j.at;
    setShared(GALLERY_JUMP_SHARED, null);
    this.jumpToItem(j.itemId, cx, j.ts);
    return true;
  }

  /** True when `inapse-pane` renders the per-pane gallery toggle icon in this pane's header. */
  hasPaneGalleryHeader() {
    if (this.peekMode || this.popoutMode) return false;
    const paneId = this.place?.pane ?? this.myPane?.()?.pane ?? null;
    return Boolean(paneId && shared(PANE_GALLERY_SWITCH_SHARED) === true);
  }

  /** Publish `{ open, count, unseen }` for this pane so `inapse-pane` can draw `#ph-gallery-<pane>`. */
  publishGalleryPane() {
    if (typeof herdr.checking === "function" && herdr.checking()) return;
    const paneId = !this.closed && !this.peekMode && !this.popoutMode ? (this.place?.pane ?? this.myPane?.()?.pane ?? null) : null;
    const prevPane = this._galleryPaneId;
    if (!paneId) {
      if (prevPane) {
        this._galleryPaneId = null;
        this._galleryPubSig = null;
        try {
          const cur = /** @type {Record<string, any> | null} */ (shared(GALLERY_PANES_SHARED));
          if (cur && prevPane in cur) {
            const next = { ...cur };
            delete next[prevPane];
            setShared(GALLERY_PANES_SHARED, next);
          }
        } catch {}
      }
      return;
    }
    const media = this.sessionMedia();
    const outputsCount = media.filter(isOutputMedia).length;
    const count = outputsCount || media.length;
    const open = Boolean(this.galleryState?.open);
    const unseen = unseenGalleryCount(this.galleryState, media);
    const sig = `${paneId}:${open ? 1 : 0}:${count}:${unseen}`;
    if (sig === this._galleryPubSig) return;
    this._galleryPaneId = paneId;
    this._galleryPubSig = sig;
    try {
      const cur = /** @type {Record<string, any> | null} */ (shared(GALLERY_PANES_SHARED));
      const next = cur && typeof cur === "object" && !Array.isArray(cur) ? { ...cur } : {};
      if (prevPane && prevPane !== paneId) delete next[prevPane];
      next[paneId] = { open, count, unseen };
      setShared(GALLERY_PANES_SHARED, next);
    } catch {}
  }

  /** Consume a click on this pane's header Image Gallery icon (`inapse-pane`). */
  consumeGalleryToggle(cx) {
    if (this.peekMode || this.popoutMode) return false;
    const req = /** @type {{ pane?: string, at?: number, seq?: number } | null} */ (shared(GALLERY_TOGGLE_SHARED));
    const paneId = this.place?.pane ?? this.myPane?.()?.pane ?? null;
    const token = req?.seq ?? req?.at ?? 0;
    if (!req || !paneId || req.pane !== paneId || !token || token === this.lastGalleryToggleAt) return false;
    this.lastGalleryToggleAt = token;
    setShared(GALLERY_TOGGLE_SHARED, null);
    this.toggleGallery(cx);
    return true;
  }

  /** Effective reply style for this chat tab (per-chat override wins over global default). */
  replyStyle() {
    if (this._inFrame && this._frameReplyStyle !== undefined) return this._frameReplyStyle;
    const style = this.replyStyleOverride ?? this.defaultReplyStyle();
    if (this._inFrame) this._frameReplyStyle = style;
    return style;
  }

  /** The Clean reply style: each reply as written, the work behind it in one line (rows.js). */
  isPlainMode() { return this.replyStyle() !== "full"; }

  openReplyStylePicker(cx) {
    const rows = styleOptions(this.replyStyleOverride, this.defaultReplyStyle());
    this.openPicker(new Picker("reply-style", "Reply style for this chat", rows, (it, cx) => {
      this.closePicker(cx);
      this.setReplyStyle(it.value, cx);
    }), cx);
  }

  /** Active plain-English plan step title (from Antigravity's update_steps / plan), or null. */
  plainStep() {
    const p = this.store?.state?.plan;
    return p?.steps?.length ? planProgress(p).current : null;
  }

  setReplyStyle(style, cx) {
    this.replyStyleOverride = style === "default" ? null : normalizeReplyStyle(style);
    this._frameReplyStyle = undefined;
    this.seenReplyStyle = this.replyStyle();
    this.clearSelections(cx);
    this.flash(styleLabel(this.replyStyle()) + (this.replyStyleOverride ? " for this chat" : " · following default"), cx);
  }

  /**
   * The chat's glass plan: background color and column scrim parameters from the theme and live glass config.
   * When the theme is solid, returns the theme's background and no column.
   */
  glassPlan(t) {
    return resolveChatGlass(t.background, this.glassCfg());
  }

  chatBg(t) {
    return this.glassPlan(t).chatBg;
  }

  /** How much of a see-through theme's background Herdr's window already lays down, or null when it is solid. */
  glassTint(t) {
    return glassTint(t.background);
  }

  /**
   * Glass: the column behind the text (fading out at its sides so the wallpaper stays clear beside it).
   * A layer behind the whole chat, still while the timeline scrolls.
   */
  glassColumn(t, plan = this.glassPlan(t)) {
    if (!plan.active || plan.columnAdd <= 0) return null;
    const { rgb, columnAdd: add, fadePx } = plan;
    // The fade: 4 px strips easing out (smoothstep). Not a gradient: a path's alpha adds to the window's
    // instead of blending (a fade to the column came out opaque at its inner edge).
    const STRIP_PX = 4;
    const pal = glassColumnPalette(rgb, add, fadePx, STRIP_PX);
    const left = pal.left.map((bg) => div().flex_none().w(STRIP_PX).h_full().bg(bg));
    const right = pal.right.map((bg) => div().flex_none().w(STRIP_PX).h_full().bg(bg));
    return div().absolute().top(0).bottom(0).left(0).right(0).overflow_hidden().flex().justify_center()
      .child(h_flex().flex_none().h_full()
        .children(left)
        .child(div().flex_none().h_full().w(Math.min(COL_MAX, this.width || COL_MAX)).bg(pal.center))
        .children(right));
  }

  refreshBarSwitch(force = false) {
    const now = Date.now();
    if (!force && this._barSwitchLayout && now - this._barSwitchLayout.at < 2000) {
      return this._barSwitchLayout;
    }
    let found = false;
    let hasPaneHeader = false;
    /** @param {any} n */
    const walk = (n) => {
      if (found || !n || n.hidden) return;
      if (n.content?.mod === "chat-switch") { found = true; return; }
      if (n.content?.mod === "inapse-spaces" && n.content?.props?.view === "chat-popout-bar") { found = true; return; }
      const p = n.content?.pane;
      const h = p?.header;
      if (h?.content?.mod === "inapse-pane" && (p?.lone === true || h?.reveal === "always")) {
        hasPaneHeader = true;
      }
      for (const c of n.children ?? []) walk(c);
    };
    try { walk(layout()); } catch {}
    this._barSwitchLayout = { found, hasPaneHeader, at: now };
    return this._barSwitchLayout;
  }

  // The layout's top bar has the switch (mods/chat-switch), or an always-visible pane header carries it (inapse-pane):
  // the view then leaves out its own floating pill. Cached outside render so ChatView never walks layout() or
  // subscribes to global window layout updates on every streaming frame.
  barSwitch() {
    if (this.popoutMode) return true;
    const cached = this._barSwitchLayout ?? (this._inFrame ? null : this.refreshBarSwitch(true));
    if (!cached) return false;
    if (cached.found) return true;
    if (cached.hasPaneHeader) {
      try { if (shared("inapse-pane.chat-switch") === true) return true; } catch {}
    }
    return false;
  }

  // Herdr marks an agent seen only when its terminal is drawn, and the host
  // never is: while the person looks at the chat (the window active, its tab
  // shown), the host's turn is labeled seen (herdr.seen, shared by every
  // client), so "done" becomes "idle" as for any agent you look at.
  markSeen(me, cx) {
    // The terminal view: the agent is the attached terminal, not drawn while its chat face shows.
    const term = this.view ? this._snapTerminals().find((t) => t.address === this.view) : this._snapHost();
    if (!term || term.turn == null || !appWindow()?.active || focused()?.tab !== me.tab) return;
    const key = `${term.address}:${term.turn}`;
    if (String(term.labels?.["herdr.seen"] ?? "") === String(term.turn) || this.seenSent === key) return;
    this.seenSent = key;
    cx.spawn(async () => {
      const r = await hc(["label", term.address, `herdr.seen=${term.turn}`]);
      if (r.code !== 0) { this.seenSent = null; this.log(`hc label herdr.seen: ${(r.stderr || r.stdout).trim()}`); }
    });
  }

  // A host whose chat has no pane any more, and that didn't end itself
  // (host/panewatch.ts): a host from before it, one whose chat's pane closed
  // before it ever saw it (never armed), one whose watch couldn't reach the
  // core: end it, once two checks 30 s apart agree.
  sweepOrphans(cx) {
    this.sweptAt = Date.now();
    cx.spawn(async () => {
      let doc;
      try { doc = await readDoc(); } catch { return; }
      if (!doc?.spaces) return;
      const chats = new Set(modPanes(doc, MOD).map((x) => x.props?.chat).filter(Boolean));
      const missing = new Set();
      for (const t of terminals()) {
        const chat = t.labels?.["herdr-chat.chat"];
        if (t.state !== "live" || !chat) continue;
        // Another machine's host ("box/t7"): its chat's pane is in that machine's document, not this one;
        // its host ends itself when the pane goes (host/panewatch.ts). Never this computer's to end.
        if (machineOf(t.address)) continue;
        // The shell herdr-core restored in a host's place (connection.js runsHost): nobody's, end it.
        const shell = !runsHost(t);
        // A sub-agent (a parent, or the launcher's role=subagent) has no pane by design: never an orphan.
        if (!shell && (t.parent || t.labels?.["herdr-chat.role"] !== "host" || chats.has(chat))) continue;
        missing.add(t.address);
        if (!this.orphans?.has(t.address)) continue;
        this.log(shell ? `${t.address} is a shell restored in chat ${chat}'s host's place: ending it` : `orphan host ${t.address} (chat ${chat} has no pane): ending it`);
        run("terminal.kill", { terminal: t.address });
      }
      this.orphans = missing;
      // The host removes the attachments of chats closed while their host was down (protocol.md
      // "Attachments"): the chats open on its own machine, from that machine's document. An older
      // host has no sweep_attachments: req logs it.
      if (this.conn.status !== "connected") return;
      const machine = this.place ? machineOf(this.place.pane) : null;
      let open = chats;
      if (machine) {
        try { open = new Set(modPanes(await readDoc(machine), MOD).map((x) => x.props?.chat).filter(Boolean)); } catch { return; }
        if (!open.has(this.chat)) return; // its document doesn't have this chat yet: never sweep then
      }
      this.req("sweep_attachments", { open: [...open] }).catch(() => {});
    });
  }

  // ---- records ------------------------------------------------------------------

  /** True when a retained block key belongs to a row currently visible in the timeline viewport + overscan. */
  isKeyNearViewport(key) {
    const shown = this.timeline?.shown;
    if (!shown?.length) return false;
    if (this._prioShown !== shown) {
      this._prioShown = shown;
      const ids = new Set(shown);
      if (this.rows) {
        for (const r of this.rows) {
          if (r.kind === "group" && ids.has(r.id)) {
            for (const m of r.items) ids.add(m.id);
          }
        }
      }
      this._prioIds = ids;
    }
    const clean = String(key).replace(/^(?:out:|script:|diff:)/, "");
    const colon = clean.indexOf(":");
    const itemId = colon >= 0 ? clean.slice(0, colon) : clean;
    return this._prioIds.has(itemId);
  }

  // Finished code blocks become retained views (codeview.js): asked for here, made by makeCodeSoon in the
  // chat's own call (retained.js), updated when their props change.
  syncCode(cx) {
    const seen = new Set();
    const items = this.store.items;
    const themeKey = themeSig(theme());
    const findQuery = this.find?.query?.trim() || "";
    const expandedVer = this._expandedVer;
    const copiedVer = this._copiedVer;
    let curSessionGen = null;
    const getSessionGen = () => {
      if (curSessionGen === null) {
        if (!this.sharedChat) this.sessionIndex();
        curSessionGen = this.sessionIdxGen;
      }
      return curSessionGen;
    };
    for (let i = Math.max(0, items.length - 400); i < items.length; i++) {
      const it = items[i];
      if (it.kind !== "assistant") continue;
      if (!it.streaming) {
        const hit = this._syncItemCache.get(it);
        if (
          hit &&
          hit.findQuery === findQuery &&
          hit.themeKey === themeKey &&
          hit.expandedVer === expandedVer &&
          hit.copiedVer === copiedVer &&
          hit.text === it.text &&
          hit.blocks === it.blocks &&
          (!hit.hasSession || hit.sessionGen === getSessionGen())
        ) {
          let ok = true;
          for (let j = 0; j < hit.keys.length; j++) {
            const k = hit.keys[j];
            if (!this.codeViews.has(k) && !this.code.wanted.has(k) && (this.code.deaths.get(k) ?? 0) < 3) {
              ok = false;
              break;
            }
          }
          if (ok) {
            for (let j = 0; j < hit.keys.length; j++) seen.add(hit.keys[j]);
            continue;
          }
        }
      }
      const entries = groupVerificationBlocks(replyBlocks(it));
      /** @type {Array<{ block: any, keySuffix: string }>} */
      const visible = [];
      for (const entry of entries) {
        if (entry.kind === "verification") {
          const toggleKey = `verif:${it.id}:${entry.index}`;
          if (verificationOpen(entry, this.expanded, toggleKey, findQuery)) {
            visible.push(...entry.blocks);
          }
        } else {
          visible.push(entry);
        }
      }
      const last = visible.length - 1;
      const itemKeys = [];
      let hasSession = false;
      for (let k = 0; k < visible.length; k++) {
        const { block: b, keySuffix } = visible[k];
        // Markdown: once the stream moved past it. Code: once its fence closed.
        if (b.type === "markdown" ? it.streaming && k === last : b.type !== "code" || b.open) continue;
        const key = `${it.id}:${keySuffix}`;
        seen.add(key);
        itemKeys.push(key);
        if (!this.sharedChat && b.type === "markdown" && b.text && extractSessionTokens(b.text).length) {
          hasSession = true;
        }
        this.setCodeProps(key, b, cx, it.id, themeKey, findQuery);
      }
      if (!it.streaming) {
        this._syncItemCache.set(it, {
          findQuery, themeKey, expandedVer, copiedVer,
          text: it.text, blocks: it.blocks,
          hasSession, sessionGen: hasSession ? getSessionGen() : -1, keys: itemKeys,
        });
      }
    }
    // Expanded long tool outputs & Edit diffs (> TOOL_PREVIEW lines): retained CodeViews (folded preview or virtualized full view).
    for (const id of this.expanded) {
      if (id.includes(":")) continue;
      const it = this.store.get(id);
      if (!it || it.kind !== "tool") continue;
      const spec = toolOutputSpec(it, this.full.get(id) ?? null);
      if (spec && spec.lines.length > TOOL_PREVIEW) {
        const key = `out:${id}`;
        seen.add(key);
        this.setOutputProps(key, spec, !this.expanded.has(key), themeKey);
      }
      if (it.detail?.type === "script" && it.detail.code) {
        const lines = asLines(it.detail.code);
        if (lines.length > TOOL_PREVIEW) {
          const key = `script:${id}`;
          seen.add(key);
          this.setOutputProps(key, { lines, first: null, headFirst: true, colorKey: "foreground" }, !this.expanded.has(key), themeKey);
        }
      }
      if (it.detail?.type === "edit" && it.detail.diffLines?.length > TOOL_PREVIEW) {
        const key = `diff:${id}`;
        seen.add(key);
        this.setDiffProps(key, id, it.detail.diffLines, themeKey);
      }
    }
    this.code.keep(seen);
  }

  setOutputProps(key, spec, folded, themeKey = themeSig(theme())) {
    // Pass only small scalar props across Rust FFI; CodeView reads `spec.lines` in-process from `this.code.block(key)`.
    const props = {
      owner: this.uid,
      key,
      output: true,
      linesId: linesIdOf(spec.lines),
      first: spec.first,
      headFirst: spec.headFirst,
      folded: Boolean(folded),
      previewCap: TOOL_PREVIEW,
      colorKey: spec.colorKey,
      themeKey,
    };
    this.code.set(key, props, spec, sameCodeProps);
  }

  setDiffProps(key, itemId, diffLines, themeKey = themeSig(theme())) {
    // Pass only small scalar props across Rust FFI; CodeView reads `diffLines` in-process from `this.code.block(key)`.
    const props = {
      owner: this.uid,
      key,
      itemId,
      diff: true,
      linesId: linesIdOf(diffLines),
      themeKey,
    };
    this.code.set(key, props, { diffLines }, sameCodeProps);
  }

  setCodeProps(key, b, cx, itemId = null, themeKey = themeSig(theme()), findQuery = this.find?.query?.trim() || "") {
    const block = b ?? this.code.block(key);
    if (!block) return;
    const cur = this.codeViews.get(key);
    const resolvedItemId = itemId ?? cur?.props?.itemId ?? this.code.wanted.get(key)?.props?.itemId ?? String(key).split(":")[0];
    let props;
    if (block.type === "markdown") {
      const md = block.text ?? "";
      const sessionKey = !this.sharedChat && md && extractSessionTokens(md).length ? this.sessionIndex().signatureFor(md) : "";
      props = { owner: this.uid, key, itemId: resolvedItemId, markdown: md, id: `md-${key.replace(/[^a-z0-9_-]/gi, "-")}`, themeKey, findQuery, sessionKey };
    } else {
      // Pass scalar linesId across Rust FFI; CodeView reads `block.lines` in-process from `this.code.block(key)`.
      props = { owner: this.uid, key, itemId: resolvedItemId, lang: block.lang ?? null, code: block.code ?? "", linesId: linesIdOf(block.lines),
        full: this.expanded.has(`code:${key}`), copied: this.copiedAt.has(`code:${key}`), themeKey };
    }
    this.code.set(key, props, block, sameCodeProps);
  }

  // Makes the code views asked for (retained.js) in a timer started here, in the chat's render: the timer is
  // the chat's, so the views are too, whichever view's call asked for them. Called by render() only.
  makeCodeSoon(cx) {
    if (!this.code?.wanted.size || this.codeHop) return;
    this.codeHop = cx.timer.after(0, (cx) => {
      this.codeHop = null;
      if (!this.code.make(cx)) return;
      this.debug.mark();
      cx.notify();
    });
  }

  // set_theme (protocol v2): the colors the host draws mermaid SVGs with.
  // After each connect, and whenever theme() changes.
  syncTheme(cx) {
    const t = theme();
    const colors = { background: t.background, foreground: t.foreground, muted: t.muted, border: t.border, accent: t.accent };
    for (let i = 0; i < 16; i++) colors[`ansi${i}`] = t[`ansi${i}`];
    const dark = Boolean(settings()?.dark ?? true);
    const key = `${this.conn.connects}:${JSON.stringify(colors)}:${dark}`;
    if (key === this.themeSent) return;
    this.themeSent = key;
    this.syncCode(cx);
    this.req("set_theme", { colors, dark }, cx).then(() => { this.themeOk = true; }, () => { this.themeOk = false; });
  }

  onRecord(rec, cx) {
    if (rec.t === "welcome") {
      cx.spawn(async (cx) => {
        const note = await this.updater.onWelcome(rec, this.healing?.oldPid);
        if (note) this.flash(note, cx);
        this.debug.mark();
        cx.notify();
      });
    } else if (rec.t === "snapshot") {
      const wasLoaded = this.store.loaded;
      const prevSession = this.store.state.sessionFile ?? null;
      this.store.snapshot(rec);
      const nextSession = this.store.state.sessionFile ?? null;
      const nextTasks = this.store.state.background?.tasks ?? [];
      this.autoOlderPaused = false;
      // Invalidate any in-flight detail request across snapshots (which can replace sessions or reuse task IDs).
      this.bgOpenGen = (this.bgOpenGen ?? 0) + 1;
      this.bgFetchReqGen = (this.bgFetchReqGen ?? 0) + 1;
      this.bgFetching = false;
      this.bgFetchQueued = false;
      if ((wasLoaded && prevSession !== nextSession)
        || (this.bgOpenId && !nextTasks.some((x) => x.id === this.bgOpenId))) {
        this.bgOpenId = null;
      }
      this.bgDetail = this.bgOpenId && this.bgDetailUnsupportedForConn()
        ? { id: this.bgOpenId, error: "Restart the chat to see this" }
        : null;
      this.loadedAt = Date.now();
      this.textSelection = null;
      this.textSelectionTop = null;
      this.codeSelection = null;
      this.codeSelectionTop = null;
      if (!this.cwd) this.cwd = this.store.state.cwd;
      this.full.clear();
      this.lazyGen = (this.lazyGen ?? 0) + 1;
      this.lazyLoading = false;
      this.lazyResolved?.clear();
      this.lazyState?.clear();
      this.lazyWanted?.clear();
      this.lazyRetries?.clear();
      this.afterState(cx);
      this.syncGallery(true, cx);
      this.scheduleLazyFlush(cx);
      if (!this.sharedChat && !this.sessionIdx) this.sessionIndex();
      this.syncCode(cx);
      this.publishReady();
      if (this.sharedChat) this.publishShared();
      if (!wasLoaded && !this.isSharedReadOnly()) {
        this.focusInput();
        cx.timer.after(40, () => this.focusInput());
        cx.timer.after(160, () => this.focusInput());
      }
    } else if (rec.t === "patch") {
      if (!this.store.patch(rec)) {
        this.log(`seq gap at ${rec.seq} (had ${this.store.seq}): resync`);
        this.conn.resync();
        return;
      }
      this.advanceRowsCache(rec);
      if (rec.state) {
        this.afterState(cx);
        if (this.sharedChat) this.publishShared();
      }
      if (rec.state?.media !== undefined || (!Array.isArray(this.store.state.media) && rec.upsert?.length)) {
        this.syncGallery(false, cx);
      }
      // Bounded while following the newest (store.js trim): not scrolled up, where dropping rows above would move
      // what's being read, nor while older items are paged in or a find is open. Keep enough rows to cover
      // viewH + OVERSCAN so trimming never shrinks the timeline below the viewport and triggers a trim <-> history loop.
      let dropped = [];
      if (this.timeline.sticky && !this.loadingOlder && !this.find && this.store.items.length > TRIM_AT) {
        const rows = this.cachedRows(this.isPlainMode());
        const minIndex = this.timeline.trimFloor(rows, this.store.index);
        dropped = this.store.trim(KEEP_ITEMS, TRIM_AT, { minIndex });
        if (dropped.length > 0 && dropped.length > minIndex) this.autoOlderPaused = true;
      }
      for (const it of dropped) {
        this.full.delete(it.id);
        this.forgetLazyForItem(it);
      }
      if (dropped.length || rec.upsert?.some((it) => (it.kind === "assistant" && it.blocks) || (it.kind === "tool" && this.expanded.has(it.id)))) this.syncCode(cx);
    } else if (rec.t === "toast") {
      notify({ title: this.providerName(), body: rec.text, level: rec.level === "warning" ? "warning" : rec.level === "error" ? "error" : "info" });
      this.log(`toast ${rec.level}: ${rec.text}`);
    } else if (rec.t === "send_settled") {
      this.memory.settled(rec.clientSendId, rec.disposition, cx);
    } else if (rec.t === "send_rejected") {
      const saved = rec.clientSendId ? this.inflightSends.get(rec.clientSendId) ??
        this.failedSends.find(x => x.uncertain && x.id === rec.clientSendId) : null;
      if (rec.clientSendId) this.inflightSends.delete(rec.clientSendId);
      const draft = saved ?? (typeof rec.text === "string" && rec.text.trim()
        ? {
          id: rec.clientSendId || `late-${Date.now()}-${++this.sendSeq}`,
          rawText: rec.text,
          text: rec.text,
          chips: [],
          images: Array.isArray(rec.images) ? rec.images : [],
          files: [],
          pastes: [],
          mode: "auto",
          bang: false,
          noBang: false,
          hasAttachments: Array.isArray(rec.images) && rec.images.length > 0,
          slashMatch: null,
          at: Date.now(),
        }
        : null);
      if (draft) {
        this.failedSends = retainFailedSend(this.failedSends, { ...draft, uncertain: false }, rec.reason);
        this.flash("Message not sent — saved above the composer to retry", cx);
        this.debug.mark();
        cx.notify();
      }
    } else if (rec.t === "run_tab") {
      if (this.sharedChat) return;
      if (!this.peekMode && Array.isArray(rec.commands) && rec.commands.length && (!rec.id || !this.ranTabIds.has(rec.id))) {
        if (rec.id) {
          this.ranTabIds.add(rec.id);
          if (this.ranTabIds.size > 100) this.ranTabIds.delete(this.ranTabIds.values().next().value);
        }
        this.openRunTab(rec.commands, rec.space ?? null, rec.folder ?? null, cx);
      }
    } else if (rec.t === "doc_progress") {
      const chip = this.composer.chips.find((c) => c.kind === "file" && c.docJobId && c.docJobId === rec.jobId);
      if (chip) {
        chip.docStage = typeof rec.stage === "string" ? rec.stage : chip.docStage;
        if (typeof rec.page === "number") chip.docPage = rec.page;
        if (typeof rec.total === "number") chip.docTotal = rec.total;
        if (typeof rec.engine === "string") chip.docEngine = rec.engine;
        this.debug.mark();
        cx.notify();
      }
    } else if (rec.t === "bye") {
      this.log(`bye: ${rec.reason}`);
      if (this.sharedChat) {
        this.sharedEndedReason = rec.reason || "share_ended";
        this.sharedEndedMessage = typeof rec.message === "string" && rec.message ? rec.message : null;
        this.publishShared();
      }
      // Closed on purpose: another chat took the session over (not our own replaceHost).
      if (rec.reason === "shutdown" && !this.replacing()) this.byeAt = Date.now();
    }
  }

  afterState(cx) {
    this.memory.syncSession(cx);
    const s = this.store.state;
    this.modUi.sync(cx);
    this.reportModRoom(cx);
    // A permission, questions, or artifact card leaves the keyboard in the composer
    // (number keys, Enter and Esc answer while it's empty).
    this.dialog.sync(s.dialog);
    this.artifacts?.sync(s, cx);
    this.composer.dialogKeys = s.dialog?.method === "select" || s.dialog?.method === "confirm";
    this.composer.askCard = s.dialog?.method === "permission" || s.dialog?.method === "questions" || s.dialog?.method === "artifact" ? s.dialog.method : null;
    if (s.editorText != null && s.editorText !== this.editorAcked && !(this.launch && this.composer.value)) {
      this.editorAcked = s.editorText;
      this.composer.set(s.editorText);
      this.composer.focus();
      this.req("ack_editor_text", {}, cx);
    } else if (s.editorText == null) this.editorAcked = null;
    if (this.composer.menu?.kind === "slash") this.updateMenu(cx);
    // Keep the person's open/collapsed choice while the same plan is on;
    // a new plan starts expanded in Antigravity and closed in other agents.
    const prevPlan = this.planShown;
    this.planOpen = nextPlanOpen(prevPlan, s.plan, this.planOpen, this.providerId());
    if (!s.plan?.steps?.length || (prevPlan?.steps?.length && !samePlan(prevPlan, s.plan))) {
      this._planRestoreOnWork = false;
      this._planPinnedForRecap = false;
    }
    this.planShown = s.plan;
    this.checkStartup(cx);
    if (this.pendingInitialPrompt && s.phase === "idle") {
      const init = this.pendingInitialPrompt;
      this.pendingInitialPrompt = null;
      CONSUMED_INITIAL_PROMPTS.add(init.nonce);
      if (init.text.trim() || init.images.length) {
        this.fire("send", { text: init.text, images: init.images, mode: "auto" }, cx);
      }
    }
  }

  // ---- ops ------------------------------------------------------------------------

  req(op, args = {}, cx, opts) {
    const at = Date.now();
    const entry = { op, at, ok: null };
    this.ops.push(entry);
    if (this.ops.length > 40) this.ops.shift();
    return this.conn.req(op, args, opts).then((data) => {
      entry.ok = true;
      entry.data = data;
      this.debug.mark();
      return data;
    }, (e) => {
      entry.ok = false;
      entry.error = message(e);
      this.log(`${op} failed: ${message(e)}`);
      this.debug.mark();
      throw e;
    });
  }

  // Run an op from an event: errors go to the flash line.
  fire(op, args, cx, then) {
    cx.spawn(async (cx) => {
      try {
        const d = await this.req(op, args, cx);
        then?.(d, cx);
      } catch (e) {
        this.flash(`${op}: ${message(e)}`, cx);
      }
      cx.notify();
    });
  }

  // The native composer owns the only draft. Queue an intent, never a second
  // copy in shared state or the layout. Editing or a problem cancels the intent.
  cancelStartupSend(cx) {
    if (!this.launch?.queued) return;
    this.launch.queued = null;
    this.flash("Send canceled · draft kept", cx);
  }

  checkStartup(cx) {
    if (!this.launch || this.closed) return;
    const launch = this.launch;
    const address = this.view;
    const terminal = this._snapTerminals().find((t) => t.address === address);
    const layout = this.placeFrom === "doc" ? this._snapPanes() : [];
    const paired = layout.some((p) => p.pane === this.place.pane && p.tab === launch.tab)
      && layout.some((p) => p.tab === launch.tab && p.terminal === address);
    // The pane header and keyboard shortcut can switch faces outside showFace().
    const flip = launch.queued && sharedFace(address);
    const face = flip && flip.at >= launch.at && flip.at >= (this.faceDocAt ?? 0) ? flip.face : this.face;
    const status = startupStatus(launch, {
      place: paired ? this.place : null, terminal, face,
      connection: this.conn.status, loaded: this.store.loaded, state: this.store.state,
    });
    if (terminal && paired) launch.paired = true;
    if (terminal?.created_ms != null) launch.created ??= terminal.created_ms;
    if (launch.queued && !matchesStartupDraft(launch, this.composer)) this.cancelStartupSend(cx);
    if (status === "ready") {
      this.launch = null; // consume before send() or a concurrent patch can re-enter
      if (launch.queued) this.send(cx, launch.queued.mode);
      cx.notify();
      return;
    }
    if (status !== "waiting") this.cancelStartupSend(cx);
    if (status === "manual") {
      this.launch = null;
      this.flash("No ready signal · check the terminal before sending manually", cx);
      return;
    }
    const slow = Date.now() - launch.at >= 2500;
    if (launch.status !== status || launch.slow !== slow) {
      launch.status = status;
      launch.slow = slow;
      cx.notify();
    }
  }

  // `mode`: "auto" (Enter: steers while the agent works) or "followUp" (Alt+Enter: after this run).
  // A follow-up taken out of its lane for editing goes back to it on Enter (its lane never changes implicitly).
  send(cx, mode = "auto") {
    if (this.launch) {
      if (!this.composer.value.trim() && !this.composer.chips.length) return;
      if (this.launch.status && this.launch.status !== "waiting") {
        return this.flash("Check the terminal before sending · draft kept", cx);
      }
      this.launch.queued = { mode, text: this.composer.value, chips: [...this.composer.chips] };
      this.flashText = null;
      this.checkStartup(cx);
      cx.notify();
      return;
    }
    if (this.isSharedReadOnly()) {
      return this.flash("View-only shared chat: ask the host to enable Collaborate", cx);
    }
    if (this.sharedChat) {
      const h = this.sharedHealth();
      if (h.ended || h.connState === "failed") {
        return this.flash(h.connDetail || "This shared chat is no longer connected", cx);
      }
      if (h.connState === "host_offline") {
        return this.flash(`${this.sharedMeta()?.hostName || "Host"}'s computer is offline — wait for it to reconnect`, cx);
      }
      if (h.connState === "reconnecting" || h.connState === "connecting") {
        return this.flash("Connecting to shared chat… try again once connected", cx);
      }
    }
    if (this.composer.chips.some((c) => c.pending && (c.kind === "paste" || c.kind === "file" || this.remoteMachine()))) {
      return this.flash("Uploading attachments… try again once finished", cx);
    }
    if (hasConvertingDocs(this.composer.chips)) {
      return this.flash("Preparing document… click the chip badge to send RAW binary instead", cx);
    }
    const failedPaste = this.composer.chips.find((c) => c.kind === "paste" && c.mode === "file" && (c.error || !c.path));
    if (failedPaste) {
      if (!failedPaste.error && !failedPaste.pending) {
        this.uploadPasteText(failedPaste, cx);
        return this.flash("Saving large paste as a .txt file… try again in a moment", cx);
      }
      return this.flash(`Couldn't attach pasted text: ${failedPaste.error} (click the chip to retry or remove)`, cx);
    }
    const editState = this.editingQueued;
    const message = this.composer.message();
    if (message === null) return this.flash("One skill per message: remove the other pill", cx);
    const rawText = message.replace(/\s+$/, "");
    const images = this.composer.chips.filter((c) => c.kind !== "file" && c.kind !== "paste").map((c) => c.path);
    const files = this.composer.chips.filter((c) => c.kind === "file" && !c.audio).map((c) => chipSendPath(c));
    const audio = this.composer.chips.filter((c) => c.kind === "file" && c.audio).map((c) => chipSendPath(c));
    if (audio.length && !this.caps()?.audio) return this.flash("Select an audio model or remove the recording", cx);
    const pastes = this.composer.pasteChips();
    const hasAttachments = images.length > 0 || audio.length > 0 || files.length > 0 || pastes.length > 0;
    if (!rawText.trim() && !hasAttachments) {
      if (editState) return this.deleteEditingQueued(cx);
      const emptyEnter = resolveEmptyComposerEnter({
        mode,
        value: rawText,
        chips: this.composer.chips,
        dialog: this.store.state.dialog,
        picker: this.picker,
        menu: this.composer.menu?.items?.length ? this.composer.menu : null,
        history: this.composer.history,
        editingQueued: false,
        sendingNow: Boolean(this.sendingNow),
        queue: this.store.state.queue,
      });
      if (emptyEnter.kind === "send_now") {
        if (this.composer.value) this.composer.clear();
        return this.queueRow("send-now", null, cx);
      }
      return;
    }
    if (mode === "auto" && editState?.lane === "followUp") mode = "followUp";
    this.editingQueued = null;
    const text = assembleMessageWithPastes(rawText, pastes, files, this.store.state.cwd || this.cwd);
    const m = /^\/(\S+)\s*([\s\S]*)$/.exec(rawText.trim());
    // /reload on a host older than the install restarts the host, not just the agent.
    if (m?.[1] === "reload" && !hasAttachments && this.updater.canRestart(this.conn.welcome)) {
      this.pastePreviewId = null;
      this.composer.clear();
      this.updater.want();
      const quietNow = quiet(this.store.state, hostTerminal(this.chat)?.address);
      return this.flash(quietNow ? `Restarting on ${this.updater.label()}` : `Restarts on ${this.updater.label()} when ${this.providerName()} is done`, cx);
    }
    // The terminal view: /model alone opens the chat's picker where the host lists the TUI's models (Codex, Antigravity, Pi);
    // /effort or /thinking alone opens the chat's thinking picker where the model has adjustable levels.
    if (this.view && m?.[1] === "model" && !m[2].trim() && !hasAttachments) {
      this.pastePreviewId = null;
      this.composer.clear();
      return this.openModelPicker(cx);
    }
    if (this.view && (m?.[1] === "effort" || m?.[1] === "thinking") && !m[2].trim() && !hasAttachments && this.hasThinking()) {
      this.pastePreviewId = null;
      this.composer.clear();
      return this.openThinkingPicker(cx);
    }
    const codexView = this.view && this.providerId() === "codex";
    if (this.sharedChat && this.providerId() === "codex" && m?.[1] === "goal" && this.thinkingLevels().includes("persistent")) {
      return this.flash("Only the host can change Persistent mode", cx);
    }
    if (this.providerId() === "codex" && m?.[1] === "persistent") {
      if (this.sharedChat) return this.flash("Only the host can change Persistent mode", cx);
      if (hasAttachments) return this.flash("Use the effort picker to keep your attachments", cx);
      if (!this.commandList().some((c) => c.name === "persistent" && c.source === "builtin")) {
        return this.flash("Choose a model with Persistent mode in /model first", cx);
      }
      if (!/^(on|off)?$/.test(m[2].trim())) return this.flash("Use /persistent, /persistent on or /persistent off", cx);
      this.composer.clear();
      return this.fire("send", { text: rawText }, cx);
    }
    if (codexView && !hasAttachments && m?.[1] === "swarm" && m[2].trim()) {
      this.pastePreviewId = null;
      this.composer.clear();
      this.swarm.openStart(cx);
      this.swarm.startInput.set_value(m[2].trim());
      return this.swarm.submitStart(cx);
    }
    if (this.view && m?.[1] === "swarm" && !m[2].trim() && !hasAttachments && (codexView || this.providerId() === "antigravity")) {
      this.pastePreviewId = null;
      this.composer.clear();
      if (this.store.state.swarm) return this.swarm.openTab("overview", cx);
      return this.swarm.openStart(cx);
    }
    if (this.view && m?.[1] === "artifact" && (!m[2].trim() || codexView) && !hasAttachments && (codexView || this.providerId() === "antigravity")) {
      this.pastePreviewId = null;
      this.composer.clear();
      return this.artifacts.openModal(m[2].trim() || null, cx);
    }
    const btwCmd = !hasAttachments ? parseBtwInput(rawText) : null;
    if (btwCmd) {
      this.pastePreviewId = null;
      this.composer.clear();
      return this.openBtw(btwCmd.question, cx);
    }
    if (m && !hasAttachments) {
      const cmd = this.commandList().find((c) => c.name === m[1]);
      if (cmd?.handler === "client") {
        this.pastePreviewId = null;
        this.composer.clear();
        this.clientCommand(m[1], m[2].trim(), cx);
        return;
      }
    }
    const snapshotChips = this.composer.chips.map((ch) => ({ ...ch }));
    const trimmedRaw = rawText.trim();
    const bangRe = this.providerId() === "pi" || this.providerId() === "omp" ? /^!!?\s*[^\s=!]/ : /^!\s*[^\s=!]/;
    const bang = this.supportsBang() && !hasAttachments && !/[\r\n]/.test(trimmedRaw) && trimmedRaw.length <= 4000 && bangRe.test(trimmedRaw);
    const noBang = pastes.length > 0;
    const draft = {
      id: `s-${this.sendOrigin}-${Date.now()}-${++this.sendSeq}`,
      rawText,
      text,
      chips: snapshotChips,
      images,
      audio,
      files,
      pastes: snapshotChips.filter((c) => c.kind === "paste"),
      mode,
      bang,
      noBang,
      hasAttachments,
      slashMatch: m ? [m[0], m[1], m[2]] : null,
      at: Date.now(),
    };
    this.pastePreviewId = null;
    this.docPreviewId = null;
    this.docPreviewBody = null;
    this.composer.clear();
    if (!this.memory.active?.saved) this.memory.remove(cx);
    this.timeline.toBottom();
    this.dispatchSend(draft, cx);
  }

  /** Count of user messages + inflight sends so Recap quick answers hide immediately once the user sends anything. */
  userItemCount() {
    let n = this.inflightSends?.size ?? 0;
    for (const it of this.store?.items ?? []) {
      if (it?.kind === "user") n += 1;
    }
    return n;
  }

  /** Dispatches a 1-click Recap predefined answer without touching any existing composer draft or attachments. */
  /** @param {string} text @param {any} cx */
  sendQuickReply(text, cx) {
    const clean = String(text ?? "").trim();
    if (!clean || this.isSharedReadOnly()) return;
    const draft = {
      id: `s-${this.sendOrigin}-${Date.now()}-${++this.sendSeq}`,
      rawText: clean,
      text: clean,
      chips: [],
      images: [],
      files: [],
      pastes: [],
      mode: "steer",
      bang: false,
      noBang: true,
      hasAttachments: false,
      slashMatch: null,
      at: Date.now(),
    };
    this.timeline.toBottom();
    this.dispatchSend(draft, cx);
  }

  /** Prefills a Recap predefined answer into the composer and focuses it for editing before sending. */
  /** @param {string} text @param {any} cx */
  prefillQuickReply(text, cx) {
    if (this.isSharedReadOnly()) return;
    this.composer.set(String(text ?? ""));
    this.composer.focus();
    this.debug?.mark?.();
    cx?.notify?.();
  }

  dispatchSend(draft, cx, { retrying = false } = {}) {
    const now = Date.now();
    const generation = this.memory.generation;
    this.memory.returned = null;
    this.inflightSends.set(draft.id, { ...draft, at: now });
    if (retrying) this.retryingSendId = draft.id;
    cx.spawn(async (cx) => {
      try {
        const d = await this.req("send", {
          clientSendId: draft.id,
          text: draft.text,
          ...(draft.images.length ? { images: draft.images } : {}),
          ...(draft.audio?.length ? { audio: draft.audio } : {}),
          mode: draft.mode,
          ...(draft.bang ? { echo: false } : {}),
          ...(draft.noBang ? { noBang: true } : {}),
        }, cx);
        if (generation !== this.memory.generation || this.closed) return;
        this.memory.settled(draft.id, d?.disposition, cx);
        // Detach any leftover .txt file from paste chips sent inline only after send succeeds.
        for (const ch of draft.pastes ?? []) {
          if (ch.mode === "inline" && ch.path) this.req("detach_file", { path: ch.path }).catch(() => {});
        }
        this.lastSend = { text: draft.text, disposition: d?.disposition ?? null, at: Date.now() };
        const m = draft.slashMatch;
        // The terminal view: a command typed into the TUI opens its screen there (as Ovis peeks the terminal),
        // and the chat comes back once the TUI is at its prompt again.
        if (this.view && m && !draft.hasAttachments && shouldVisitTerminalForSlash(this.providerId(), m[1], m[2])) this.visitTerminal(cx);
      } catch (e) {
        if (generation !== this.memory.generation || this.closed) return;
        this.inflightSends.delete(draft.id);
        if (e?.uncertain) { this.retainUnconfirmed(draft); return; }
        this.failedSends = retainFailedSend(this.failedSends, draft, message(e));
        this.flash("Message not sent — saved above the composer to retry", cx);
      } finally {
        if (this.retryingSendId === draft.id) this.retryingSendId = null;
        this.debug.mark();
        cx.notify();
      }
    });
  }

  retainUnconfirmed(draft) {
    this.failedSends = retainFailedSend(this.failedSends, { ...draft, uncertain: true },
      "Check the chat and its queue before resending. The agent may already have received this message.");
  }

  retryFailedSend(id, cx) {
    const item = this.failedSends.find((x) => x.id === id);
    if (!item || item.uncertain || this.retryingSendId === id) return;
    this.failedSends = removeFailedSend(this.failedSends, id);
    this.timeline.toBottom();
    this.dispatchSend(item, cx, { retrying: true });
    this.debug.mark();
    cx.notify();
  }

  editFailedSend(id, cx) {
    const item = this.failedSends.find((x) => x.id === id);
    if (!item) return;
    this.failedSends = removeFailedSend(this.failedSends, id);
    const merged = mergeDraftIntoComposer(this.composer.value, this.composer.chips, item);
    this.composer.set(merged.text);
    this.composer.chips = merged.chips;
    this.composer.focus();
    this.updateMenu(cx);
    this.rebalancePastes(cx);
    this.debug.mark();
    cx.notify();
  }

  dismissFailedSend(id, cx) {
    const item = this.failedSends.find((x) => x.id === id);
    if (!item) return;
    this.failedSends = removeFailedSend(this.failedSends, id);
    const stillUsed = new Set([
      ...this.composer.chips.map((c) => c.path).filter(Boolean),
      ...this.failedSends.flatMap((x) => x.chips.map((c) => c.path).filter(Boolean)),
    ]);
    // An unconfirmed message may still be queued on the host and need these files.
    for (const ch of item.uncertain ? [] : item.chips ?? []) {
      if (!ch.path || stillUsed.has(ch.path)) continue;
      if (ch.kind === "file" || ch.kind === "paste") this.req("detach_file", { path: ch.path }).catch(() => {});
      else this.req("detach_image", { path: ch.path }).catch(() => {});
    }
    this.debug.mark();
    cx.notify();
  }

  // ---- the terminal view (faces.js) -------------------------------------------------

  // An agent's command the chat face has no picker for (/resume; /model where the host lists no models): typed
  // into the TUI, which shows it.
  viewCommand(name, cx) {
    this.fire("send", { text: `/${name}`, mode: "auto" }, cx, (_d, cx) => this.visitTerminal(cx));
  }

  // A trip to the terminal for a screen a command opened there (a picker, a list): the terminal shows, and once
  // the TUI is back at its prompt (Esc, or a pick) the chat shows again, unless the faces were flipped meanwhile.
  visitTerminal(cx) {
    const trip = (this.trip = (this.trip ?? 0) + 1);
    this.showFace("terminal", cx);
    this.req("await_prompt", {}, cx, { timeout: 16 * 60_000 }).then((r) => {
      if (r?.back && this.trip === trip && this.face === "terminal") this.showFace("chat", cx);
    }, () => {});
  }

  // Shows the terminal (or this chat) in this pane's place: the other face hides.
  showFace(face, cx) {
    if (!this.view) return;
    if (face === "terminal") this.cancelStartupSend(cx);
    if (this.popoutMode) {
      let extChatHost = false;
      try { extChatHost = shared("inapse-spaces.ext-host")?.target === "chat"; } catch {}
      if (extChatHost) {
        const child = face === "terminal" ? "chat-popout-face-terminal" : "chat-popout-face-chat";
        run("layout.select", { stack: "chat-popout-body", child });
        if (face === "terminal") run("pane.focus", { terminal: this.view });
      } else {
        setShared("inapse-spaces.chat-popout-req", { chat: this.chat, mode: "float", face, at: Date.now() });
        run("inapse-spaces.popout-chat-req");
      }
      this.debug.mark();
      cx?.notify?.();
      return;
    }
    cx.spawn(async (cx) => {
      try {
        const r = await flip(cx, this.view, face);
        this.face = r.face;
        run("pane.focus", { pane: r.face === "terminal" ? r.term : r.pane });
      } catch (e) {
        this.flash(`Couldn't show the terminal: ${message(e)}`, cx);
      }
      this.debug.mark();
      cx.notify();
    });
  }

  // Each tick: which face shows (this app's last flip until a read of the document made after it, then
  // the document's: another app showing the tab, such as the terminal's machine's own, may flip it),
  // the keyboard on the face that shows (a route to the hidden one, such as the agents list, lands on
  // the other), the composer's focus when this face comes up, and the agent's status for the bar.
  viewTick(me, cx) {
    let changed = false;
    const flipped = sharedFace(this.view);
    if (flipped && flipped.at >= (this.faceDocAt ?? 0) && flipped.face !== this.face) {
      this.face = flipped.face;
      changed = true;
      if (this.face === "chat") this.trip = (this.trip ?? 0) + 1; // back already: a trip's return isn't wanted
    }
    const machine = machineOf(this.view);
    // Often while the keyboard is in this tab (another app's flip that hides this view reaches it only so:
    // a shown view learns it at once, on_size_change), else now and then.
    const here = Boolean(me) && focused()?.tab === me.tab;
    if (!this.faceReading && Date.now() - (this.faceReadAt ?? 0) > (here ? 2000 : machine ? 8000 : 5000)) {
      this.faceReading = true;
      const address = this.view;
      const fresh = here || this.faceReadAt === 0;
      this.faceReadAt = Date.now();
      cx.spawn(async (cx) => {
        try {
          const read = pollFaces(machine, fresh);
          const doc = await read.doc;
          // Compare with the original request time, even if this view joined later.
          if (this.closed || this.view !== address || (sharedFace(address)?.at ?? 0) > read.at) return;
          const f = facesOf(doc, bare(address));
          this.faceDocAt = read.at;
          const was = this.face;
          this.face = f ? faceOf(f) : null;
          if (this.face !== was) { this.debug.mark(); cx.notify(); }
        } catch {} finally {
          this.faceReading = false;
          if (this.faceAgain) { this.faceAgain = false; this.faceReadAt = 0; }
        }
      });
    }
    const term = this._snapTerminals().find((t) => t.address === this.view);
    const status = term?.state === "live" ? term.status ?? null : "ended";
    if (status !== this.viewStatus) { this.viewStatus = status; changed = true; }
    const f = focused();
    const tp = this._snapPanes().find((p) => p.terminal === this.view);
    if (!this.popoutMode && me && f && f.tab === me.tab && Date.now() - (this.faceFocusAt ?? 0) > 250) {
      const to = this.face === "chat" && tp && f.pane === tp.pane ? me.pane : this.face === "terminal" && tp && f.pane === me.pane ? tp.pane : null;
      // The face may be another app's flip this one hasn't read yet (the keyboard then went to the face
      // that shows now): unless this app flipped as the keyboard moved, or read the document since, the
      // document first.
      if (f.pane !== this.keyPane) { this.keyPane = f.pane; this.keyPaneAt = Date.now(); }
      const sure = (sharedFace(this.view)?.at ?? 0) >= this.keyPaneAt - 1000 || (this.faceDocAt ?? 0) >= this.keyPaneAt;
      if (to && !sure) this.faceReadAt = 0;
      else if (to) {
        this.faceFocusAt = Date.now();
        run("pane.focus", { pane: to });
      }
    }
    // This face just took the pane focus (a flip, a click): the keyboard goes to the composer.
    const mine = Boolean(me) && f?.pane === me.pane && this.face === "chat";
    if (mine && !this.hadFocus) this.refocus(cx);
    this.hadFocus = mine;
    return changed;
  }

  // The terminal view's status, in words: only when it wants the person (the
  // dot says the rest; its tooltip has the word).
  viewWord(all = false) {
    const st = this.viewStatus;
    // Waiting on a dialog the chat shows as a card: answered here; one it doesn't know: in the terminal.
    const blockedWord = this.store.state.dialog
      ? "needs you"
      : pendingArtifactsOf(this.store.state.artifacts).length
        ? "review artifact"
        : "needs you in the terminal";
    const words = { working: "working", blocked: blockedWord, done: "finished", idle: "idle", ended: "terminal ended" };
    return all || st === "blocked" || st === "ended" ? words[st] ?? "" : "";
  }

  // The switch floats at the top right when the pane's margin beside the
  // column has room for it (no bar across the top, as in Ovis); a narrow
  // pane gets it in a slim row of its own, so it never covers a message.
  viewFloats() {
    if (!this.width) return true;
    const word = this.viewWord();
    const pill = 150 + (word ? 8 + word.length * 6.5 : 0);
    const margin = (this.width - Math.min(COL_MAX, this.width)) / 2 + this.pad();
    return margin >= pill + 22;
  }

  viewBar(t) {
    const st = this.viewStatus;
    const color = st === "blocked" ? t.blocked : st === "ended" ? t.dim : t[st] ?? t.dim;
    const word = this.viewWord();
    const seg = (id, label, on, what) => div().id(id).flex_none().px(10).py(2).rounded(5).text_size(11.5)
      .when(on, (e) => e.bg(t.background).text_color(t.foreground).font_semibold())
      .when(!on, (e) => e.text_color(t.muted).cursor_pointer().hover((x) => x.text_color(t.foreground)).on_click((_e, cx) => this.control(what, cx)))
      .child(label);
    const tip = keyHint("flip") ?? "Ctrl+Shift+J";
    return h_flex().id("view-bar").flex_none().h(28).pl(10).pr(2).gap(8).items_center().rounded(8)
      .bg(t.surface).border_1().border_color(t.border).text_size(12)
      .child(h_flex().id("view-status").flex_none().gap(6).items_center().tooltip(`${this.providerName()} · ${this.viewWord(true)}`)
        .child(st === "working" ? spinner(11) : div().w(10).flex_none().text_color(color).child(st === "idle" || !st ? "○" : st === "ended" ? "·" : "●"))
        .when(Boolean(word), (e) => e.child(div().text_color(color).child(word))))
      .child(h_flex().id("view-switch").flex_none().p(2).gap(2).rounded(6).bg(t.hover).tooltip(`Switch · ${tip}`)
        .child(seg("view-chat", "Chat", true, null))
        .child(seg("view-terminal", "Terminal", false, "view:terminal")));
  }

  abort(cx) {
    if (this.sharedChat) return this.flash("Stopping an active run is host-only in shared chats", cx);
    this.fire("abort", {}, cx, (d, cx) => {
      this.editingQueued = null;
      const restored = (d?.restored ?? []).filter(Boolean);
      if (restored.length) {
        const now = this.composer.value.trim();
        this.composer.set([...restored, ...(now ? [now] : [])].join("\n\n"));
      }
      this.composer.focus();
      cx.notify();
    });
  }

  clientCommand(name, rest, cx) {
    if (name === "model") {
      if (rest) {
        const [provider, ...id] = rest.split("/");
        if (!id.length && this.providerId() === "codex") {
          return this.fire("set_model", { provider: this.store.state.model?.provider || "openai", modelId: rest }, cx);
        }
        return this.fire("set_model", id.length ? { provider, modelId: id.join("/") } : { model: rest }, cx);
      }
      return this.openModelPicker(cx);
    }
    if (name === "thinking") {
      if (rest) return this.fire("set_thinking", { level: rest }, cx);
      return this.openThinkingPicker(cx);
    }
    if (name === "resume") return this.openSessionsPicker(cx);
    if (name === "fork") {
      // `/fork <task>` where the agent has its own (its /fork takes `[task]`: Claude Code's background copy) goes to it.
      if (rest && this.commandList().find((c) => c.name === "fork")?.args) return this.fire("send", { text: `/fork ${rest}`, mode: "auto" }, cx);
      return this.openForkPicker(cx);
    }
    if (name === "transcript") return this.showTranscript(cx);
    if (name === "gallery") {
      const arg = rest.trim().toLowerCase();
      if (!arg) return this.toggleGallery(cx);
      if (arg === "on" || arg === "open" || arg === "show") return this.openGallery(cx);
      if (arg === "off" || arg === "close" || arg === "hide") return this.closeGallery(cx);
      if (IMAGE_GALLERY_MODES.includes(arg)) return this.setImageGalleryMode(arg, cx);
      return this.flash("Usage: /gallery [on|off|auto|manual]", cx);
    }
    if (name === "btw") return this.openBtw(rest, cx);
    if (REPLY_STYLES.some(r => r.value === name)) return this.setReplyStyle(name, cx);
    if (name === "copy") {
      const last = [...this.store.items].reverse().find((it) => it.kind === "assistant" && it.text?.trim());
      const text = last ? assistantCopyText(last) : this.store.lastAssistantText();
      if (text) {
        cx.write_to_clipboard(text);
        this.copied = text.length;
        this.flash("Copied the last answer", cx);
      } else this.flash("Nothing to copy yet", cx);
      return;
    }
    // The rest of the client built-ins come from the host, per provider (protocol
    // "Built-in commands per provider"): one with `argv` is a terminal utility
    // (/login, /settings…) run as it is; any other is a hand-off to the agent's
    // own TUI on this session (/tui, and /tree, /export… where the agent lists them).
    const cmd = this.store.state.commands.find((c) => c.name === name && c.handler === "client");
    if (cmd?.argv?.length) return this.startHandoff("utility", name, cx, cmd.argv, cmd.input);
    if (cmd || name === "tui") return this.startHandoff("session", name, cx, null, cmd?.input);
    this.fire("send", { text: `/${name}${rest ? " " + rest : ""}`, mode: "auto" }, cx);
  }

  /** Opens (or reuses) the split-right `/btw` side-chat pane and optionally asks `question` immediately. */
  openBtw(question, cx) {
    if (this.sharedChat) return this.flash("/btw isn't available in shared guest chats", cx);
    const q = String(question ?? "").trim();
    const existing = findLiveBtwPane(shared(BTW_PANES_SHARED), this.chat, panes());
    if (q) {
      cx.spawn(async (cx) => {
        try {
          await this.req("btw_ask", { question: q }, cx);
        } catch (e) {
          this.flash(`/btw: ${message(e)}`, cx);
        }
        cx.notify();
      });
    }
    if (existing) {
      this.knownBtwPane = existing.pane;
      this.btwPaneGoneAt = 0;
      run("pane.focus", { pane: existing.pane });
      this.debug.mark();
      cx.notify();
      return;
    }
    // A pane split a moment ago hasn't published itself yet (it looks up its own pane first): a second /btw must
    // not split another. Its question, if it had one, was asked above and shows in that pane.
    if (btwSplitPending(this.btwPanePending)) {
      cx.notify();
      return;
    }
    const me = this.resolvePane() ?? this.myPane();
    if (!me || this.peekMode) {
      if (!q) this.flash("Open this chat in a tab to split a /btw pane", cx);
      return;
    }
    const btwId = `btw-${randomBytes(4).toString("hex")}`;
    this.btwPanePending = { btwId, at: Date.now() };
    // The pane that was here is replaced, not closed: the late "it closed" check below must not discard what the
    // new pane is about to show (a question asked again right after closing the old pane).
    this.knownBtwPane = null;
    this.btwPaneGoneAt = 0;
    run("pane.split", {
      direction: "right",
      pane: me.pane,
      mod: MOD,
      props: {
        btw: {
          id: btwId,
          parentChat: this.chat,
          parentPane: me.pane,
          parentName: this.displayName(),
          provider: this.providerId(),
          providerName: this.providerName(),
          cwd: this.cwd ?? this.store.state.cwd ?? null,
          machine: this.place ? machineOf(this.place.pane) : null,
          composeNew: !q && !(this.store.state.btw?.threads?.length),
        },
      },
    });
    this.debug.mark();
    cx.notify();
  }

  /** Picks up a quote sent from the split-right `/btw` pane and appends it into the main composer. */
  consumeBtwQuote(cx) {
    if (this.isSharedReadOnly()) return false;
    const q = /** @type {{ id?: string, chat?: string, text?: string, at?: number } | null} */ (shared(BTW_QUOTE_SHARED));
    if (!q) return false;
    // A quote nobody picked up (its chat closed, or showed its terminal face): dropped, by whichever chat sees it,
    // so it can't land in a composer minutes later.
    if (btwQuoteStale(q, Date.now())) {
      setShared(BTW_QUOTE_SHARED, null);
      return false;
    }
    if (q.chat !== this.chat || !q.id || q.id === this.lastBtwQuoteId) return false;
    this.lastBtwQuoteId = q.id;
    setShared(BTW_QUOTE_SHARED, null);
    const body = String(q.text ?? "").trim();
    if (!body) return false;
    if (this.picker) this.picker = null;
    this.composer.set(appendQuoteToDraft(this.composer.value, body));
    this.composer.focus();
    this.flash("Quoted /btw into composer", cx);
    return true;
  }

  /** Guarantees ephemeral `/btw` cleanup if the split-right pane is closed via Herdr's pane-close key. */
  checkBtwPaneClosed(cx) {
    const live = findLiveBtwPane(shared(BTW_PANES_SHARED), this.chat, this._snapPanes());
    if (live) {
      this.knownBtwPane = live.pane;
      this.btwPaneGoneAt = 0;
      this.btwPanePending = null;
      return false;
    }
    if (!this.knownBtwPane) return false;
    // If the pane still exists in `panes()` (e.g. mid mod hot-reload), keep waiting.
    if (this._snapPanes().some((p) => p.pane === this.knownBtwPane)) {
      this.btwPaneGoneAt = 0;
      return false;
    }
    if (!this.btwPaneGoneAt) {
      this.btwPaneGoneAt = Date.now();
      return false;
    }
    if (Date.now() - this.btwPaneGoneAt < 1500) return false;
    this.knownBtwPane = null;
    this.btwPaneGoneAt = 0;
    if (this.conn.status === "connected" && this.store.state.btw?.threads?.length) {
      this.req("btw_pane_closed", {}, cx).catch(() => {});
      return true;
    }
    return false;
  }

  pasteImage(cx, { silentIfEmpty = false } = {}) {
    if (this.sharedChat) return this.flash("Sending images from a shared chat isn't enabled yet", cx);
    // A host on another machine would read that machine's clipboard: this computer's goes there instead.
    if (this.remoteMachine()) return this.pasteImageThere(cx, { silentIfEmpty });
    this.fire("clipboard_image", {}, cx, (d, cx) => {
      if (d?.path) {
        this.composer.addChip(d.path, { size: d.size ?? null });
        if (this.lastPaste) this.lastPaste = { ...this.lastPaste, outcome: "image" };
      } else {
        if (this.lastPaste) this.lastPaste = { ...this.lastPaste, outcome: "no-image" };
        if (!silentIfEmpty) this.flash("The clipboard has no image", cx);
      }
      this.debug.mark();
    });
  }

  // This computer's clipboard image for a host on another machine: saved here by this computer's
  // own host program (`clipboard-image`), sent beside the host there, then made the chat's copy.
  pasteImageThere(cx, { silentIfEmpty = false } = {}) {
    cx.spawn(async (cx) => {
      try {
        const cfg = await readConfig();
        if (!cfg.host) throw new Error("herdr-chat's host isn't installed on this computer: an image can't be pasted from here");
        const dir = `${appHome().replace(/\/+$/, "")}/data/herdr-chat/outgoing`;
        await fs.mkdir(dir, { recursive: true });
        const file = `${dir}/${this.chat}-${Date.now()}-paste.png`;
        const r = await exec("/usr/bin/env", [...(cfg.node ? [`HERDR_CHAT_NODE=${cfg.node}`] : []), cfg.host, "clipboard-image", "--out", file]);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().replace(/^herdr-chat-host: /, "") || "couldn't read the clipboard");
        if (!JSON.parse(r.stdout || "{}")?.path) {
          if (this.lastPaste) this.lastPaste = { ...this.lastPaste, outcome: "no-image" };
          if (!silentIfEmpty) this.flash("The clipboard has no image", cx);
          this.debug.mark();
          return;
        }
        try {
          const there = await this.putForHost(file);
          const d = await this.req("attach_image", { path: there }, cx);
          this.composer.addChip(d.path, { size: d.size ?? null });
          if (this.lastPaste) this.lastPaste = { ...this.lastPaste, outcome: "image" };
        } finally {
          fs.unlink(file).catch(() => {});
        }
      } catch (e) {
        this.flash(message(e), cx);
      }
      this.debug.mark();
      cx.notify();
    });
  }

  attachmentsPolicy() {
    const live = shared(ATTACHMENTS_POLICY_SHARED);
    return normalizeAttachmentsPolicy(live !== undefined ? live : this.attachmentsPolicyFile);
  }

  uploadFiles(cx, { forceMode = null } = {}) {
    if (this.pickingFiles) return;
    this.pickingFiles = true;
    cx.spawn(async (cx) => {
      try {
        const paths = await pickFiles(herdr.pickFiles, {
          prompt: forceMode ? "Select documents or images to convert to Markdown" : "Upload files",
          multiple: true,
        });
        if (paths.length) this.drop(paths, cx, { forceMode });
        else this.composer.focus();
      } catch (e) {
        this.flash(message(e), cx);
      } finally {
        this.pickingFiles = false;
        this.debug.mark();
        cx.notify();
      }
    });
  }

  drop(paths, cx, { forceMode = null } = {}) {
    if (this.sharedChat) return this.flash("Uploading files from a shared chat isn't enabled yet", cx);
    for (const raw of paths) {
      const p = String(raw ?? "").trim();
      if (!p) continue;
      if (IMAGE.test(p) && !forceMode) {
        this.attachImage(this.composer.addChip(p, { pending: true }), cx);
        continue;
      }
      if (this.composer.chips.some((c) => c.kind === "file" && (c.sourcePath === p || c.rawPath === p || c.path === p))) continue;
      this.attachFile(this.composer.addChip(p, { kind: "file", pending: true }), cx, { forceMode });
    }
    this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  // A picked or dropped non-image file: on another machine it goes there first (`hc put`) and is
  // copied into the chat's attachments folder; locally it stays in place after checking it exists.
  // Convertible documents (PDFs, Office docs, or images picked via "Upload & convert") are probed
  // and optionally prepared via MarkItDown OCR while keeping a 1-click toggle back to RAW binary.
  attachFile(chip, cx, { forceMode = null } = {}) {
    cx.spawn(async (cx) => {
      const remote = Boolean(this.remoteMachine());
      let from = chip.path;
      let attached = false;
      try {
        const audio = this.caps()?.audio === true && /\.(?:mp3|wav)$/i.test(chip.path);
        if (remote) from = await this.putForHost(chip.path, "file");
        const d = await this.req("attach_file", { path: from, ...(remote || audio ? { copy: true } : {}) }, cx);
        if (this.composer.chips.includes(chip)) {
          const resolved = d.path ?? from;
          Object.assign(chip, { path: resolved, rawPath: resolved, label: d.name ?? chip.label, isDir: Boolean(d.isDir) });
          if (audio) Object.assign(chip, { audio: true, label: `Audio · ${chip.label}` });
          attached = !chip.isDir;
        } else if ((remote || audio) && d.path) {
          this.req("detach_file", { path: d.path }).catch(() => {});
        }
      } catch (e) {
        if (/^Unknown op/.test(message(e))) {
          if (this.composer.chips.includes(chip)) {
            chip.path = from;
            chip.rawPath = from;
            attached = true;
          }
        } else {
          const i = this.composer.chips.indexOf(chip);
          if (i >= 0) {
            this.composer.removeChip(i);
            this.flash(message(e), cx);
          }
        }
      }
      chip.pending = false;
      if (attached && this.composer.chips.includes(chip)) {
        const target = chip.rawPath || chip.path;
        if (isConvertibleDocPath(target) || (forceMode && isImagePath(target))) {
          chip.convertible = true;
          chip.docId = `doc-${++this.docSeq}`;
          chip.docMode = "raw";
          this.probeAndInitDocChip(chip, forceMode, cx);
        }
      }
      this.debug.mark();
      cx.notify();
    });
  }

  probeAndInitDocChip(chip, forceMode, cx) {
    chip.probing = true;
    const agent = this.store.state.provider || this.provider || DEFAULT_PROVIDER;
    cx.spawn(async (cx) => {
      let probe = null;
      try {
        const res = await this.req("probe_file", { path: chip.rawPath || chip.path, agent }, cx);
        if (res?.ok) probe = res;
      } catch {
        // Older host without probe_file: stay silently in RAW mode unless explicitly requested
      }
      if (!this.composer.chips.includes(chip)) return;
      chip.probing = false;
      chip.probe = probe;
      const policy = this.attachmentsPolicy();
      const targetMode = forceMode
        ? (isImagePath(chip.rawPath || chip.path) ? "ocr" : forceMode === "auto" ? (probe?.pdfType === "scanned" || probe?.pdfType === "mixed" ? "ocr" : "auto") : forceMode)
        : recommendFileMode({ path: chip.rawPath || chip.path, agent, probe, policy });
      if (targetMode && targetMode !== "raw" && (probe?.available !== false || forceMode)) {
        this.prepareDocChip(chip, targetMode, cx);
      } else {
        chip.docMode = "raw";
        this.debug.mark();
        cx.notify();
      }
    });
  }

  prepareDocChip(chip, requestedMode, cx, { allowWake = false } = {}) {
    if (!this.composer.chips.includes(chip)) return;
    const prevJob = chip.docJobId;
    if (prevJob) this.req("cancel_prepare", { jobId: prevJob }).catch(() => {});
    const jobId = `doc-${this.uid}-${++this.docSeq}`;
    const apiMode = requestedMode === "markdown" ? "markitdown" : requestedMode;
    chip.docJobId = jobId;
    chip.converting = true;
    chip.docStage = "probing";
    chip.docPage = null;
    chip.docTotal = chip.probe?.pages ?? null;
    chip.docError = null;
    chip.docErrorCode = null;
    this.debug.mark();
    cx.notify();

    const agent = this.store.state.provider || this.provider || DEFAULT_PROVIDER;
    const pausedPolicy = this.attachmentsPolicy().autoOcrWhenPaused;
    cx.spawn(async (cx) => {
      try {
        const res = await this.req("prepare_file", {
          path: chip.rawPath || chip.path,
          mode: apiMode,
          jobId,
          agent,
          pausedPolicy,
          allowWake,
        }, cx);
        if (!this.composer.chips.includes(chip) || chip.docJobId !== jobId) {
          if (res?.ok && res.path) this.req("detach_file", { path: res.path }).catch(() => {});
          return;
        }
        chip.converting = false;
        chip.docJobId = null;
        chip.docStage = null;
        if (res?.ok && res.path) {
          if (chip.preparedPath && chip.preparedPath !== res.path) {
            this.req("detach_file", { path: chip.preparedPath }).catch(() => {});
          }
          chip.preparedPath = res.path;
          chip.docMode = res.effectiveMode || (requestedMode === "ocr" ? "ocr" : "markdown");
          chip.lastPreparedMode = chip.docMode;
          chip.docEngine = res.engine ?? null;
          chip.docOcrPages = res.ocrPages ?? 0;
          chip.docChars = res.chars ?? null;
          chip.docTruncated = Boolean(res.truncated);
          chip.docPreviewSnippet = typeof res.preview === "string" ? res.preview : null;
          chip.docError = null;
          chip.docErrorCode = null;
          if (this.docPreviewId === chip.docId) this.loadDocPreviewBody(chip, cx);
        } else {
          chip.docError = res?.error || "Document conversion failed";
          chip.docErrorCode = res?.code || "convert_failed";
          chip.docMode = "raw";
        }
      } catch (e) {
        if (!this.composer.chips.includes(chip) || chip.docJobId !== jobId) return;
        chip.converting = false;
        chip.docJobId = null;
        chip.docStage = null;
        chip.docError = message(e);
        chip.docErrorCode = "convert_failed";
        chip.docMode = "raw";
      }
      this.debug.mark();
      cx.notify();
    });
  }

  findDocChip(docId) {
    return this.composer.chips.find((ch) => ch.kind === "file" && ch.docId === docId) ?? null;
  }

  toggleDocMode(docId, cx) {
    const ch = this.findDocChip(docId);
    if (!ch) return;
    if (ch.converting || ch.probing) {
      if (ch.docJobId) this.req("cancel_prepare", { jobId: ch.docJobId }).catch(() => {});
      ch.converting = false;
      ch.probing = false;
      ch.docJobId = null;
      ch.docStage = null;
      ch.docMode = "raw";
      ch.docError = null;
      ch.docErrorCode = null;
      this.flash(`Switched ${ch.label} to RAW binary`, cx);
      this.debug.mark();
      cx.notify();
      return;
    }
    const next = nextToggleMode(ch);
    if (next === "raw") {
      ch.docMode = "raw";
      ch.docError = null;
      ch.docErrorCode = null;
      this.debug.mark();
      cx.notify();
      return;
    }
    if (ch.preparedPath && !ch.docError && ch.lastPreparedMode) {
      ch.docMode = ch.lastPreparedMode;
      this.debug.mark();
      cx.notify();
      return;
    }
    this.prepareDocChip(ch, next, cx);
  }

  loadDocPreviewBody(ch, cx) {
    if (!ch?.preparedPath) {
      this.docPreviewBody = null;
      this.docPreviewLoading = false;
      return;
    }
    this.docPreviewLoading = true;
    const targetId = ch.docId;
    const targetPath = ch.preparedPath;
    cx.spawn(async (cx) => {
      try {
        const res = await this.req("preview_attachment", { path: targetPath }, cx);
        if (this.docPreviewId !== targetId) return;
        this.docPreviewBody = { text: String(res?.text ?? ""), truncated: Boolean(res?.truncated) };
      } catch {
        if (this.docPreviewId !== targetId) return;
        this.docPreviewBody = ch.docPreviewSnippet ? { text: ch.docPreviewSnippet, truncated: true } : null;
      } finally {
        if (this.docPreviewId === targetId) this.docPreviewLoading = false;
        cx.notify();
      }
    });
  }

  openDocPreview(docId, cx) {
    const ch = this.findDocChip(docId);
    if (!ch) return;
    this.docPreviewId = docId;
    this.docPreviewBody = ch.docPreviewSnippet ? { text: ch.docPreviewSnippet, truncated: false } : null;
    this.composer.menu = null;
    this.docPreviewFocus?.focus();
    if (ch.preparedPath) this.loadDocPreviewBody(ch, cx);
    this.debug.mark();
    cx.notify();
  }

  closeDocPreview(cx) {
    if (!this.docPreviewId) return;
    this.docPreviewId = null;
    this.docPreviewBody = null;
    this.docPreviewLoading = false;
    this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  removeDocChip(docId, cx) {
    const idx = this.composer.chips.findIndex((ch) => ch.kind === "file" && ch.docId === docId);
    if (idx < 0) return;
    if (this.docPreviewId === docId) {
      this.docPreviewId = null;
      this.docPreviewBody = null;
    }
    this.composer.removeChip(idx, cx);
    this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  docPreviewModal(t) {
    if (!this.docPreviewId) return null;
    const ch = this.findDocChip(this.docPreviewId);
    if (!ch) {
      this.docPreviewId = null;
      return null;
    }
    const badge = docChipBadge(ch);
    const copied = this.copiedAt.has("doc-preview");
    const previewText = this.docPreviewBody?.text ?? ch.docPreviewSnippet ?? "";
    const allLines = previewText ? previewText.split("\n") : [];
    const MAX_LINES = 500;
    const shownLines = allLines.slice(0, MAX_LINES);
    const hiddenLines = Math.max(0, allLines.length - shownLines.length);

    const modeBtn = (id, label, active, onClick) => h_flex().id(id).h(26).px(9).gap(5).items_center().rounded(6).cursor_pointer().text_size(11.5).font_medium()
      .border_1().border_color(active ? t.accent : t.border)
      .bg(active ? alpha(t.accent, 0.16) : t.raised)
      .text_color(active ? t.accent : t.foreground)
      .hover((s) => s.bg(active ? alpha(t.accent, 0.22) : t.hover))
      .on_click(onClick)
      .child(label);

    const footerBtn = (id, label, { primary = false, danger = false, ic = null, onClick } = {}) =>
      h_flex().id(id).h(28).px(10).gap(6).items_center().rounded(6).cursor_pointer().text_size(12).font_medium()
        .bg(primary ? t.solid : danger ? alpha(t.ansi1, 0.12) : t.raised)
        .text_color(primary ? t.solid_foreground : danger ? t.ansi1 : t.foreground)
        .border_1().border_color(primary ? alpha(t.solid, 0) : danger ? alpha(t.ansi1, 0.3) : t.border)
        .hover((s) => s.opacity(0.86))
        .on_click(onClick)
        .when(Boolean(ic), (e) => e.child(icon(ic, 12)))
        .child(label);

    const metaParts = [];
    if (typeof ch.probe?.pages === "number") metaParts.push(`${ch.probe.pages}p`);
    if (ch.probe?.pdfType && ch.probe.pdfType !== "unknown") metaParts.push(ch.probe.pdfType);
    if (ch.docEngine && ch.docMode !== "raw") metaParts.push(ch.docEngine);
    if (ch.docChars && ch.docMode !== "raw") metaParts.push(`${formatCount(ch.docChars)} chars`);

    let bodyEl;
    if (ch.converting) {
      bodyEl = v_flex().flex_1().min_h(160).items_center().justify_center().gap(10).bg(t.background).px(20).py(24)
        .child(spinner(18, t.accent))
        .child(div().text_size(13).text_color(t.foreground).child(
          ch.docStage === "waking"
            ? "Waking Local AI (Basalt)…"
            : ch.docPage && ch.docTotal
              ? `Running OCR on page ${ch.docPage} of ${ch.docTotal}…`
              : "Preparing Markdown with MarkItDown…",
        ))
        .child(div().text_size(11.5).text_color(t.dim).child("Click Binary (RAW) above at any time to cancel and send the original file directly."));
    } else if (ch.docMode === "raw") {
      bodyEl = v_flex().flex_1().min_h(140).gap(8).bg(t.background).px(16).py(16)
        .child(div().text_size(13).font_medium().text_color(t.foreground).child("Sending original binary file directly"))
        .child(div().text_size(12).text_color(t.muted).child(ch.rawPath || ch.path))
        .child(div().text_size(11.5).text_color(t.dim).child("Switch to MarkItDown (MD), Basalt OCR, or CPU Tesseract above to convert this document into clean Markdown before sending."));
    } else if (this.docPreviewLoading && !previewText) {
      bodyEl = v_flex().flex_1().min_h(140).items_center().justify_center().bg(t.background).child(spinner(16, t.muted));
    } else {
      bodyEl = v_flex().id("doc-preview-body").flex_1().min_h(140).max_h(420).overflow_y_scrollbar().overflow_x_scroll()
        .px(14).py(12).bg(t.background).font_family(monoFont()).text_size(12.5).line_height("19px").text_color(t.foreground)
        .children(shownLines.map((line) => div().flex_none().whitespace_nowrap().child(line || " ")))
        .when(hiddenLines > 0 || Boolean(this.docPreviewBody?.truncated), (e) =>
          e.child(div().pt(8).text_size(11.5).text_color(t.dim).child(hiddenLines > 0 ? `… ${formatCount(hiddenLines)} more lines` : "… preview truncated at 128 KiB")));
    }

    return div().id("doc-preview-backdrop").absolute().top(0).bottom(0).left(0).right(0)
      .bg(alpha("#000000", 0.55)).flex().items_center().justify_center().p(24)
      .on_click((_e, cx) => this.closeDocPreview(cx))
      .child(v_flex().id("doc-preview-dialog").w_full().max_w(760).max_h("84%").rounded(12).overflow_hidden()
        .border_1().border_color(t.border).bg(t.popover).shadow_md()
        .track_focus(this.docPreviewFocus)
        .on_click((_e, cx) => cx.stop_propagation())
        .on_key_down((e, cx) => {
          if (e.key === "escape") {
            cx.stop_propagation();
            this.closeDocPreview(cx);
            return;
          }
          markTypingShielded(e);
        })
        .child(h_flex().h(42).px(14).gap(8).items_center().border_b_1().border_color(t.border).bg(t.surface)
          .child(icon("file-text", 14).text_color(t.accent))
          .child(div().font_semibold().text_size(13).text_color(t.foreground).truncate().child(ch.label))
          .when(metaParts.length > 0, (e) => e.child(div().text_size(11.5).text_color(t.dim).child(`· ${metaParts.join(" · ")}`)))
          .when(Boolean(badge), (e) => e.child(div().px(5).py(1).rounded(4).text_size(10.5).bg(alpha(t.accent, 0.14)).text_color(t.accent).child(badge.label)))
          .child(div().flex_1())
          .child(h_flex().id("doc-preview-close").w(26).h(26).items_center().justify_center().rounded(6).cursor_pointer()
            .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Close (Esc)")
            .on_click((_e, cx) => this.closeDocPreview(cx)).child(icon("x", 13))))
        .child(h_flex().px(14).py(8).gap(6).flex_wrap().items_center().border_b_1().border_color(t.border).bg(t.surface)
          .child(modeBtn("doc-mode-raw", "Binary (RAW)", !ch.converting && ch.docMode === "raw", (_e, cx) => {
            if (ch.docJobId) this.req("cancel_prepare", { jobId: ch.docJobId }).catch(() => {});
            ch.converting = false; ch.docJobId = null; ch.docMode = "raw"; ch.docError = null; ch.docErrorCode = null;
            this.debug.mark(); cx.notify();
          }))
          .child(modeBtn("doc-mode-md", "MarkItDown (MD)", !ch.converting && ch.docMode === "markdown", (_e, cx) => this.prepareDocChip(ch, "markitdown", cx)))
          .child(modeBtn("doc-mode-ocr", "Basalt OCR", !ch.converting && ch.docMode === "ocr", (_e, cx) => this.prepareDocChip(ch, "ocr", cx)))
          .child(modeBtn("doc-mode-tess", "CPU Tesseract", !ch.converting && ch.docMode === "tesseract", (_e, cx) => this.prepareDocChip(ch, "tesseract", cx)))
          .when(ch.docErrorCode === "local_ai_paused", (e) => e.child(modeBtn("doc-mode-wake", "Wake AI & OCR", false, (_e, cx) => this.prepareDocChip(ch, "ocr", cx, { allowWake: true })))))
        .when(Boolean(ch.docError), (e) => e.child(
          h_flex().px(14).py(8).gap(8).items_center().border_b_1().border_color(alpha(t.ansi1, 0.35)).bg(alpha(t.ansi1, 0.1)).text_size(12).text_color(t.ansi1)
            .child(icon("alert", 13)).child(div().flex_1().min_w(0).child(ch.docError)),
        ))
        .child(bodyEl)
        .child(h_flex().px(14).py(10).gap(8).items_center().border_t_1().border_color(t.border).bg(t.surface)
          .when(Boolean(previewText && ch.docMode !== "raw"), (e) => e.child(footerBtn("doc-preview-copy", copied ? "Copied" : "Copy Markdown", { ic: copied ? "check" : "copy", onClick: (_e, cx) => this.copy("doc-preview", previewText, cx) })))
          .child(div().flex_1())
          .child(footerBtn("doc-preview-remove", "Remove", { danger: true, ic: "x", onClick: (_e, cx) => this.removeDocChip(ch.docId, cx) }))
          .child(footerBtn("doc-preview-done", "Close", { primary: true, onClick: (_e, cx) => this.closeDocPreview(cx) }))));
  }

  // A dropped image's chip holds the dropped file until the host has made the chat's copy
  // (attach_image), which the chip can show: a send in between carries the file itself, and a copy
  // the chip no longer holds goes again. A file the host refuses leaves with its reason. An older
  // host has no attach_image: the chip keeps the file.
  attachImage(chip, cx) {
    cx.spawn(async (cx) => {
      try {
        // A host on another machine can't read this computer's file: it goes there first.
        const from = this.remoteMachine() ? await this.putForHost(chip.path) : chip.path;
        const { path, size } = await this.req("attach_image", { path: from }, cx);
        if (this.composer.chips.includes(chip)) Object.assign(chip, { path, size: size ?? null });
        else this.req("detach_image", { path }).catch(() => {});
      } catch (e) {
        const i = this.composer.chips.indexOf(chip);
        if (i >= 0 && !/^Unknown op/.test(message(e))) {
          this.composer.removeChip(i);
          this.flash(message(e), cx);
        }
      }
      chip.pending = false;
      this.debug.mark();
      cx.notify();
    });
  }

  // ---- collapsed large pastes (paste.js) ----------------------------------------

  collapsePaste(rawText, cx) {
    const existing = findMatchingPasteChip(this.composer.pasteChips(), rawText);
    if (existing) {
      this.unpackPaste(existing.id, cx);
      return;
    }
    const chip = createPastedChip(rawText, ++this.pasteSeq);
    this.composer.chips.push(chip);
    this.rebalancePastes(cx);
    this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  rebalancePastes(cx) {
    const pastes = this.composer.pasteChips();
    if (!pastes.length) return;
    const { toUpload, toDetach } = rebalancePasteModes(this.composer.value, pastes);
    for (const ch of toDetach) {
      const p = ch.path;
      ch.path = null;
      ch.sizeBytes = null;
      if (p) this.req("detach_file", { path: p }).catch(() => {});
    }
    for (const ch of toUpload) this.uploadPasteText(ch, cx);
  }

  uploadPasteText(chip, cx) {
    if (chip.pending) return;
    chip.pending = true;
    chip.error = null;
    cx.spawn(async (cx) => {
      try {
        const d = await this.req("attach_text", { text: chip.text, name: chip.fileName }, cx);
        if (this.composer.chips.includes(chip) && chip.mode === "file") {
          Object.assign(chip, { path: d.path, fileName: d.name ?? chip.fileName, sizeBytes: d.sizeBytes ?? null, error: null });
        } else if (d?.path) {
          this.req("detach_file", { path: d.path }).catch(() => {});
        }
      } catch (e) {
        const err = message(e);
        if (this.composer.chips.includes(chip)) {
          chip.error = /^Unknown op/.test(err) ? "Restart the chat host to attach large pastes as .txt files" : err;
          this.flash(chip.error, cx);
        }
      } finally {
        chip.pending = false;
        this.debug.mark();
        cx.notify();
      }
    });
  }

  handleRemoveChip(ch, cx) {
    if (ch.kind === "paste") {
      if (this.pastePreviewId === ch.id) {
        this.pastePreviewId = null;
        this.composer.focus();
      }
      if (ch.path) this.req("detach_file", { path: ch.path }).catch(() => {});
      if (cx) this.rebalancePastes(cx);
      return;
    }
    if (ch.kind === "file") {
      if (ch.docJobId) this.req("cancel_prepare", { jobId: ch.docJobId }).catch(() => {});
      if (this.docPreviewId && this.docPreviewId === ch.docId) {
        this.docPreviewId = null;
        this.docPreviewBody = null;
        this.composer.focus();
      }
      if (ch.preparedPath) this.req("detach_file", { path: ch.preparedPath }).catch(() => {});
      if (ch.rawPath || ch.path) this.req("detach_file", { path: ch.rawPath || ch.path }).catch(() => {});
      return;
    }
    this.req("detach_image", { path: ch.path }).catch(() => {});
  }

  findPasteChip(id) {
    return this.composer.chips.find((ch) => ch.kind === "paste" && ch.id === id) ?? null;
  }

  openPastePreview(id, cx) {
    if (!this.findPasteChip(id)) return;
    this.pastePreviewId = id;
    this.composer.menu = null;
    this.pastePreviewFocus?.focus();
    this.debug.mark();
    cx.notify();
  }

  closePastePreview(cx) {
    if (!this.pastePreviewId) return;
    this.pastePreviewId = null;
    this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  unpackPaste(id, cx) {
    const idx = this.composer.chips.findIndex((ch) => ch.kind === "paste" && ch.id === id);
    if (idx < 0) return;
    const ch = this.composer.chips[idx];
    if (!canUnpackInline(ch, this.composer.value.length, this.composer.selectedLength())) {
      return this.flash(ch.hasControlChars ? "Contains terminal control characters: keep as .txt attachment" : "Too large to unpack inline: keep as .txt attachment", cx);
    }
    this.composer.insertInline(ch.text);
    this.composer.removeChip(idx, cx);
    this.pastePreviewId = null;
    this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  retryPasteUpload(id, cx) {
    const ch = this.findPasteChip(id);
    if (!ch || ch.mode !== "file") return;
    ch.error = null;
    this.uploadPasteText(ch, cx);
    this.debug.mark();
    cx.notify();
  }

  removePasteChip(id, cx) {
    const idx = this.composer.chips.findIndex((ch) => ch.kind === "paste" && ch.id === id);
    if (idx < 0) return;
    this.composer.removeChip(idx, cx);
    this.debug.mark();
    cx.notify();
  }

  pastePreviewModal(t) {
    if (!this.pastePreviewId) return null;
    const ch = this.findPasteChip(this.pastePreviewId);
    if (!ch) {
      this.pastePreviewId = null;
      return null;
    }
    const MAX_PREVIEW_LINES = 2000;
    const allLines = ch.text.split("\n");
    const shownLines = allLines.slice(0, MAX_PREVIEW_LINES);
    const hiddenLines = allLines.length - shownLines.length;
    const canEdit = canUnpackInline(ch, this.composer.value.length, this.composer.selectedLength());
    const copied = this.copiedAt.has("paste-preview");
    const btn = (id, label, { primary = false, danger = false, ic = null, onClick } = {}) => h_flex().id(id).h(28).px(10).gap(6).items_center().rounded(7).cursor_pointer()
      .border_1().border_color(primary ? t.solid : danger ? alpha(t.ansi1, 0.45) : t.input)
      .bg(primary ? t.solid : danger ? alpha(t.ansi1, 0.12) : t.raised)
      .text_color(primary ? t.solid_foreground : danger ? t.ansi1 : t.foreground)
      .text_size(12).font_medium().hover((s) => s.opacity(0.86))
      .on_click(onClick)
      .when(Boolean(ic), (e) => e.child(icon(ic, 12)))
      .child(label);

    let note = null;
    if (ch.error) {
      const errText = String(ch.error);
      note = h_flex().px(14).py(8).gap(8).items_start().border_b_1().border_color(alpha(t.ansi1, 0.35)).bg(alpha(t.ansi1, 0.1)).text_size(12).line_height("18px")
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.openMessageMenu({ it: null, text: errText }); })
        .child(div().flex_none().pt(2).child(icon("alert", 13).text_color(t.ansi1)))
        .child(div().flex_1().min_w(0).cursor_text().child(selectablePlain(`paste-err-${ch.id}`, errText, {
          onSelect: (vid, sel, meta, cx) => this.onTextSelection(vid, sel, meta, cx),
        })))
        .child(div().flex_none().child(copyButton(`paste-err:${ch.id}`, errText, { t, copy: (id, txt, cx) => this.copy(id, txt, cx), copied: (id) => this.copiedAt.has(id) }, { size: 11.5, tip: "Copy error" })));
    } else if (ch.hasControlChars) {
      note = h_flex().px(14).py(7).gap(8).items_center().border_b_1().border_color(t.border).bg(t.surface).text_size(11.5).text_color(t.muted)
        .child(icon("info", 12).text_color(t.accent)).child("Contains terminal control characters — will be sent as a .txt file attachment.");
    } else if (ch.mode === "file") {
      note = h_flex().px(14).py(7).gap(8).items_center().border_b_1().border_color(t.border).bg(t.surface).text_size(11.5).text_color(t.muted)
        .child(icon("info", 12).text_color(t.accent)).child(ch.pending ? "Saving as a .txt file attachment…" : "Exceeds inline size limit — will be sent as a .txt file attachment.");
    }

    return div().id("paste-preview-backdrop").absolute().top(0).bottom(0).left(0).right(0)
      .bg(alpha("#000000", 0.55)).flex().items_center().justify_center().p(24)
      .on_click((_e, cx) => this.closePastePreview(cx))
      .child(v_flex().id("paste-preview-dialog").w_full().max_w(740).max_h("82%").rounded(12).overflow_hidden()
        .border_1().border_color(t.border).bg(t.popover).shadow_md()
        .track_focus(this.pastePreviewFocus)
        .on_click((_e, cx) => cx.stop_propagation())
        .on_key_down((e, cx) => {
          if (e.key === "escape") {
            cx.stop_propagation();
            this.closePastePreview(cx);
            return;
          }
          markTypingShielded(e);
        })
        .child(h_flex().h(42).px(14).gap(8).items_center().border_b_1().border_color(t.border).bg(t.surface)
          .child(icon("file-text", 14).text_color(t.accent))
          .child(div().font_semibold().text_size(13).text_color(t.foreground).child(pasteChipTitle(ch)))
          .child(div().text_size(11.5).text_color(t.dim).child(`· ${formatCount(ch.charCount)} chars`))
          .when(ch.mode === "file", (e) => e.child(div().px(5).py(1).rounded(4).text_size(10.5).bg(alpha(t.accent, 0.14)).text_color(t.accent).child(".txt")))
          .child(div().flex_1())
          .child(h_flex().id("paste-preview-close").w(26).h(26).items_center().justify_center().rounded(6).cursor_pointer()
            .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Close (Esc)")
            .on_click((_e, cx) => this.closePastePreview(cx)).child(icon("x", 13))))
        .when(Boolean(note), (e) => e.child(note))
        .child(v_flex().id("paste-preview-body").flex_1().min_h(120).max_h(440).overflow_y_scrollbar().overflow_x_scroll()
          .px(14).py(12).bg(t.background).font_family(monoFont()).text_size(12.5).line_height("19px").text_color(t.foreground)
          .children(shownLines.map((line) => div().flex_none().whitespace_nowrap().child(line || " ")))
          .when(hiddenLines > 0, (e) => e.child(div().pt(8).text_size(11.5).text_color(t.dim).child(`… ${formatCount(hiddenLines)} more lines (Copy copies all)`))))
        .child(h_flex().px(14).py(10).gap(8).items_center().border_t_1().border_color(t.border).bg(t.surface)
          .when(canEdit, (e) => e.child(btn("paste-preview-edit", "Edit inline", { ic: "pencil", onClick: (_e, cx) => this.unpackPaste(ch.id, cx) })))
          .child(btn("paste-preview-copy", copied ? "Copied" : "Copy", { ic: copied ? "check" : "copy", onClick: (_e, cx) => this.copy("paste-preview", ch.text, cx) }))
          .when(Boolean(ch.error), (e) => e.child(btn("paste-preview-retry", "Retry upload", { ic: "rotate", onClick: (_e, cx) => this.retryPasteUpload(ch.id, cx) })))
          .child(div().flex_1())
          .child(btn("paste-preview-remove", "Remove", { danger: true, ic: "x", onClick: (_e, cx) => this.removePasteChip(ch.id, cx) }))
          .child(btn("paste-preview-done", "Close", { primary: true, onClick: (_e, cx) => this.closePastePreview(cx) }))));
  }

  // ---- menus and pickers --------------------------------------------------------

  updateMenu(cx) {
    const cancelFilesDebounce = () => {
      if (this.filesDebounceTimer) {
        try { this.filesDebounceTimer.cancel?.(); } catch {}
        this.filesDebounceTimer = null;
      }
    };
    const w = this.composer.wanted();
    if (!w) {
      this.filesToken = (this.filesToken ?? 0) + 1;
      cancelFilesDebounce();
      this.composer.menu = null;
      return;
    }
    const prev = this.composer.menu;
    if (w.kind === "slash") {
      this.filesToken = (this.filesToken ?? 0) + 1;
      cancelFilesDebounce();
      const list = w.skillsOnly ? this.commandList().filter((c) => c.source === "skill") : this.commandList();
      const items = slashItems(list, w.query);
      const same = prev?.kind === "slash" && prev.query === w.query && prev.start === w.start;
      const sel = same ? Math.min(prev.sel, Math.max(0, items.length - 1)) : 0;
      this.composer.menu = items.length ? { kind: "slash", query: w.query, items, sel, start: w.start, skillsOnly: Boolean(w.skillsOnly) } : null;
      return;
    }
    if (prev?.kind === "files" && prev.query === w.query) return;
    const menu = { kind: "files", query: w.query, items: prev?.kind === "files" ? prev.items : [], sel: 0, loading: true };
    this.composer.menu = menu;
    const token = (this.filesToken = (this.filesToken ?? 0) + 1);
    cancelFilesDebounce();
    const runQuery = (c) => {
      if (this.closed || token !== this.filesToken || this.composer.menu !== menu) return;
      c.spawn(async (cx2) => {
        try {
          const d = await this.req("files", { query: w.query, limit: 50 }, cx2);
          if (token !== this.filesToken || this.composer.menu !== menu) return;
          menu.items = d?.files ?? [];
          menu.loading = false;
          if (!menu.items.length) this.composer.menu = null;
        } catch {
          if (this.composer.menu === menu) this.composer.menu = null;
        }
        this.debug.mark();
        cx2.notify();
      });
    };
    if (typeof cx?.timer?.after === "function") {
      this.filesDebounceTimer = cx.timer.after(60, (c) => {
        this.filesDebounceTimer = null;
        runQuery(c ?? cx);
      });
    } else {
      runQuery(cx);
    }
  }

  // The slash commands: the host's (built-ins, then the agent's).
  commandList() {
    return this.store.state.commands ?? [];
  }

  // The shortcut a slash command shares, for the menu: "⇧⌘M" beside /model.
  slashKey(name) {
    const a = { model: "model", thinking: "effort", resume: "resume", tui: "tui" }[name];
    return a ? keyHint(a) : null;
  }

  pickMenu(i, cx, { complete = false } = {}) {
    const m = this.composer.menu;
    const it = m?.items?.[i ?? m.sel];
    if (!it) return;
    if (m.kind === "files") {
      this.composer.insertFile(it);
    } else if (it.source === "skill") { // a pill; the person goes on typing
      this.composer.insertSkill({ command: it.name, name: it.name.replace(/^skill:/, "") });
    } else if (complete || /^</.test(it.args ?? "")) { // required args: complete, let the person type them
      this.composer.set(`/${it.name} `);
      this.composer.menu = null;
    } else {
      this.composer.set(`/${it.name}`);
      this.composer.menu = null;
      this.send(cx);
    }
    // A command that opened a picker, modal, or swarm input (/resume, /thinking, /swarm, /artifact) leaves the keyboard in it.
    if (this.picker) this.picker.focus();
    else if (this.artifacts?.modalOpen) this.artifacts.activeInput()?.focus();
    else if (this.swarm?.activeInput?.()) this.swarm.activeInput().focus();
    else this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  openPicker(picker, cx) {
    // A press outside the picker closed it on the way to the chip that opens it: a toggle, not a reopen.
    if (this.pickerClosed?.kind === picker.kind && Date.now() - this.pickerClosed.at < 350) return;
    this.picker = picker;
    this.composer.menu = null;
    picker.focus();
    this.debug.mark();
    cx.notify();
  }

  closePicker(cx) {
    this.picker = null;
    this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  // A press outside the open menu or picker closes it (the composer keeps its text).
  outside(cx) {
    if (this.picker) {
      this.pickerClosed = { kind: this.picker.kind, at: Date.now() };
      this.closedBy = "outside";
      return this.closePicker(cx);
    }
    if (this.composer.menu) {
      this.composer.menu = null;
      this.closedBy = "outside";
      this.debug.mark();
      cx.notify();
    }
  }

  // The mouse wheel over the open menu or picker: its rows move, the selection stays.
  wheel(dy, cx) {
    const m = this.picker ?? this.composer.menu;
    if (!m) return;
    const moved = this.picker ? this.picker.wheel(dy) : wheelMenu(m, dy, m.items?.length ?? 0);
    this.debug.mark();
    if (moved) cx.notify();
  }

  // The chat-scoped shortcuts (shortcuts.js, KEYS.md). The same actions for
  // every agent; one it can't do says so.
  shortcut(a, cx) {
    this.lastShortcut = { action: a, at: Date.now() };
    this.log(`shortcut ${a}`);
    const caps = this.caps();
    const toggle = (kind, open) => (this.picker?.kind === kind ? this.closePicker(cx) : open());
    switch (a) {
      case "steer": return this.send(cx);
      case "followUp": return this.send(cx, "followUp");
      case "sendNow": return this.queueRow("send-now", null, cx);
      case "model": return toggle("model", () => this.openModelPicker(cx));
      case "effort":
        if (!this.hasThinking()) return this.flash(`${this.providerName()} has no thinking levels for this model`, cx);
        return toggle("thinking", () => this.openThinkingPicker(cx));
      case "cycleEffort": return this.cycleEffort(cx);
      case "mode": return toggle("permission", () => this.openModePicker(cx));
      case "cycleMode": return this.cycleMode(cx);
      case "stop":
        if (!MAC && this.textSelection?.text) return this.copySelectedText(cx);
        if (!this.store.working() && !this.hasRunningBang()) return this.flash("Nothing to stop", cx);
        return this.abort(cx);
      case "tui":
        if (this.view) return this.showFace("terminal", cx);
        if (caps?.tui === false) return this.flash(`${this.providerName()} has no terminal UI to continue in`, cx);
        return this.startHandoff("session", "tui", cx);
      case "flip":
        if (this.view) return this.showFace("terminal", cx);
        if (this.peekMode) return this.closePeek(); // back to the terminal the key opened it from
        return this.flash(`${keyHint("flip") ?? "Ctrl+Shift+J"} flips a Claude Code or Codex terminal and its chat view. This chat runs its own agent: ${keyHint("tui") ?? "/tui"} opens it in a terminal`, cx);
      case "resume": return this.view ? this.viewCommand("resume", cx) : toggle("sessions", () => this.openSessionsPicker(cx));
      case "pageUp":
        this.timeline.page(1);
        if (this.store.hasOlder && this.timeline.top < 300) this.wantOlder({ manual: true });
        break;
      case "pageDown": this.timeline.page(-1); break;
      case "top":
        this.timeline.toTop();
        if (this.store.hasOlder) this.wantOlder({ manual: true });
        break;
      case "latest": this.timeline.toBottom(); break;
      case "find": return this.openFind(cx);
      case "focusComposer":
        if (this.picker) {
          this.picker = null;
          this.composer.focus();
          break;
        }
        if (this.addSelectionToChat(cx)) return;
        this.composer.focus();
        break;
      case "newChat": return this.newChat(cx);
      case "expandInfo": return this.toggleActivity(cx);
      case "toggleGallery": return this.toggleGallery(cx);
      default: this.log(`unknown shortcut ${a}`);
    }
    this.debug.mark();
    cx.notify();
  }

  /** Full mode offers the live drawer alongside the persistent work cards. */
  supportsActivity() {
    return !this.isPlainMode() && this.providerId() !== "claude";
  }

  activityLogEntries() {
    if (!this.supportsActivity()) return [];
    const s = this.store.state;
    const working = this.store.working();
    const entries = visibleActivityEntries(s.activityLog, working);
    // The log drops generic spinner ticks after a real entry. Keep Codex's
    // turn clock visible without marking the last completed tool as running.
    if (working && this.providerId() === "codex" && entries.length && /^Working · /.test(s.activityText ?? "") && entries.at(-1).text !== s.activityText) {
      return [...entries, { kind: "status", text: s.activityText }];
    }
    return entries;
  }

  toggleActivity(cx) {
    if (!this.supportsActivity()) return;
    const entries = this.activityLogEntries();
    if (!this.store.working() && !entries.length) {
      return this.flash("No activity info recorded for this turn", cx);
    }
    this.activityOpen = !this.activityOpen;
    if (this.activityOpen) {
      this._activityPinnedForRecap = Boolean(this._recapVisibleLastFrame && !this.store.working());
      this._activityRestoreOnWork = false;
      this.activityFollow = true;
      this.activityScrollCount = entries.length;
      if (entries.length > 0) this.activityScroll.scroll_to_item(entries.length - 1);
    } else {
      this._activityPinnedForRecap = false;
      this._activityRestoreOnWork = false;
      this.activityPointerDown = false;
      this.activityResize = null;
      this.activityResizeHover = false;
      if (this.textSelection?.itemId === "activity") this.textSelection = null;
    }
    this.debug.mark();
    cx.notify();
  }

  activityLayoutBounds(zoom = appZoom()) {
    const z = zoom > 0 ? zoom : 1;
    const paneH = this.height > 0 ? this.height / z : 0;
    const bottomH = this.bottomH > 0 ? this.bottomH / z : 0;
    const measuredH = this.activityMeasuredH > 0 ? this.activityMeasuredH : 0;
    let otherBottomH = this.activityResize?.otherBottomH || 0;
    if (!(otherBottomH > 0)) {
      if (bottomH > 0 && measuredH > 0 && bottomH > measuredH + 80) {
        otherBottomH = Math.max(120, Math.round(bottomH - measuredH));
        this._activityOtherBottomH = otherBottomH;
      } else if (this._activityOtherBottomH > 0) {
        otherBottomH = this._activityOtherBottomH;
      } else {
        otherBottomH = 160;
      }
    }
    return { paneH, otherBottomH };
  }

  setActivityHeight(height, cx) {
    const next = clampActivityHeight(height, this.activityLayoutBounds());
    if (next == null) return;
    this.activityHeight = next;
    this.prefs.activityHeight = next;
    savePrefs(this.prefs);
    this.debug?.mark?.();
    cx?.notify?.();
  }

  resetActivityHeight(cx) {
    this.activityHeight = null;
    this.activityResize = null;
    this._activityResizeTapAt = 0;
    if (this.prefs.activityHeight != null) {
      this.prefs.activityHeight = null;
      savePrefs(this.prefs);
    }
    this.debug?.mark?.();
    cx?.notify?.();
  }

  hasThinking() {
    return this.thinkingLevels().length > 0;
  }

  // Shift+Tab: the agent's next permission mode (Ask → Accept edits → Plan → …);
  // an agent with none (Pi) cycles the thinking level instead, as its own TUI does.
  cycleMode(cx) {
    const s = this.store.state;
    const modes = this.caps()?.permissionModes ?? [];
    // Claude Code's view shows its mode but only its terminal switches it: the key never steps its effort instead.
    if (!modes.length && this.view && this.providerId() === "claude") return this.flash("Claude Code switches its permission mode in its terminal", cx);
    if (!modes.length) return this.cycleEffort(cx);
    const i = modes.findIndex((m) => m.id === s.permissionMode);
    const next = modes[(i + 1) % modes.length];
    this.flash(`Mode: ${next.label}`, cx);
    this.fire("set_permission_mode", { mode: next.id }, cx);
  }

  // The next thinking level (effort) the current model allows, wrapping around.
  cycleEffort(cx) {
    if (!this.hasThinking()) return this.flash(`${this.providerName()} has no thinking levels for this model`, cx);
    // Persistent is opt-in, never an incidental step while cycling effort.
    const levels = this.thinkingLevels().filter((l) => l !== "persistent" || this.providerId() !== "codex");
    if (!levels.length) return this.flash(`${this.providerName()} has no thinking levels for this model`, cx);
    const next = levels[(levels.indexOf(this.store.state.thinking) + 1) % levels.length]; // unknown or unset: the first
    this.flash(`Thinking: ${next}`, cx);
    this.fire("set_thinking", { level: next }, cx);
  }

  /** The queued item id Arrow Up on an empty composer will pull back to edit, or null. */
  upQueuedId() {
    return this.store.editableQueuedForUp()?.id ?? null;
  }

  /** Deletes the queued steer/follow-up currently being edited in the composer, detaching its chips and restoring any prior draft. */
  deleteEditingQueued(cx) {
    if (!this.editingQueued) return;
    const { nextText, keptChips, removedChips, label } = discardEditingQueued(
      this.editingQueued,
      this.composer.value,
      this.composer.chips,
    );
    this.composer.chips = keptChips;
    for (const ch of removedChips) this.handleRemoveChip(ch, cx);
    this.composer.set(nextText);
    this.composer.menu = null;
    this.composer.history = null;
    this.editingQueued = null;
    this.composer.focus();
    this.flash(label, cx);
    this.debug.mark();
    cx.notify();
  }

  // A queued row (chrome.js queueChips): × removes it, ⇄ moves it to the other
  // lane, a click (or ↑ on an empty composer) takes it back into the composer (sending re-queues it,
  // and Delete in the editing bar discards it), and Send immediately flushes queued steers when the agent supports it.
  queueRow(op, id, cx) {
    if (op === "edit-delete") return this.deleteEditingQueued(cx);
    if (op === "send-now") {
      if (this.sendingNow) return;
      const q = /** @type {{steering?: string[], steeringSendNow?: boolean}} */ (this.store.state.queue);
      if (!q?.steering?.length) return this.flash("No queued message to send immediately", cx);
      if (!q?.steeringSendNow) return this.flash(`${this.providerName()} can't send queued messages immediately from here`, cx);
      this.sendingNow = true;
      this.debug.mark();
      cx.notify();
      cx.spawn(async (cx) => {
        try {
          const d = await this.req("queue_send_now", id ? { message: id } : {}, cx);
          this.flash(d?.sent === false ? "Already delivering" : "Sent immediately", cx);
        } catch (e) {
          const err = message(e);
          this.flash(/Unknown op/.test(err) ? "Restart the chat to use Send immediately" : err, cx);
        } finally {
          this.sendingNow = false;
          this.debug.mark();
          cx.notify();
        }
      });
      return;
    }
    const q = /** @type {{steeringIds?: (string | null)[]}} */ (this.store.state.queue);
    const lane = q?.steeringIds?.includes(id) ? "steer" : "followUp";
    if (op === "fork") {
      if (this.sub) return this.flash("Forking isn't available in a sub-agent's chat", cx);
      if (this.queueForkingId) return;
      this.queueForkingId = id;
      this.debug.mark();
      cx.notify();
      cx.spawn(async (cx) => {
        try {
          const plan = await this.req("queue_fork", { message: id }, cx);
          this.openForkedTab(plan, cx);
        } catch (e) {
          const err = message(e);
          this.flash(/Unknown op/.test(err) ? "Restart the chat to fork queued messages" : err, cx);
        } finally {
          this.queueForkingId = null;
          this.debug.mark();
          cx.notify();
        }
      });
      return;
    }
    if (op === "remove") return this.fire("queue_remove", { message: id }, cx);
    if (op === "run-now") {
      return this.fire("queue_run_now", { message: id }, cx, (d, cx) => {
        if (Array.isArray(d?.commands) && d.commands.length) {
          if (d.id) this.ranTabIds.add(d.id);
          this.openRunTab(d.commands, d.space ?? null, d.folder ?? null, cx);
          this.flash("Opened in a new tab", cx);
        }
      });
    }
    if (op === "move") {
      const to = lane === "steer" ? "followUp" : "steer";
      this.flash(to === "steer" ? "Steering with it now" : "Moved to the follow-ups: it goes after this run", cx);
      return this.fire("queue_move", { message: id, to }, cx);
    }
    if (op === "edit") {
      if (this.queueEditing) return;
      this.queueEditing = true;
      this.debug.mark();
      cx.notify();
      cx.spawn(async (cx) => {
        try {
          const d = await this.req("queue_edit", { message: id }, cx);
          const { editingQueued, mergedText } = beginEditingQueued(this.editingQueued, {
            lane,
            currentValue: this.composer.value,
            currentChips: this.composer.chips,
            editText: d?.text ?? "",
          });
          this.composer.history = null;
          this.composer.set(mergedText);
          for (const p of d?.images ?? []) this.composer.addChip(p);
          for (const p of d?.audio ?? []) {
            const label = "Audio · " + p.split("/").pop().replace(/^\d+-[a-f0-9]{6}-/, "");
            Object.assign(this.composer.addChip(p, { kind: "file", label }), { audio: true });
          }
          this.editingQueued = editingQueued;
          this.flashText = null;
          this.composer.focus();
        } catch (e) {
          this.flash(`queue_edit: ${message(e)}`, cx);
        } finally {
          this.queueEditing = false;
          this.debug.mark();
          cx.notify();
        }
      });
      return;
    }
    this.log(`unknown queue control ${op}`);
  }

  /** Opens a sibling tab for a forked queued message and sends it immediately. */
  openForkedTab(plan, cx) {
    const me = this.myPane();
    const sp = this.findPlace()?.space ?? (me ? spaces().find((x) => x.tabs.some((tb) => tb.id === me.tab))?.id ?? null : null);
    if (plan?.kind === "terminal" && Array.isArray(plan.argv) && plan.argv.length) {
      const dir = plan.folder ?? this.cwd ?? this.store.state.cwd ?? null;
      run("tab.new", { name: plan.name || this.providerId(), ...(sp ? { space: sp } : {}), ...(dir ? { folder: dir } : {}), argv: plan.argv });
      this.flash(plan.nativeFork ? "Forked to a new tab" : "Opened in a new tab with transcript link", cx);
      this.debug.mark();
      return;
    }
    if (plan?.kind === "chat") {
      const provider = plan.provider || this.providerId();
      const cwd = plan.cwd ?? this.cwd ?? this.store.state.cwd ?? null;
      const chat = `c-${randomBytes(4).toString("hex")}`;
      const hostEnv = props()?.hostEnv;
      const nonce = randomBytes(6).toString("hex");
      this.lastNewChat = chat;
      run("tab.new", {
        name: provider,
        ...(sp ? { space: sp } : {}),
        mod: MOD,
        props: {
          chat,
          provider,
          ...(cwd ? { cwd } : {}),
          ...(plan.session ? { session: plan.session } : {}),
          ...(plan.forkFrom ? { forkFrom: plan.forkFrom } : {}),
          initialPrompt: { nonce, at: Date.now(), text: plan.text ?? "", images: Array.isArray(plan.images) ? plan.images : [] },
          ...(hostEnv ? { hostEnv } : {}),
        },
      });
      this.flash(plan.nativeFork ? "Forked to a new tab" : "Opened in a new tab", cx);
      this.debug.mark();
      return;
    }
    this.flash("Couldn't fork message into a new tab", cx);
  }

  // A new chat tab beside this one: same agent, this folder, or `cwd` on `session` (/resume, another folder's).
  newChat(cx, { cwd = this.cwd, session = null } = {}) {
    const place = this.findPlace();
    const provider = this.providerId();
    const chat = `c-${randomBytes(4).toString("hex")}`;
    const hostEnv = props()?.hostEnv; // (E2E: the fake agent's scenario)
    this.lastNewChat = chat;
    run("tab.new", { name: provider, ...(place?.space ? { space: place.space } : {}), mod: MOD,
      props: { chat, provider, ...(cwd ? { cwd } : {}), ...(session ? { session } : {}), ...(hostEnv ? { hostEnv } : {}) } });
    this.debug.mark();
  }

  isJarvisChat() {
    if (props()?.assistant === true) return true;
    const mainPi = shared("inapse-spaces.main-pi");
    if (!mainPi || typeof mainPi !== "object") return false;
    return Boolean(
      (mainPi.chat && this.chat && mainPi.chat === this.chat)
      || (mainPi.pane && this.place?.pane && mainPi.pane === this.place.pane),
    );
  }

  /** Fallback when connected to an already-running older herdr-chat-host that omits `available` or misreports unset `enabledModels`. */
  async enrichPiModelsIfNeeded(models) {
    if (this.providerId() !== "pi" || !models.length) return models;
    if (models.some((m) => typeof m.available === "boolean")) return models;
    if (typeof herdr.readTextFile !== "function") return models;
    const h = typeof home === "function" ? home() : null;
    if (!h) return models;
    const piDir = `${h}/.pi/agent`;
    let fixAllDisabled = false;
    if (models.every((m) => m.enabled === false)) {
      let enabledPatterns;
      for (const p of [`${piDir}/settings.json`, ...(this.cwd ? [`${this.cwd}/.pi/settings.json`] : [])]) {
        try {
          const raw = await herdr.readTextFile(p);
          if (!raw) continue;
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === "object" && Object.hasOwn(parsed, "enabledModels")) {
            enabledPatterns = parsed.enabledModels;
          }
        } catch {}
      }
      if (!Array.isArray(enabledPatterns) || enabledPatterns.length === 0) fixAllDisabled = true;
    }
    const urlByKey = new Map();
    const probeUrls = new Set();
    try {
      const rawCatalog = await herdr.readTextFile(`${piDir}/inapse-local-models.json`);
      if (rawCatalog) {
        const parsed = JSON.parse(rawCatalog);
        if (parsed?.providers && typeof parsed.providers === "object") {
          for (const [provider, list] of Object.entries(parsed.providers)) {
            if (!Array.isArray(list)) continue;
            for (const item of list) {
              if (!item || typeof item !== "object" || typeof item.id !== "string") continue;
              if (isLoopbackUrl(item.baseUrl)) {
                const probeUrl = loopbackModelsUrl(item.baseUrl);
                urlByKey.set(`${provider}/${item.id}`, probeUrl);
                probeUrls.add(probeUrl);
              }
            }
          }
        }
        if (Array.isArray(parsed?.localModels)) {
          for (const row of parsed.localModels) {
            if (!Array.isArray(row) || row.length < 3) continue;
            const [provider, id, url] = row;
            if (typeof provider === "string" && typeof id === "string" && isLoopbackUrl(url)) {
              const key = `${provider}/${id}`;
              if (!urlByKey.has(key)) {
                const probeUrl = loopbackModelsUrl(url);
                urlByKey.set(key, probeUrl);
                probeUrls.add(probeUrl);
              }
            }
          }
        }
      }
    } catch {}
    const loadedByUrl = new Map();
    if (probeUrls.size > 0 && typeof exec === "function") {
      await Promise.all([...probeUrls].map(async (url) => {
        try {
          const r = await exec("curl", ["-fsS", "--max-time", "0.5", url], { timeout: 900 });
          loadedByUrl.set(url, r?.code === 0 ? parseOpenAiModelsPayload(r.stdout ?? "") : new Set());
        } catch {
          loadedByUrl.set(url, new Set());
        }
      }));
    }
    if (!fixAllDisabled && loadedByUrl.size === 0) return models;
    return models.map((m) => {
      const probeUrl = urlByKey.get(`${m.provider}/${m.id}`);
      const avail = probeUrl ? Boolean(loadedByUrl.get(probeUrl)?.has(m.id)) : undefined;
      return {
        ...m,
        ...(fixAllDisabled ? { enabled: true } : {}),
        ...(avail !== undefined ? { available: avail } : {}),
      };
    });
  }

  openModelPicker(cx) {
    cx.spawn(async (cx) => {
      try {
        const d = await this.req("models", {}, cx);
        const cur = this.store.state.model;
        const rawModels = [...(d?.models ?? [])];
        // The terminal view of a TUI whose models the host can't list (Claude Code): its own picker, in the terminal.
        if (this.view && !rawModels.length) return this.viewCommand("model", cx);
        const models = await this.enrichPiModelsIfNeeded(rawModels);
        const isJarvis = this.isJarvisChat();
        const { providers, tabs, rows } = prepareModelPicker(models, {
          current: cur,
          isJarvis,
          modelTab,
          agentProvider: this.providerId(),
          billingKind: this.store.state.billing?.kind ?? null,
        });
        const picker = new Picker("model", "Model", rows(null), (it, cx) => {
          this.closePicker(cx);
          if (it.m?.handoff) {
            this.openBillingHandoffPicker(it.m, cx);
            return;
          }
          const curBilling = this.store.state.billing?.kind ?? null;
          if (it.m?.billing === "api" && curBilling && curBilling !== "api") {
            this.openLiveApiConfirmPicker(it, cx);
            return;
          }
          this.fire("set_model", { provider: it.m.provider, modelId: it.m.id }, cx);
        }, {
          hint: keyHint("model"),
          scopes: providers.length < 2 ? null
            : {
              labels: tabs.map((x) => x.label), index: 0,
              onChange: (i, cx) => { picker.setItems(rows(tabs[i].provider), {}, cx); this.debug.mark(); },
            },
        });
        this.openPicker(picker, cx);
      } catch (e) {
        this.flash(`models: ${message(e)}`, cx);
      }
    });
  }

  openLiveApiConfirmPicker(it, cx) {
    const items = [
      {
        value: "confirm",
        label: `Switch to API credits · ${it.label}`,
        detail: `${it.m.provider}/${it.m.id} · uses API credits instead of your subscription`,
        twoLine: true,
      },
      { value: "cancel", label: "Cancel", detail: "Stay on current billing mode", twoLine: true },
    ];
    this.openPicker(new Picker("confirm-api", "Switch to API credits?", items, (choice, cx2) => {
      this.closePicker(cx2);
      if (choice.value === "confirm") {
        this.fire("set_model", { provider: it.m.provider, modelId: it.m.id }, cx2);
      }
    }), cx);
  }

  openBillingHandoffPicker(model, cx) {
    const handoff = model?.handoff;
    if (!handoff) return;
    const toApi = handoff.targetBilling === "api";
    const modeWord = toApi ? "API credits" : "Subscription";
    const crossHarness = Boolean(handoff.harness && handoff.harness !== this.providerId());
    const targetName = crossHarness ? (PROVIDER_NAMES[handoff.harness] || handoff.harness) : null;
    const title = targetName
      ? `Switch to ${targetName} (${modeWord}) · ${model.name || model.id}`
      : `Switch to ${modeWord} · ${model.name || model.id}`;
    const items = [
      {
        value: "handoff",
        label: targetName
          ? `Open ${targetName} (${modeWord}) tab with context handoff`
          : `Open linked ${modeWord} tab with context handoff`,
        detail: targetName
          ? `Creates a compact context brief and opens a separate isolated ${targetName} tab (keeps this tab intact)`
          : "Creates a compact context brief and opens a separate isolated tab (keeps this tab intact)",
        twoLine: true,
      },
      {
        value: "fresh",
        label: targetName
          ? `Open fresh ${targetName} (${modeWord}) tab (no context)`
          : `Open fresh ${modeWord} tab (no context)`,
        detail: targetName
          ? `Starts a clean ${targetName} ${modeWord} session in this folder`
          : `Starts a clean ${modeWord} session in this folder`,
        twoLine: true,
      },
      { value: "cancel", label: "Cancel", detail: "Stay on this tab", twoLine: true },
    ];
    this.openPicker(new Picker("billing-handoff", title, items, (choice, cx2) => {
      this.closePicker(cx2);
      if (choice.value === "handoff" || choice.value === "fresh") {
        this.launchBillingHandoff(model, { withContext: choice.value === "handoff" }, cx2);
      }
    }), cx);
  }

  async runAgentctlJson(args) {
    if (typeof herdr.exec !== "function") throw new Error("herdr.exec is unavailable");
    const ah = typeof appHome === "function" ? appHome() : "";
    const script = [
      'cfg="$1/mods/inapse-spaces/config.json"; shift',
      'ctl=""',
      'if [ -f "$cfg" ]; then ctl=$(sed -nE \'s/.*"agentctl"[[:space:]]*:[[:space:]]*"([^"]+)".*/\\1/p\' "$cfg" | head -n 1); fi',
      'if [ -z "$ctl" ] || [ ! -x "$ctl" ]; then',
      '  if [ -x "$HOME/.local/bin/agentctl" ]; then ctl="$HOME/.local/bin/agentctl"',
      '  elif command -v agentctl >/dev/null 2>&1; then ctl="agentctl"',
      '  else echo "agentctl not found" >&2; exit 127; fi',
      'fi',
      'exec "$ctl" "$@"',
    ].join("\n");
    const r = await herdr.exec("/bin/sh", ["-c", script, "sh", ah || "", ...args], { timeout: 15_000 });
    if (r.code !== 0) {
      throw new Error((r.stderr || r.stdout || `agentctl exit ${r.code}`).trim());
    }
    return JSON.parse((r.stdout || "{}").trim());
  }

  launchBillingHandoff(model, { withContext = false } = {}, cx) {
    const handoff = model?.handoff;
    if (!handoff || this.billingHandoffBusy) return;
    if (this.remoteMachine?.()) {
      this.flash("API handoff is available on local spaces only", cx);
      return;
    }
    const me = this.myPane();
    const sp = this.findPlace()?.space ?? (me ? spaces().find((x) => x.tabs.some((tb) => tb.id === me.tab))?.id ?? null : null);
    const cwd = this.cwd ?? this.store.state.cwd ?? null;
    const fromTab = focused()?.tab ?? me?.tab ?? null;
    const toApi = handoff.targetBilling === "api";
    const brief = withContext
      ? buildHandoffBrief(this.store.items, {
          providerName: this.providerName(),
          modelName: this.store.state.model?.name ?? this.store.state.model?.id ?? "",
          cwd: cwd ?? "",
        })
      : null;

    this.billingHandoffBusy = true;
    cx.spawn(async (cx2) => {
      let handoffFile = null;
      let launched = false;
      try {
        if (brief && typeof herdr.writeTextFile === "function") {
          try {
            const staged = await this.runAgentctlJson(["api-chat", "handoff-stage", "--json"]);
            if (staged?.path && String(staged.path).startsWith("/")) {
              await herdr.writeTextFile(staged.path, brief, "");
              handoffFile = staged.path;
            }
          } catch {}
        }
        // Only fall back to clipboard if staging the private handoff file failed.
        if (brief && !handoffFile) {
          if (typeof cx2?.write_to_clipboard !== "function") throw new Error("Could not transfer the handoff brief.");
          cx2.write_to_clipboard(brief);
        }
        const prepArgs = toApi
          ? [
              "api-chat", "prepare", handoff.modelId || model.id,
              "--agent", handoff.harness,
              ...(cwd ? ["--cwd", cwd] : []),
              ...(handoffFile ? ["--handoff-file", handoffFile] : []),
              "--json",
            ]
          : [
              "api-chat", "prepare-oauth", handoff.harness,
              ...(cwd ? ["--cwd", cwd] : []),
              ...(handoffFile ? ["--handoff-file", handoffFile] : []),
              "--json",
            ];
        const res = await this.runAgentctlJson(prepArgs);
        if (!Array.isArray(res?.argv) || !res.argv.length) {
          throw new Error("Could not prepare launch command for target billing mode.");
        }
        const targetName = PROVIDER_NAMES[handoff.harness] || this.providerName();
        const tabName = res.tabName || (toApi ? `API · ${targetName}` : targetName);
        const tabArgs = {
          name: tabName,
          ...(sp ? { space: sp } : {}),
          ...(cwd ? { folder: cwd } : {}),
          argv: res.argv,
        };
        const localTabId = (v) => typeof v === "string" && v.length > 0 && !v.includes("/") && !v.includes(":");
        const wantChat = this.view && sp && typeof herdr.exec === "function" && shared("herdr-chat.instant-launch") === 1;
        if (wantChat) {
          let made = null;
          try {
            const r = await herdr.exec("herdr-app", ["do", "tab.new", JSON.stringify({ ...tabArgs, focus: false })], { timeout: 5000 });
            const parsed = r.code === 0 ? JSON.parse(r.stdout || "null") : null;
            if (parsed?.space === sp && localTabId(parsed.tab) && localTabId(parsed.terminal)) made = parsed;
          } catch {}
          // Even an unconfirmed tab may already be reading the brief. A failed
          // wake or bookkeeping write must not clear it after the launch.
          launched = true;
          if (made) {
            const launchesKey = "inapse-spaces.chat-launches";
            const now = Date.now();
            const recent = Object.values(shared(launchesKey) ?? {})
              .filter((x) => typeof x?.terminal === "string" && Number.isSafeInteger(x.at) && now - x.at < 15000)
              .slice(-15);
            const req = { provider: handoff.harness, space: made.space, tab: made.tab, terminal: made.terminal, from: fromTab, folder: cwd, at: now };
            setShared(launchesKey, Object.fromEntries([...recent, req].map((x) => [x.terminal, x])));
            run(`new-chat.wake:${made.terminal}`);
          } else {
            // A lost or malformed reply may still mean the tab was created. Never launch twice.
            run("new-chat.wake");
            this.flash("Could not confirm the new tab — check the tab bar before trying again.", cx2);
            return;
          }
        } else {
          run("tab.new", tabArgs);
          launched = true;
        }
        this.flash(
          withContext
            ? (handoffFile ? `Opened ${tabName} with context handoff` : `Opened ${tabName} (brief copied to clipboard)`)
            : `Opened ${tabName}`,
          cx2,
        );
      } catch (e) {
        if (handoffFile && !launched && typeof herdr.writeTextFile === "function") {
          await herdr.writeTextFile(handoffFile, "", brief).catch(() => {});
        }
        this.flash(`Billing switch failed: ${message(e)}`, cx2);
      } finally {
        this.billingHandoffBusy = false;
      }
    });
  }

  openThinkingPicker(cx) {
    const cur = this.store.state.thinking ?? "off";
    const codex = this.providerId() === "codex";
    // Codex's and Claude Code's levels by the names their chip has ("Extra high"); another agent's as it writes them.
    const named = codex || this.providerId() === "claude";
    const items = this.thinkingLevels().map((l) => ({
      value: l, current: l === cur,
      label: codex && l === "persistent" ? "∞ Persistent" : named ? effortLabel(l) ?? l : l,
      detail: codex && l === "persistent" ? "Keep working on long tasks · higher usage" : "",
    }));
    this.openPicker(new Picker("thinking", "Thinking level", items, (it, cx) => {
      this.closePicker(cx);
      this.fire("set_thinking", { level: it.value }, cx);
    }, { hint: keyHint("effort") }), cx);
  }

  // Permission modes (capabilities.permissionModes): Ask, Accept edits, Plan… as the agent names them.
  openModePicker(cx) {
    const s = this.store.state;
    const items = (s.capabilities?.permissionModes ?? []).map((m) => ({ value: m.id, label: m.label, detail: m.description ?? "", current: m.id === s.permissionMode }));
    if (!items.length) return this.flash(`${this.providerName()} has no permission modes`, cx);
    this.openPicker(new Picker("permission", "Permission mode", items, (it, cx) => {
      this.closePicker(cx);
      this.fire("set_permission_mode", { mode: it.value }, cx);
    }, { hint: keyHint("mode") }), cx);
  }

  // What the agent can do (state.capabilities); null until the host says.
  caps() {
    return this.store.state.capabilities ?? null;
  }

  thinkingLevels() {
    return this.caps()?.thinkingLevels ?? [];
  }

  providerId() {
    return this.store.state.provider ?? this.conn.provider ?? this.provider ?? DEFAULT_PROVIDER;
  }

  providerName() {
    return this.store.state.providerName ?? PROVIDER_NAMES[this.providerId()] ?? "the agent";
  }

  // /resume: this folder's sessions, or every folder's (Tab, as in Pi's own picker),
  // every one, newest first. The host searches them (name, first message, folder) as
  // the filter changes, and is asked again while it's still reading them (`loading`).
  // This folder's switches this chat; another folder's opens in a chat tab there.
  openSessionsPicker(cx) {
    const SCOPES = ["cwd", "all"];
    let seq = 0;
    const row = (s, scope, now) => ({
      value: s.path, s, current: s.path === this.store.state.sessionFile,
      label: oneLine(s.name || s.firstMessage) || s.path.split("/").pop(),
      meta: [scope === "all" && s.cwd ? tildePath(s.cwd, this.homeDir) : null, s.messageCount == null ? null : plural(s.messageCount, "message"), relTime(s.modified, now)]
        .filter(Boolean).join(" · "),
    });
    const load = (cx, refresh) => {
      const n = ++seq;
      const live = () => n === seq && this.picker === picker;
      cx.spawn(async (cx) => {
        try {
          for (let again = refresh; ; again = false) {
            const scope = SCOPES[picker.scopes.index];
            const d = await this.req("sessions", { scope, query: picker.query, refresh: again }, cx);
            if (!live()) return;
            const now = Date.now();
            picker.empty = scope === "all" ? "No sessions yet" : "No sessions in this folder yet";
            // A host from before this picker (a chat open across the upgrade) ignores `query`, has no
            // `loading`: the picker filters what it sent itself, as it did then.
            if (d && !("loading" in d)) picker.onQuery = null;
            picker.setItems((d?.sessions ?? []).map((s) => row(s, scope, now)), { progress: d?.loading ?? null }, cx);
            this.debug.mark();
            cx.notify();
            if (!d?.loading) return;
            await cx.sleep(300);
            if (!live()) return;
          }
        } catch (e) {
          if (!live()) return;
          picker.setItems([], {}, cx);
          this.flash(`sessions: ${message(e)}`, cx);
        }
      });
    };
    const picker = new Picker("sessions", "Resume a session", [], (it, cx) => {
      this.closePicker(cx);
      // (A host older than `here` lists only this folder's.)
      if (it.s.here !== false || !it.s.cwd) {
        this.recapReplies?.noteSessionSwitch?.(cx);
        this.fire("switch_session", { path: it.value }, cx);
      }
      else this.newChat(cx, { cwd: it.s.cwd, session: it.value });
    }, {
      hint: keyHint("resume"), loading: true,
      scopes: { labels: ["This folder", "All folders"], index: 0, onChange: (_i, cx) => load(cx, true) },
      onQuery: (cx) => load(cx, false),
    });
    this.openPicker(picker, cx);
    load(cx, true);
  }

  // /fork: the person's messages, newest first. The pick makes a new session up to
  // that message (the agent's own fork; this one stays as it was) and puts the
  // message back in the composer, to edit and send.
  openForkPicker(cx) {
    if (this.sub) return this.flash("/fork isn't available in a sub-agent's chat: its parent drives this session", cx);
    cx.spawn(async (cx) => {
      try {
        const d = await this.req("fork_points", {}, cx);
        const items = (d?.points ?? []).map((p, i) => ({ value: p.id, label: oneLine(p.text) || "(an image)", detail: i === 0 ? "the last message" : null }));
        if (!items.length) return this.flash("Nothing to fork from yet", cx);
        this.openPicker(new Picker("fork", "Fork from a message", items, (it, cx) => {
          this.closePicker(cx);
          // A terminal's agent forks in its own screens (/branch, /rewind): a moment, longer on a long session.
          if (this.view) this.flash("Forking in the terminal…", cx);
          this.recapReplies?.noteFork?.();
          this.fire("fork", { point: it.value }, cx, (r, cx) => {
            if (this.view) this.flash(null, cx);
            this.composer.set(r?.text ?? "");
            this.composer.focus();
          });
        }), cx);
      } catch (e) {
        this.flash(`fork: ${message(e)}`, cx);
      }
    });
  }

  // ---- keys ---------------------------------------------------------------------

  action(a, cx) {
    this.log(`action ${a}`);
    const pk = this.picker;
    const m = this.composer.menu?.items?.length ? this.composer.menu : null;
    const dlg = this.store.state.dialog;
    // A permission or questions card, the composer empty: 1–9, ↑↓, Space, Enter, Esc answer it.
    if (!pk && !m && dlg && this.composer.askCard && !this.composer.value.trim() && this.askAction(a, dlg, cx)) {
      this.debug.mark();
      cx.notify();
      return;
    }
    // A Recap "Needs you" quick-answer card above an empty composer: 1–4 send that reply; out-of-range digits type into the composer.
    if (!pk && !m && !dlg && this.composer.recapCard && !this.composer.value.trim() && !this.composer.chips.length) {
      const digit = /^herdrchat_digit_(\d)$/.exec(a);
      if (digit) {
        const n = Number(digit[1]);
        const hit = this.recapReplies?.digit(n, this.recapFlags(), cx) ?? "miss";
        if (hit === "miss") this.composer.typeText(String(n));
        this.debug.mark();
        cx.notify();
        return;
      }
    }
    if (!pk && !m && dlg && this.composer.dialogKeys && !this.composer.value.trim() && ["herdrchat_up", "herdrchat_down", "herdrchat_enter"].includes(a)) {
      const n = dlg.method === "select" ? (dlg.options ?? []).length : 2;
      if (a === "herdrchat_enter") {
        if (dlg.method === "select") this.answer("value", dlg.options[this.dialog.sel], cx);
        else this.answer("confirm", this.dialog.sel === 0, cx);
      } else if (n) this.dialog.sel = (this.dialog.sel + (a === "herdrchat_up" ? -1 : 1) + n) % n;
    } else if (pk) {
      if (a === "herdrchat_up") pk.move(-1);
      else if (a === "herdrchat_down") pk.move(1);
      else if (a === "herdrchat_enter") pk.choose(null, cx);
      else if (a === "herdrchat_tab") pk.tab(cx);
      else if (a === "herdrchat_escape") this.closePicker(cx);
    } else if (a === "herdrchat_up" && m) this.composer.moveSel(-1);
    else if (a === "herdrchat_down" && m) this.composer.moveSel(1);
    else if (a === "herdrchat_enter" && m) return this.pickMenu(null, cx);
    else if (a === "herdrchat_tab" && m) return this.pickMenu(null, cx, { complete: true });
    else if (a === "herdrchat_up") {
      const up = resolveComposerUp({
        value: this.composer.value,
        chips: this.composer.chips,
        history: this.composer.history,
        queueEditing: Boolean(this.queueEditing),
        queue: this.store.state.queue,
        order: this.store.queueOrder,
      });
      if (up.kind === "edit_queued") return this.queueRow("edit", up.item.id, cx);
      if (up.kind === "recall" && this.composer.recall(this.store.sentPrompts(), -1)) this.editingQueued = null;
    } else if (a === "herdrchat_down") {
      if (this.composer.recall(this.store.sentPrompts(), 1)) this.editingQueued = null;
    }
    else if (a === "herdrchat_enter") this.send(cx);
    else if (a === "herdrchat_stop") this.abort(cx);
    else if (a === "herdrchat_escape") {
      if (this.launch?.queued) return this.cancelStartupSend(cx);
      if (this.pastePreviewId) return this.closePastePreview(cx);
      if (this.docPreviewId) return this.closeDocPreview(cx);
      if (this.artifacts?.modalOpen) return this.artifacts.closeModal(cx);
      if (this.swarm?.open || this.swarm?.startOpen) return this.swarm.close(cx);
      if (m) this.composer.menu = null;
      else if (this.store.state.dialog) this.answer("cancel", null, cx);
      else if (this.runAsk) this.runAsk = null;
      else if (this.editingQueued && !this.composer.value.trim() && !this.composer.chips.length) return this.deleteEditingQueued(cx);
      else if (this.store.working() || this.hasRunningBang()) this.abort(cx);
      else if (this.clearSelections(cx)) this.composer.focus();
      else if (this.recapReplies?.activeCard(this.recapFlags())) this.recapReplies.dismiss(cx);
      else if (this.activityOpen && this.activityLogEntries().length > 0) {
        this.activityOpen = false;
        this._activityPinnedForRecap = false;
        this._activityRestoreOnWork = false;
        this.activityPointerDown = false;
        this.activityResize = null;
        this.activityResizeHover = false;
        if (this.textSelection?.itemId === "activity") this.textSelection = null;
      }
      else if (this.peekMode) return this.closePeek();
    }
    this.debug.mark();
    cx.notify();
  }

  askAction(a, d, cx) {
    const digit = /^herdrchat_digit_(\d)$/.exec(a);
    if (d.method === "permission") {
      const n = (d.choices ?? []).length;
      if (digit) return this.answer("choice", this.dialog.choiceFor(d, Number(digit[1])), cx), true;
      if (a === "herdrchat_enter") return this.answer("choice", this.dialog.choiceFor(d, "enter"), cx), true;
      if (a === "herdrchat_escape") {
        const deny = this.dialog.choiceFor(d, "escape");
        if (deny) this.answer("choice", deny, cx); else this.answer("cancel", null, cx);
        return true;
      }
      if ((a === "herdrchat_up" || a === "herdrchat_down") && n) { this.dialog.sel = (this.dialog.sel + (a === "herdrchat_up" ? -1 : 1) + n) % n; return true; }
      return false;
    }
    if (d.method === "questions") {
      const key = /^herdrchat_(up|down|space|enter)$/.exec(a)?.[1];
      if (a === "herdrchat_escape") this.answer("cancel", null, cx);
      else if (digit) this.dialog.form.digit(Number(digit[1]));
      else if (key) { const ans = this.dialog.form.key(key); if (ans) this.answer("answers", ans, cx); }
      else return false;
      return true;
    }
    if (d.method === "artifact" && this.artifacts) {
      if (digit) return this.artifacts.shortcut(Number(digit[1]), d, cx);
      if (a === "herdrchat_enter") return this.artifacts.shortcut("enter", d, cx);
      if (a === "herdrchat_escape") return this.artifacts.shortcut("escape", d, cx);
      return false;
    }
    return false;
  }

  answer(kind, value, cx) {
    const d = this.store.state.dialog;
    if (!d) return;
    let args;
    if (kind === "cancel") args = { dialog: d.id, cancelled: true };
    else if (kind === "confirm") args = { dialog: d.id, confirmed: Boolean(value) };
    else if (kind === "submit") args = { dialog: d.id, value: this.dialog.value() };
    else if (kind === "choice") { if (!value) return; args = { dialog: d.id, ...value }; }
    else if (kind === "answers") {
      if (!value) return;
      args = value.__answers && typeof value.__answers === "object"
        ? { dialog: d.id, answers: value.__answers, ...(value.__notes ? { notes: value.__notes } : {}) }
        : { dialog: d.id, answers: value };
    }
    else if (kind === "artifact") { if (!value) return; args = { dialog: d.id, ...value }; }
    else args = { dialog: d.id, value };
    const visitTerm = Boolean(this.view && kind === "choice" && d.method === "permission"
      && (d.choices ?? []).find((x) => x.id === value?.choice)?.openTerminal);
    this.lastAnswer = { ...args, at: Date.now() };
    if (visitTerm) {
      this.fire("dialog_answer", args, cx, (_d, cx) => this.visitTerminal(cx));
    } else {
      this.fire("dialog_answer", args, cx);
      this.composer.focus();
    }
  }

  toggle(id, cx) {
    this.timeline.clearOsc();
    const hadOut = this.expanded.has(`out:${id}`) || this.expanded.has(`script:${id}`);
    if (id.startsWith("g-")) {
      const r = buildRows(this.store.items, this.store.state).find((x) => x.id === id);
      const now = this.groups.get(id) ?? (r ? defaultOpen(r) : false);
      this.groups.set(id, !now);
      this.animateGroup(id, now ? "close" : "open", cx);
    } else if (this.expanded.has(id)) {
      this.expanded.delete(id);
      this.expanded.delete(`out:${id}`);
      this.expanded.delete(`script:${id}`);
      this._expandedVer++;
    } else {
      this.expanded.add(id);
      this._expandedVer++;
    }
    if (id.startsWith("code:")) this.setCodeProps(id.slice(5), null, cx);
    else if (!id.startsWith("g-")) this.syncCode(cx);
    this.scheduleLazyFlush(cx);
    this.debug.mark();
    cx.notify();
  }

  // A group's cards slide open or shut: step 0 draws the start height, step
  // 1 the end one (the transition runs natively between them), then the
  // explicit height goes. `groupH` keeps each open group's natural height.
  animateGroup(id, target, cx) {
    const a = { target, step: 0, h: this.groupH.get(id) ?? null, at: Date.now() };
    this.groupAnims.set(id, a);
    cx.spawn(async (cx) => {
      if (target === "close" || a.h != null) {
        await cx.sleep(20);
        if (this.groupAnims.get(id) !== a) return;
        a.step = 1;
        cx.notify();
      }
      await cx.sleep(240);
      if (this.groupAnims.get(id) === a) { this.groupAnims.delete(id); cx.notify(); }
    });
  }

  groupMeasured(id, h, cx) {
    const layoutH = h / appZoom();
    if (!(layoutH >= 0) || !Number.isFinite(layoutH)) return;
    const prev = this.groupH.get(id);
    if (prev !== undefined && Math.abs(prev - layoutH) < 0.5) return;
    this.groupH.set(id, layoutH);
    const a = this.groupAnims.get(id);
    if (a?.target === "open" && a.h == null) {
      a.h = layoutH;
      a.step = 1;
      cx.notify();
    }
  }

  setHover(id, on, cx) {
    const next = on ? id : this.hover === id ? null : this.hover;
    if (next === this.hover) return;
    this.hover = next;
    this.debug.mark();
    cx.notify();
  }

  // The diagram under the pointer (rich.js shows its ⤢ enlarge hint).
  setSvgHover(key, on, cx) {
    const next = on ? key : this.svgHover === key ? null : this.svgHover ?? null;
    if (next === (this.svgHover ?? null)) return;
    this.svgHover = next;
    this.debug.mark();
    cx.notify();
  }

  // The status chips' popover (chrome.js), opened and closed by its trigger.
  setStatusesOpen(open, cx) {
    this.statusesOpen = open;
    this.debug.mark();
    cx.notify();
  }

  // The composer's + menu (chrome.js plusButton).
  setPlusOpen(open, cx) {
    this.plusOpen = open;
    this.debug.mark();
    cx.notify();
  }

  // Live selection from TextView.on_selection_change (Herdr 0.1.18+).
  /** @param {string} viewId @param {any} sel @param {{ itemId?: string | null, source?: string | null, nested?: boolean }} [meta] @param {import("gpui-kit").Context} [cx] */
  onTextSelection(viewId, sel, meta, cx) {
    const prev = this.textSelection;
    const next = updateSelection(prev, viewId, sel, meta);
    if (prev === next || (prev && next && prev.viewId === next.viewId && prev.itemId === next.itemId && prev.text === next.text && prev.range?.start === next.range?.start && prev.range?.end === next.range?.end && prev.position?.x === next.position?.x && prev.position?.y === next.position?.y)) return;
    this.textSelection = next;
    if (next) {
      this.textSelectionTop = this.timeline.top;
      if (this.codeSelection) {
        this.codeSelection = null;
        this.codeSelectionTop = null;
      }
    } else {
      this.textSelectionTop = null;
    }
    this.debug.mark();
    this.notifyChat(cx, Boolean(meta?.nested));
  }

  // Live selection reported by a finished code block (codeview.js).
  /** @param {string} key @param {{ text?: string, itemId?: string | null, lang?: string | null, position?: { x: number, y: number } | null } | null} sel @param {import("gpui-kit").Context} [cx] */
  onCodeSelection(key, sel, cx) {
    const prev = this.codeSelection;
    const next = updateCodeSelection(prev, key, sel);
    if (prev === next || (prev && next && prev.key === next.key && prev.text === next.text && prev.position?.x === next.position?.x && prev.position?.y === next.position?.y)) return;
    this.codeSelection = next;
    if (next) {
      this.codeSelectionTop = this.timeline.top;
      if (this.textSelection) {
        this.textSelection = null;
        this.textSelectionTop = null;
      }
    } else {
      this.codeSelectionTop = null;
    }
    this.debug.mark();
    this.notifyChat(cx, true);
  }

  /** Clears active TextView/CodeView selections and returns true if any selection was cleared. */
  clearSelections(cx) {
    const had = Boolean(this.textSelection || this.codeSelection);
    this.textSelection = null;
    this.textSelectionTop = null;
    this.codeSelection = null;
    this.codeSelectionTop = null;
    for (const [key, v] of this.codeSel ?? []) {
      if (v?.sel) {
        v.sel = null;
        v.dragging = false;
        try { cx?.notify?.(this.codeViews.get(key)?.entity); } catch {}
      }
    }
    return had;
  }

  selectionNotificationHidden() {
    return Boolean(
      this.pastePreviewId
      || this.docPreviewId
      || this.artifacts?.modalOpen
      || this.swarm?.modal
      || this.swarm?.startOpen
      || this.picker,
    );
  }

  /** Active agent-output selection eligible for the Ctrl+L quote notification and action. */
  activeAgentSelection() {
    if (this.selectionNotificationHidden()) return null;
    return agentSelectionForChat(this.textSelection, this.codeSelection, (id) => this.store.get(id));
  }

  /** Quotes the active agent-output selection into the composer and focuses it (Ctrl+L or pill click). */
  addSelectionToChat(cx, snapshot = null) {
    const sel = snapshot ?? this.activeAgentSelection();
    if (!sel) return false;
    const body = formatSelectionQuote(sel);
    if (!body) return false;
    this.clearSelections(cx);
    if (this.picker) this.picker = null;
    this.composer.set(appendQuoteToDraft(this.composer.value, body));
    this.composer.focus();
    this.lastQuote = { item: sel.itemId, part: true, source: sel.kind === "code" ? "code-selection" : "selection", len: body.length };
    this.flash("Added selection to chat", cx);
    return true;
  }

  // Copy active chat TextView selection directly (Super+C / Ctrl+Shift+C / Ctrl+Insert),
  // cross-platform and synchronous without shelling out or touching the clipboard on empty selection.
  /** @param {import("gpui-kit").Context} cx */
  copySelectedText(cx) {
    const text = this.activeSelectionText() ?? "";
    if (text) {
      cx.write_to_clipboard(text);
      this.copied = text.length;
      this.lastCopy = { id: "text-selection", len: text.length, text: text.slice(0, 500) };
      this.flash(`Copied ${plural(text.length, "character")}`, cx);
    } else {
      this.flash("Nothing selected to copy", cx);
    }
    this.debug.mark();
    cx.notify();
  }

  // Something in the chat other than the composer has the keys: a question card, a picker, a dialog, find,
  // a modal, the swarm panel / launch card, or any focused secondary text input (claim.js).
  keysBusy() {
    return isKeysBusy({
      picker: Boolean(this.picker),
      dialog: Boolean(this.store?.state?.dialog),
      find: Boolean(this.find),
      askCard: Boolean(this.composer?.askCard),
      artifactModal: Boolean(this.artifacts?.modalOpen),
      pastePreview: Boolean(this.pastePreviewId),
      docPreview: Boolean(this.docPreviewId),
      swarmOpen: Boolean(this.swarm?.open),
      swarmModal: Boolean(this.swarm?.modal),
      swarmStart: Boolean(this.swarm?.startOpen),
      otherInputFocused: Boolean(
        this.swarm?.hasFocus?.()
        || this.artifacts?.hasFocus?.()
        || this.modUi?.hasFocus?.()
        || this.dialog?.form?.otherFocus != null,
      ),
    });
  }

  /** Current guard flags for `RecapReplies` visibility and keyboard shortcuts (kept in sync with `renderChat`). */
  recapFlags() {
    const prev = this.recapRenderFlags ?? {};
    return {
      hasDialog: Boolean(this.store?.state?.dialog),
      hasSharedApproval: Boolean(prev.hasSharedApproval),
      hasQuotaCard: Boolean(prev.hasQuotaCard && !this.store?.state?.dialog),
      hasRunAsk: Boolean(this.runAsk),
    };
  }

  // A character typed while the chat has the keyboard outside its inputs (the conversation clicked, text selected in
  // it): the composer takes the keyboard and the character, as in Claude's app (claim.js).
  /** @param {import("gpui-kit").KeyEvent} e @param {import("gpui-kit").Context} cx */
  typeAnywhere(e, cx) {
    if (this.isSharedReadOnly()) return;
    const shielded = consumeShieldedTyping(e);
    if (shielded || this.composer.focused || this.keysBusy()) return;
    const m = e?.modifiers ?? {};
    if (!m.control && !m.alt && !m.platform && !m.shift && (e?.key === "escape" || e?.keystroke === "escape")) {
      if (this.recapReplies?.activeCard(this.recapFlags())) {
        this.recapReplies.dismiss(cx);
        this.debug.mark();
        cx.stop_propagation();
        cx.notify();
      }
      return;
    }
    const ch = typedChar(e);
    if (ch == null) return;
    if (!this.composer.value.trim() && !this.composer.chips.length && !m.shift && /^[1-4]$/.test(ch)) {
      const hit = this.recapReplies?.digit(Number(ch), this.recapFlags(), cx) ?? "miss";
      if (hit !== "miss") {
        this.clearSelections(cx);
        this.debug.mark();
        cx.stop_propagation();
        cx.notify();
        return;
      }
    }
    this.clearSelections(cx);
    this.composer.focus();
    this.composer.typeText(ch);
    cx.stop_propagation();
    cx.notify();
  }

  // Ctrl+V, Ctrl+Shift+V (Super+V) or Shift+Insert outside the chat's inputs: into the composer, as its own paste.
  /** @param {import("gpui-kit").Context} cx */
  pasteAnywhere(cx, { preferExternal = false } = {}) {
    if (this.isSharedReadOnly() || this.keysBusy()) return;
    const claimingFocus = !this.composer.focused;
    this.composer.focus();
    this.composer.pasteKey(cx, { claimingFocus, preferExternal });
    cx.notify();
  }

  // The pointer coming back over the chat after a press elsewhere in the window (the sidebar, a panel, the keyboard
  // left there) while Herdr's focus stays on its pane: the chat takes the keyboard, so what is typed or pasted next
  // goes into the composer (typeAnywhere, pasteAnywhere; claim.js). Only after such a press: a drag in the
  // conversation keeps its text view. The chat's own hold, not the composer's: Herdr forgets the chat's selection
  // when an input takes the keyboard, and this keeps it for Super+C. (Herdr reports the pointer coming in, not
  // always going out: the press is what says the keys went elsewhere.)
  /** @param {boolean} hovered @param {import("gpui-kit").Context} cx */
  hoverClaim(hovered, cx) {
    this.pointerIn = hovered;
    if (!hovered || !this.keysElsewhere) return;
    const at = (this.pointerInAt = Date.now());
    cx.timer.after(HOVER_CLAIM_MS, (cx) => {
      if (!this.pointerIn || this.pointerInAt !== at) return;
      const me = this.myPane();
      if (!mayClaim({ composerFocused: this.composer.focused, busy: this.keysBusy(), keysElsewhere: Boolean(this.keysElsewhere), focused: focused(), pane: me?.pane ?? null, tab: me?.tab ?? null })) return;
      this.keysElsewhere = false;
      this.rootFocus?.focus();
      cx.notify();
    });
  }

  // A press in the chat keeps the keys in it (and cancels a claim on its way); one elsewhere may have taken them.
  pressIn() {
    this.keysElsewhere = false;
    this.pointerInAt = 0;
  }

  /** Resolves this chat's live PaneInfo (falls back to shared pane maps / focus before lookupPlace settles). */
  resolvePane() {
    return resolveChatPane({
      place: this.place,
      allPanes: panes(),
      focused: focused(),
      view: this.view,
      hostAddr: !this.view && !this.sub ? hostTerminal(this.chat)?.address ?? null : null,
      viewPanes: /** @type {Record<string, string> | null} */ (shared(VIEW_PANES)),
      showPanes: /** @type {Record<string, string> | null} */ (shared(SHOWS)),
      peekMode: this.peekMode,
      mod: MOD,
    });
  }

  /** True when the Inapse Spaces mod is installed in Herdr (enables the cascading Agent menu submenu). */
  hasInapseSpaces() {
    if (this._hasInapseSpaces === true) return true;
    try {
      const root = typeof layout === "function" ? layout() : null;
      const walk = (n) => {
        if (!n || typeof n !== "object") return false;
        if (n.content?.mod === "inapse-spaces") return true;
        return Array.isArray(n.children) && n.children.some(walk);
      };
      if (walk(root)) { this._hasInapseSpaces = true; return true; }
    } catch {}
    try {
      if (shared("inapse-spaces.names") != null || shared("inapse-spaces.recap-heads") != null) {
        this._hasInapseSpaces = true;
        return true;
      }
    } catch {}
    return false;
  }

  /** Pane metadata for the right-click menu, or null in peek overlays / outside a tab. */
  paneMenuTarget() {
    const me = this.resolvePane();
    if (!me) return null;
    const hostAddr = !this.view && !this.sub ? hostTerminal(this.chat)?.address ?? null : null;
    const agentAddr = this.sharedChat ? null : (this.view || hostAddr || (typeof this.sub === "string" ? this.sub : null));
    let agentMenu = null;
    if (agentAddr && this.hasInapseSpaces()) {
      const ag = (agents() ?? []).find((a) => a?.address === agentAddr) ?? null;
      const sp = ag?.space
        ?? me.space
        ?? (me.tab ? (spaces() ?? []).find((s) => (s?.tabs ?? []).some((tb) => tb?.id === me.tab))?.id ?? null : null);
      agentMenu = {
        terminal: agentAddr,
        space: sp,
        pane: me.pane,
        tab: me.tab ?? null,
      };
    }
    return {
      pane: me.pane,
      tab: me.tab ?? null,
      zoomed: Boolean(me.zoomed),
      view: this.view ?? null,
      host: hostAddr,
      sub: Boolean(this.sub),
      agentMenu,
    };
  }

  /** Active text selection across chat prose or finished code blocks, or null. */
  activeSelectionText() {
    if (this.textSelection?.text) return this.textSelection.text;
    for (const v of this.codeSel?.values?.() ?? []) {
      const text = v?.selectedText?.();
      if (text) return text;
    }
    return null;
  }

  /** Opens the unified Chat view right-click popup (optional copy items + pane actions).
   *  @param {Array<{ id: string, label: string, text: string }>} [copyItems] */
  openContextMenu(copyItems = []) {
    this.pressIn();
    let keyBindings = [];
    try { keyBindings = keys() ?? []; } catch {}
    const paneItems = paneMenuItems(this.paneMenuTarget(), {
      keyBindings,
      mac: MAC,
      flipKey: keyHint("flip"),
    });
    const menu = buildChatMenu(copyItems, paneItems);
    if (!menu.items.length) return;
    openOverlay({
      mod: MOD,
      kind: "popup",
      props: { messageMenu: { items: menu.items, modName: MOD } },
      width: menu.width,
      height: menu.height,
    });
  }

  /** Right-click anywhere in the Chat view outside messages/activity rows: pane menu (plus active selection Copy). */
  openPaneMenu() {
    this.pressIn();
    if (this.pastePreviewId || this.artifacts?.modalOpen || this.swarm?.modal || this.swarm?.startOpen) return;
    const sel = this.activeSelectionText();
    const copyItems = sel ? messageMenuItems(sel, null) : [];
    if (this.sharedChat) {
      copyItems.push({
        id: "copy-shared-diag",
        label: "Copy connection diagnostics",
        text: this.sharedDiagLines().join("\n"),
        icon: "info",
      });
    }
    this.openContextMenu(copyItems);
  }

  /** @param {{ it: any, text: string, original?: string | null }} look @param {string | null} [selection] */
  openMessageMenu(look, selection = this.activeSelectionText()) {
    const items = messageMenuItems(selection, look.text, look.original ?? null);
    this.openContextMenu(items);
  }

  /** Right-click menu on an Activity log entry: Copy active selection, Copy entry, Copy all activity, plus pane actions.
   *  @param {string} entryText */
  openActivityMenu(entryText) {
    const sel = this.textSelection?.itemId === "activity" ? this.textSelection.text : null;
    const entries = this.activityLogEntries();
    const all = entries.length > 1 ? formatActivityLog(entries) : null;
    const items = activityMenuItems(sel, entryText, all);
    this.openContextMenu(items);
  }

  // Text selected in a code block (codeview.js), on ⌘C.
  copySelection(text, cx) {
    cx.write_to_clipboard(text);
    this.lastCopy = { id: "code-selection", len: text.length, text: text.slice(0, 500) };
    this.flash(`Copied ${text.length} character${text.length === 1 ? "" : "s"}`, cx, true);
  }

  copy(id, text, cx) {
    cx.write_to_clipboard(text ?? "");
    this.copied = (text ?? "").length;
    this.copiedAt.set(id, Date.now());
    this._copiedVer++;
    this.lastCopy = { id, len: (text ?? "").length };
    if (id.startsWith("code:")) this.setCodeProps(id.slice(5), null, cx);
    this.debug.mark();
    cx.notify();
  }

  // Quote an answer in your reply, as a markdown quote after what the draft holds:
  // prefers the live TextView selection in this answer (with Markdown formatting),
  // else a snippet copied to the clipboard, else the whole answer.
  /** @param {any} it @param {import("gpui-kit").Context} cx @param {string | null} [shownText] */
  quote(it, cx, shownText = null) {
    const whole = String(shownText ?? it.text ?? "").trim();
    if (!whole) return;
    let clip = "";
    try { clip = (cx.read_from_clipboard() ?? "").trim(); } catch {}
    const picked = selectionForQuote(this.textSelection, it.id, whole, clip, plainText);
    const body = (picked?.body ?? whole).split("\n").map((l) => (l.trim() ? `> ${l}` : ">")).join("\n");
    const draft = this.composer.value.trimEnd();
    this.composer.set(`${draft ? `${draft}\n\n` : ""}${body}\n\n`);
    this.composer.focus();
    this.lastQuote = { item: it.id, part: Boolean(picked), source: picked?.source ?? "whole", len: body.length };
    this.flash(picked?.source === "selection" ? "Quoted your selection" : picked ? "Quoted the part you copied" : "Quoted the answer", cx);
  }

  // Edit and resend: the message's text back in the composer.
  editResend(it, cx) {
    const env = /^\s*<hc from="[^"]*"[^>]*>([\s\S]*?)<\/hc>\s*$/.exec(it.text ?? "");
    this.composer.set(env ? env[1] : typedText(it));
    this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  // An image or diagram, big, in a dialog over the window (wired to the full session gallery when matched).
  enlarge(path, size, cx, opts = {}) {
    const allMedia = this.sessionMedia();
    const outputs = filterGalleryMedia(allMedia, "outputs");
    const allOrdered = filterGalleryMedia(allMedia, "all");
    const preferAll = this.galleryState?.filter === "all";
    const primary = preferAll ? allOrdered : outputs;
    const secondary = preferAll ? outputs : allOrdered;
    const matchesTarget = (m, target) => {
      if (!m || !target) return false;
      const resPath = isLazyImage(m.path) ? this.lazyResolved?.get(m.path)?.path : null;
      return m.path === target || resPath === target || m.thumbPath === target || m.sourcePath === target || (Array.isArray(m.aliases) && m.aliases.includes(target));
    };
    const pickPool = (target) => {
      let p = (findGalleryIndex(primary, target) >= 0 || primary.some((m) => matchesTarget(m, target)))
        ? primary
        : (findGalleryIndex(secondary, target) >= 0 || secondary.some((m) => matchesTarget(m, target))) ? secondary : [];
      if (opts?.compare && p !== allOrdered) {
        const targetItem = p.find((m) => matchesTarget(m, target));
        if (targetItem && !findComparePair(p, targetItem) && findComparePair(allOrdered, targetItem)) {
          p = allOrdered;
        }
      }
      return p;
    };

    const rawPath = path;
    const hit = isLazyImage(path) ? this.lazyResolved?.get(path) : null;
    if (hit?.path && !isLazyImage(hit.path)) {
      path = hit.path;
      size = hit.size ?? size;
    }

    const pool = pickPool(path).length ? pickPool(path) : pickPool(rawPath);
    const activeMediaIdx = pool.findIndex((m) => matchesTarget(m, path) || matchesTarget(m, rawPath));
    const targetItem = activeMediaIdx >= 0 ? pool[activeMediaIdx] : null;
    const comparePair = opts?.compare && targetItem ? findComparePair(pool, targetItem) : null;
    const partnerItem = comparePair ? (comparePair.before === targetItem ? comparePair.after : comparePair.before) : null;
    const partnerPath = partnerItem ? (isLazyImage(partnerItem.path) ? (this.lazyResolved?.get(partnerItem.path)?.path ?? partnerItem.path) : partnerItem.path) : null;

    const needsMainLazy = isLazyImage(path);
    const needsPartnerLazy = Boolean(partnerPath && isLazyImage(partnerPath));
    const isRemote = Boolean(this.remoteMachine());
    const mainLocalReady = !needsMainLazy && Boolean(this.imageRel(path, { full: true }));
    const partnerLocalReady = !partnerPath || (!needsPartnerLazy && Boolean(this.imageRel(partnerPath, { full: true })));

    // Resolve clicked image, compare partner, and nearby gallery neighbors asynchronously so zoom works on the first click.
    if (!opts._resolved && (needsMainLazy || needsPartnerLazy || (isRemote && (!mainLocalReady || !partnerLocalReady)))) {
      const gen = this.lazyGen ?? 0;
      this.flash(isRemote ? `Fetching full-resolution image from ${this.remoteMachine()}…` : "Loading full-resolution image…", cx);
      cx.spawn(async (cx) => {
        const fullRefs = [];
        if (needsMainLazy) fullRefs.push(path);
        if (needsPartnerLazy && partnerPath && !fullRefs.includes(partnerPath)) fullRefs.push(partnerPath);
        const neighborRefs = [];
        if (activeMediaIdx >= 0) {
          for (let d = 1; d <= 3; d++) {
            for (const j of [activeMediaIdx - d, activeMediaIdx + d]) {
              const nm = pool[j];
              if (!nm || !isLazyImage(nm.path)) continue;
              if (this.lazyResolved?.get(nm.path)?.path) continue;
              if (!fullRefs.includes(nm.path) && !neighborRefs.includes(nm.path)) neighborRefs.push(nm.path);
            }
          }
        }
        const batchRefs = [...fullRefs, ...neighborRefs.slice(0, Math.max(0, 8 - fullRefs.length))];
        if (batchRefs.length) {
          await this.materializeLazyBatch(batchRefs, "full", gen);
        }
        if (gen !== (this.lazyGen ?? 0)) return;
        const resolvedMain = isLazyImage(path) ? this.lazyResolved?.get(path) : null;
        const finalPath = isLazyImage(path) ? (resolvedMain?.path ?? null) : path;
        const finalSize = resolvedMain?.size ?? size;
        if (!finalPath || isLazyImage(finalPath)) {
          this.flash("Could not load that image from the session transcript", cx);
          return;
        }
        const mainEnsured = await this.ensureLocalImage(finalPath, cx, { full: true });
        if (gen !== (this.lazyGen ?? 0)) return;
        if (!mainEnsured.ok) {
          this.flash(
            mainEnsured.reason === "too_large"
              ? "That image is over 20 MB and cannot be mirrored from the remote machine"
              : isRemote
                ? "Could not fetch that image from the other machine"
                : "Can't show a file outside the app's folder",
            cx,
          );
          return;
        }
        if (partnerItem) {
          const pResolved = isLazyImage(partnerItem.path) ? this.lazyResolved?.get(partnerItem.path)?.path : partnerItem.path;
          if (pResolved && !isLazyImage(pResolved)) {
            await this.ensureLocalImage(pResolved, cx, { full: true });
          }
        }
        if (gen !== (this.lazyGen ?? 0)) return;
        this.enlarge(finalPath, finalSize, cx, { ...opts, _resolved: true });
        cx.notify();
      });
      return;
    }

    const rel = this.imageRel(path, { full: true });
    if (!rel) {
      const mirrorState = isRemote && this.remoteHome ? this.mirrors?.get(homeRel(path, this.remoteHome) ?? "") : null;
      return this.flash(
        mirrorState === "too_large"
          ? "That image is over 20 MB and cannot be mirrored from the remote machine"
          : isRemote && this.remoteHome
            ? "Could not fetch that image from the other machine"
            : "Can't show a file outside the app's folder",
        cx,
      );
    }

    // Opportunistically warm up any still-lazy neighbors for smooth gallery navigation without blocking open.
    if (!opts._resolved && activeMediaIdx >= 0) {
      const gen = this.lazyGen ?? 0;
      const warm = [];
      for (let d = 1; d <= 3 && warm.length < 6; d++) {
        for (const j of [activeMediaIdx - d, activeMediaIdx + d]) {
          const nm = pool[j];
          if (nm && isLazyImage(nm.path) && !this.lazyResolved?.get(nm.path)?.path) warm.push(nm.path);
        }
      }
      if (warm.length) cx.spawn(async () => { await this.materializeLazyBatch(warm, "thumb", gen); });
    }

    const w = Math.min(1400, Math.max(320, (size?.w ?? 900) + 48));
    const h = Math.min(1000, Math.max(240, (size?.h ?? 600) + 80));
    this.enlarged = path;
    const viewerImages = [];
    let activeIdx = 0;
    for (const m of pool) {
      const resolved = isLazyImage(m.path) ? this.lazyResolved?.get(m.path) : null;
      const fullPath = resolved?.path ?? (isLazyImage(m.path) ? null : m.path);
      if (!fullPath) continue;
      const mRel = this.imageRel(fullPath, { full: true });
      if (!mRel) continue;
      const thumbPath = m.thumbPath || resolved?.thumbPath || null;
      const tRel = thumbPath ? this.imageRel(thumbPath) : null;
      if (matchesTarget(m, path) || matchesTarget(m, rawPath)) {
        activeIdx = viewerImages.length;
      }
      viewerImages.push({
        id: m.id ?? null,
        path: mRel,
        ...(tRel ? { thumbPath: tRel } : {}),
        w: m.size?.w ?? null,
        h: m.size?.h ?? null,
        name: m.name,
        label: m.label ?? null,
        mimeType: m.mimeType ?? null,
        revision: m.revision ?? null,
        itemId: m.itemId ?? null,
        sourcePath: m.sourcePath ?? null,
        sourceGroup: m.sourceGroup ?? null,
        ts: m.ts ?? 0,
      });
    }
    openOverlay({
      mod: MOD,
      kind: "dialog",
      width: 0.85,
      height: 0.85,
      props: {
        viewer: {
          path: rel,
          w: size?.w ?? null,
          h: size?.h ?? null,
          want: [w, h],
          chat: this.chat,
          readOnly: this.isSharedReadOnly(),
          compare: Boolean(opts?.compare),
          ...(viewerImages.length > 1 ? { images: viewerImages, index: activeIdx } : viewerImages.length === 1 ? { images: viewerImages, index: 0 } : {}),
        },
      },
    });
    this.debug.mark();
  }

  // An SVG's natural size, from its viewBox / width / height (read once, off
  // render). Raster images come with theirs (items' `imageSizes`): the mod
  // can't read them (no fs.read grant), and a size read late would resize a drawn row.
  svgSize(path) {
    if (!path) return null;
    if (this.svgSizes.has(path)) return this.svgSizes.get(path);
    // Another machine's: read from its copy here, once it's here (imageRel).
    if (/\.svg$/i.test(path) && (!this.remoteMachine() || this.imageRel(path))) (this.svgWanted ??= new Set()).add(path);
    return null;
  }

  // ---- a host on another machine: its files here --------------------------------

  // The machine of the chat's space when it isn't this computer's: its host runs there (machines.js).
  remoteMachine() {
    return this.place ? machineOf(this.place.pane) : null;
  }

  /** Lightweight <= 480 px thumbnail path for `path` when already materialized/tracked, else null. */
  imageThumb(path) {
    if (!path) return null;
    if (isLazyImage(path)) return this.lazyResolved?.get(path)?.thumbPath ?? null;
    const media = this.store.state.media;
    if (Array.isArray(media)) {
      for (const m of media) {
        if (!m?.thumbPath) continue;
        if (m.path === path || (Array.isArray(m.aliases) && m.aliases.includes(path))) return m.thumbPath;
      }
    }
    return null;
  }

  // A file the host names (a path on its machine: an attachment, a rendered diagram, or a deferred
  // `lazy-img://` token) as image() takes it: relative to this app's home, else null. Deferred tokens
  // are materialized on demand via `materialize_images` (preferring lightweight thumbnails unless
  // `opts.full` is true), and remote host files are mirrored through herdr-core (loadMirrors).
  imageRel(path, opts = {}) {
    if (!path) return null;
    if (isLazyImage(path)) {
      const hit = this.lazyResolved?.get(path);
      if (hit?.path && !isLazyImage(hit.path)) {
        path = opts.full ? hit.path : (hit.thumbPath || hit.path);
      } else {
        const st = (this.lazyState ??= new Map()).get(path);
        if (!st) {
          this.lazyState.set(path, "wanted");
          const wanted = (this.lazyWanted ??= new Set());
          wanted.add(path);
          // Bound queued refs during fast scrolling: drop oldest unstarted entries so they re-request only if scrolled back to.
          while (wanted.size > 64) {
            const oldest = wanted.values().next().value;
            if (oldest === undefined) break;
            wanted.delete(oldest);
            if (this.lazyState.get(oldest) === "wanted") this.lazyState.delete(oldest);
          }
        }
        return null;
      }
    }
    const machine = this.remoteMachine();
    if (!machine) return homeRel(path, appHome());
    if (!this.remoteHome || !path) return null;
    const rel = homeRel(path, this.remoteHome);
    if (!rel) return null;
    const st = (this.mirrors ??= new Map()).get(rel);
    if (st === "here") return rel;
    if (!st) {
      this.mirrors.set(rel, "wanted");
      (this.mirrorWanted ??= new Map()).set(rel, { machine, path });
    }
    return null;
  }

  // A deferred image being materialized on the host or a remote file on its way here.
  imagePending(path) {
    if (!path) return false;
    if (isLazyImage(path)) {
      const hit = this.lazyResolved?.get(path);
      if (hit?.path && !isLazyImage(hit.path)) return this.imagePending(hit.thumbPath || hit.path);
      const st = this.lazyState?.get(path);
      return st === "wanted" || st === "loading" || st === "retry";
    }
    if (!this.remoteMachine() || !this.remoteHome) return Boolean(this.remoteMachine());
    const st = this.mirrors?.get(homeRel(path, this.remoteHome) ?? "");
    return st === "wanted" || st === "loading";
  }

  /** Caps `lazyResolved` and `lazyState` to 512 entries so long sessions stay memory-bounded. */
  rememberLazyResolved(ref, mat) {
    const map = (this.lazyResolved ??= new Map());
    if (map.has(ref)) map.delete(ref);
    map.set(ref, mat);
    while (map.size > 512) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
      if (this.lazyState?.get(oldest) === "ready") this.lazyState.delete(oldest);
    }
    if (this.lazyState && this.lazyState.size > 512) {
      for (const [k, v] of this.lazyState) {
        if (this.lazyState.size <= 512) break;
        if (v === "ready" || v === "failed") this.lazyState.delete(k);
      }
    }
  }

  /** Drops lazy-image client cache entries owned by trimmed timeline items. */
  forgetLazyForItem(it) {
    if (!it?.id) return;
    const prefix = `lazy-img://${it.id}/`;
    const dropRef = (ref) => {
      this.lazyResolved?.delete(ref);
      this.lazyState?.delete(ref);
      this.lazyWanted?.delete(ref);
      this.lazyRetries?.delete(ref);
    };
    const arr = it.kind === "user" ? it.imagePaths : it.kind === "tool" ? it.images : null;
    if (Array.isArray(arr)) {
      for (const p of arr) if (isLazyImage(p)) dropRef(p);
    }
    if (this.lazyResolved) for (const k of [...this.lazyResolved.keys()]) if (k.startsWith(prefix)) dropRef(k);
    if (this.lazyState) for (const k of [...this.lazyState.keys()]) if (k.startsWith(prefix)) dropRef(k);
  }

  /** Schedules a short post-paint flush so newly visible lazy thumbnails start loading immediately. */
  scheduleLazyFlush(cx) {
    if (this.lazyFlushPending) return;
    this.lazyFlushPending = true;
    cx.timer.after(25, (cx) => {
      this.lazyFlushPending = false;
      if (this.lazyWanted?.size && !this.lazyLoading && this.conn.status === "connected") {
        this.loadLazyImages(cx);
      }
    });
  }

  /** Materializes a small batch of refs immediately (guarded by snapshot generation). */
  async materializeLazyBatch(refs, mode = "full", gen = this.lazyGen ?? 0) {
    const clean = refs.filter((r) => isLazyImage(r)).slice(0, 16);
    if (!clean.length || this.conn.status !== "connected") return {};
    (this.lazyState ??= new Map());
    for (const ref of clean) {
      this.lazyWanted?.delete(ref);
      if (this.lazyState.get(ref) !== "ready") this.lazyState.set(ref, "loading");
    }
    try {
      const d = await this.conn.req("materialize_images", { refs: clean, mode }, 30_000);
      if (gen !== (this.lazyGen ?? 0)) return {};
      const res = d?.resolved ?? {};
      for (const ref of clean) {
        const mat = res[ref];
        if (mat?.path) {
          this.rememberLazyResolved(ref, mat);
          this.lazyState.set(ref, "ready");
          this.lazyRetries?.delete(ref);
        } else {
          this.lazyState.set(ref, "failed");
        }
      }
      return res;
    } catch (e) {
      if (gen !== (this.lazyGen ?? 0)) return {};
      const msg = message(e);
      for (const ref of clean) {
        if (/Unknown op/.test(msg)) this.lazyState.set(ref, "failed");
        else if (this.lazyState.get(ref) === "loading") this.lazyState.delete(ref);
      }
      this.log(`materialize_images: ${msg}`);
      return {};
    }
  }

  /** Materializes one lazy ref immediately (used for Zoom / Copy to clipboard). */
  async materializeLazyOne(ref, mode = "full") {
    const hit = this.lazyResolved?.get(ref);
    if (hit?.path && !isLazyImage(hit.path)) return hit;
    const gen = this.lazyGen ?? 0;
    const res = await this.materializeLazyBatch([ref], mode, gen);
    return res[ref] ?? null;
  }

  /** Batched on-demand materialization of viewport/gallery lazy images (max 8 refs per RPC, LIFO, generation-guarded, transient retry). */
  loadLazyImages(cx) {
    if (this.lazyLoading || !this.lazyWanted?.size || this.conn.status !== "connected") return;
    const gen = this.lazyGen ?? 0;
    const all = [...this.lazyWanted];
    const batch = all.slice(-8).reverse();
    for (const ref of batch) this.lazyWanted.delete(ref);
    if (!batch.length) return;
    this.lazyLoading = true;
    (this.lazyState ??= new Map());
    (this.lazyRetries ??= new Map());
    for (const ref of batch) this.lazyState.set(ref, "loading");
    cx.spawn(async (cx) => {
      try {
        const d = await this.conn.req("materialize_images", { refs: batch, mode: "thumb" }, 30_000);
        if (gen !== (this.lazyGen ?? 0)) return;
        const res = d?.resolved ?? {};
        for (const ref of batch) {
          const mat = res[ref];
          if (mat?.path) {
            this.rememberLazyResolved(ref, mat);
            this.lazyState.set(ref, "ready");
            this.lazyRetries.delete(ref);
          } else {
            this.lazyState.set(ref, "failed");
          }
        }
      } catch (e) {
        if (gen !== (this.lazyGen ?? 0)) return;
        const msg = message(e);
        if (/Unknown op/.test(msg)) {
          for (const ref of batch) this.lazyState.set(ref, "failed");
          for (const ref of this.lazyWanted) this.lazyState.set(ref, "failed");
          this.lazyWanted.clear();
        } else {
          // Transient timeout / reconnect error: allow up to 2 bounded retries with backoff.
          for (const ref of batch) {
            const tries = (this.lazyRetries.get(ref) ?? 0) + 1;
            this.lazyRetries.set(ref, tries);
            if (tries <= 2) {
              this.lazyState.set(ref, "retry");
              cx.timer.after(1500 * tries, (cx) => {
                if (gen !== (this.lazyGen ?? 0)) return;
                if (this.lazyState?.get(ref) === "retry") {
                  this.lazyState.set(ref, "wanted");
                  (this.lazyWanted ??= new Set()).add(ref);
                  this.scheduleLazyFlush(cx);
                }
              });
            } else {
              this.lazyState.set(ref, "failed");
            }
          }
        }
        this.log(`materialize_images: ${msg}`);
      } finally {
        if (gen === (this.lazyGen ?? 0)) {
          this.lazyLoading = false;
          this.debug.mark();
          cx.notify();
          if (this.lazyWanted?.size && this.conn.status === "connected") {
            this.loadLazyImages(cx);
          }
        }
      }
    });
  }

  /**
   * Ensures a single remote file is mirrored locally (bounded chunked transfer
   * up to 20 MiB, deduplicated per `rel`). Returns `"here" | "too_large" | "failed"`.
   */
  mirrorOne(rel, machine, path, cx) {
    const cur = (this.mirrors ??= new Map()).get(rel);
    if (cur === "here") return Promise.resolve("here");
    const existing = (this.mirrorInFlight ??= new Map()).get(rel);
    if (existing) return existing;
    this.mirrors.set(rel, "loading");
    const local = `${appHome().replace(/\/+$/, "")}/${rel}`;
    const MAX_MIRROR_BYTES = 20 * 1024 * 1024;
    const CHUNK_BYTES = 4 * 1024 * 1024;
    const work = (async () => {
      try {
        if ((await exec("test", ["-f", local])).code !== 0) {
          const statRes = await exec(
            "/bin/sh",
            ["-c", '[ -f "$1" ] || exit 3; sz=$(wc -c < "$1" | tr -d " "); [ "$sz" -gt 0 ] || exit 3; [ "$sz" -le 20971520 ] || exit 4; printf "%s\n" "$sz"', "sh", path],
            { on: machine, timeout: 30000 },
          );
          if (statRes.code === 4) {
            this.mirrors.set(rel, "too_large");
            return "too_large";
          }
          if (statRes.code !== 0) {
            throw new Error(statRes.code === 3 ? "not there" : (statRes.stderr || "").trim() || `exit ${statRes.code}`);
          }
          const totalBytes = Number(statRes.stdout.trim());
          if (!Number.isFinite(totalBytes) || totalBytes <= 0 || totalBytes > MAX_MIRROR_BYTES) {
            this.mirrors.set(rel, "too_large");
            return "too_large";
          }
          let bytes;
          if (totalBytes <= CHUNK_BYTES) {
            const r = await exec("/bin/sh", ["-c", '[ -f "$1" ] || exit 3; base64 < "$1"', "sh", path], { on: machine, timeout: 60000 });
            if (r.code !== 0) throw new Error((r.stderr || "").trim() || `exit ${r.code}`);
            bytes = Buffer.from(r.stdout.replace(/\s+/g, ""), "base64");
          } else {
            const chunks = [];
            const count = Math.ceil(totalBytes / CHUNK_BYTES);
            for (let i = 0; i < count; i++) {
              const r = await exec(
                "/bin/sh",
                ["-c", 'dd if="$1" bs=4194304 skip="$2" count=1 2>/dev/null | base64', "sh", path, String(i)],
                { on: machine, timeout: 60000 },
              );
              if (r.code !== 0) throw new Error((r.stderr || "").trim() || `chunk ${i} exit ${r.code}`);
              chunks.push(Buffer.from(r.stdout.replace(/\s+/g, ""), "base64"));
            }
            bytes = Buffer.concat(chunks);
          }
          if (!bytes.length || bytes.length > MAX_MIRROR_BYTES) {
            throw new Error("invalid mirrored byte length");
          }
          await fs.mkdir(local.slice(0, local.lastIndexOf("/")), { recursive: true });
          await fs.writeFile(local, bytes);
        }
        this.mirrors.set(rel, "here");
        return "here";
      } catch (e) {
        if (this.mirrors.get(rel) !== "too_large") this.mirrors.set(rel, "failed");
        this.log(`${machine}:${path}: ${message(e)}`);
        return this.mirrors.get(rel) === "too_large" ? "too_large" : "failed";
      } finally {
        this.mirrorInFlight.delete(rel);
        this.debug.mark();
        cx?.notify?.();
      }
    })();
    this.mirrorInFlight.set(rel, work);
    return work;
  }

  /**
   * Materializes (if lazy) and mirrors (if remote) a single image, returning a
   * verified local path ONLY once the local copy actually exists.
   */
  async ensureLocalImage(path, cx, { full = true } = {}) {
    if (!path) return { ok: false, reason: "missing", path: null, rel: null, localPath: null };
    if (isLazyImage(path)) {
      const mat = await this.materializeLazyOne(path, full ? "full" : "thumb");
      if (!mat?.path || isLazyImage(mat.path)) {
        return { ok: false, reason: "materialize_failed", path: null, rel: null, localPath: null };
      }
      path = full ? mat.path : (mat.thumbPath || mat.path);
    }
    const machine = this.remoteMachine();
    if (!machine) {
      const rel = homeRel(path, appHome());
      return {
        ok: Boolean(rel),
        reason: rel ? null : "outside_app_home",
        path,
        rel,
        localPath: rel ? `${appHome().replace(/\/+$/, "")}/${rel}` : null,
      };
    }
    if (!this.remoteHome) return { ok: false, reason: "no_remote_home", path, rel: null, localPath: null };
    const rel = homeRel(path, this.remoteHome);
    if (!rel) return { ok: false, reason: "outside_app_home", path, rel: null, localPath: null };
    const status = await this.mirrorOne(rel, machine, path, cx);
    if (status === "here") {
      return { ok: true, reason: null, path, rel, localPath: `${appHome().replace(/\/+$/, "")}/${rel}` };
    }
    return { ok: false, reason: status, path, rel: null, localPath: null };
  }

  // Copies the wanted files of the host's machine here (bounded chunked transfer up to 20 MB each),
  // then redraws. One already here (an earlier open) isn't fetched again.
  loadMirrors(cx) {
    const want = [...this.mirrorWanted];
    this.mirrorWanted.clear();
    if (!want.length) return;
    cx.spawn(async (cx) => {
      for (const [rel, { machine, path }] of want) {
        await this.mirrorOne(rel, machine, path, cx);
      }
      this.debug.mark();
      cx.notify();
    });
  }

  // A file of this computer's (a pasted, picked, or dropped image/file) for a host on another machine:
  // sent beside the host's terminal there (hc put, at most 8 MB), and its path there.
  async putForHost(path, what = "image") {
    const target = hostTerminal(this.chat)?.address ?? this.view;
    if (!target) throw new Error("the chat's host isn't running");
    const r = await hc(["put", target, path, "--json"]);
    if (r.code !== 0) throw new Error(`couldn't send the ${what} to ${machineOf(target)}: ${(r.stderr || r.stdout).trim()}`);
    const landed = JSON.parse(r.stdout)?.path;
    if (!landed) throw new Error(`hc put said nothing of where the ${what} landed`);
    return landed;
  }

  loadSizes(cx) {
    const want = [...this.svgWanted];
    this.svgWanted.clear();
    for (const p of want) this.svgSizes.set(p, null);
    cx.spawn(async (cx) => {
      for (const p of want) {
        try {
          // Another machine's file: its copy here.
          const rel = this.remoteMachine() ? this.imageRel(p) : null;
          const sz = await readSvgSize(rel ? `${appHome().replace(/\/+$/, "")}/${rel}` : p);
          if (sz) this.svgSizes.set(p, sz);
        } catch {}
      }
      cx.notify();
    });
  }

  // ---- find in the chat (find.js) ----------------------------------------------

  /** @param {import("gpui-kit").Context} cx */
  openFind(cx) {
    if (!this.find) this.find = new Find((cx) => this.findQuery(cx));
    this.find.focus();
    this.debug.mark();
    cx.notify();
  }

  /** @param {import("gpui-kit").Context} cx */
  closeFind(cx) {
    this.find = null;
    this.syncCode(cx);
    this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  /** @param {string} a @param {import("gpui-kit").Context} cx */
  findAction(a, cx) {
    const f = this.find;
    if (!f) return;
    if (a === "herdrchat_find_close") return this.closeFind(cx);
    if (f.step(a === "herdrchat_find_older" ? -1 : 1)) this.findGo(cx);
    cx.notify();
  }

  // The text changed: ask the host (a moment after the last key), and show the latest match.
  /** @param {import("gpui-kit").Context} cx */
  findQuery(cx) {
    const f = this.find;
    if (!f) return;
    const seq = ++f.seq;
    const q = f.query;
    f.busy = Boolean(q.trim());
    if (!q.trim()) { f.set([], 0, false); this.syncCode(cx); this.debug.mark(); cx.notify(); return; }
    this.syncCode(cx);
    cx.spawn(async (cx) => {
      await cx.sleep(150);
      if (this.find !== f || f.seq !== seq) return;
      let r;
      try {
        r = await this.req("search", { query: q }, cx);
      } catch {
        r = searchLoaded(this.store.items, q); // a host from before `search`: what's loaded here
      }
      if (this.find !== f || f.seq !== seq) return;
      f.set(r?.matches ?? [], r?.total ?? 0, Boolean(r?.capped));
      f.busy = false;
      this.findGo(cx);
      this.debug.mark();
      cx.notify();
    });
  }

  // Bring the current match into view: older history paged in until it's here,
  // the work group holding it opened, its row marked and scrolled to.
  /** @param {import("gpui-kit").Context} cx */
  findGo(cx) {
    const f = this.find;
    const m = f?.current;
    if (!f || !m) return;
    const seq = ++f.goSeq;
    cx.spawn(async (cx) => {
      while (!this.store.get(m.id) && this.store.hasOlder && this.store.items.length) {
        f.busy = true;
        cx.notify();
        try {
          const d = await this.req("history", { before: this.store.items[0].id, limit: 500 }, cx);
          this.timeline.prepended();
          this.store.prepend(d?.items ?? [], d?.hasOlder);
        } catch (e) {
          this.flash(`history: ${message(e)}`, cx);
          break;
        }
        if (this.find !== f || f.goSeq !== seq) return;
      }
      f.busy = false;
      /** @type {any[]} */
      const rows = buildRows(this.store.items, this.store.state, { plainMode: this.isPlainMode() });
      const r = rows.find((x) => x.id === m.id || (x.kind === "group" && x.items.some((/** @type {any} */ it) => it.id === m.id)));
      f.rowId = r?.id ?? null;
      if (r?.kind === "group" && !(this.groups.get(r.id) ?? defaultOpen(r))) this.groups.set(r.id, true);
      if (r) this.timeline.reveal(r.id);
      this.debug.mark();
      cx.notify();
    });
  }

  // Live session resolver for interlinks (`t242` -> clickable tab/space link).
  // Outside render: refreshes from host state at most once per SESSION_INDEX_MS.
  // Inside render: reads the cached snapshot only so ChatView/CodeView stay off global
  // agents()/terminals()/spaces()/panes() subscriptions and out of FFI stalls mid-frame.
  sessionIndex() {
    if (this.sharedChat) return NO_SESSIONS;
    if (this._inFrame) return this.cachedSessionIndex();
    const now = Date.now();
    if (this.sessionIdx && now - this.sessionIdx.at < SESSION_INDEX_MS) return this.sessionIdx.index;
    const currentAddress = this.view ?? this._snapHost()?.address ?? null;
    const currentSpace = this.place?.space ?? null;
    const currentMachine = this.remoteMachine() ?? (currentAddress ? machineOf(currentAddress) : null);
    const index = buildChatSessionIndex({
      agents: this._snapAgents(),
      terminals: this._snapTerminals(),
      spaces: this._snapSpaces(),
      panes: this._snapPanes(),
      currentSpace,
      currentMachine,
      currentAddress,
      cache: RECENT_SESSIONS,
      now,
    });
    this.sessionIdx = { at: now, index };
    this.sessionIdxGen++;
    return index;
  }

  /** Render-safe read of the latest cached session index (never invokes host FFI during render). */
  cachedSessionIndex() {
    if (this.sharedChat) return NO_SESSIONS;
    if (!this.sessionIdx || Date.now() - this.sessionIdx.at >= SESSION_INDEX_MS) {
      this._sessionIndexWanted = true;
    }
    return this.sessionIdx ? this.sessionIdx.index : NO_SESSIONS;
  }

  /** True when retained markdown blocks exist and may carry session short-code links. */
  hasRetainedSessionCandidates() {
    if (this.sharedChat || !this.codeViews?.size) return false;
    const codeVer = this.code.version;
    if (this._retainedSessCache?.codeVer === codeVer) return Boolean(this._retainedSessCache.hasCandidate);
    return true;
  }

  /** @param {string} text @returns {string} */
  linkSessionText(text) {
    if (this.sharedChat || !text || !extractSessionTokens(text).length) return text;
    return linkSessions(text, this.cachedSessionIndex().resolve);
  }

  /** @param {string} text @returns {string} */
  sessionSigFor(text) {
    if (this.sharedChat || !text) return "";
    if (!extractSessionTokens(text).length) return "";
    return this.sessionIndex().signatureFor(text);
  }

  /** Computes a combined signature across retained markdown blocks that reference sessions. */
  retainedSessionSig() {
    if (this.sharedChat || !this.codeViews?.size) return "";
    const codeVer = this.code.version;
    const hit = this._retainedSessCache;
    if (hit && hit.codeVer === codeVer) {
      if (!hit.hasCandidate) return "";
      this.sessionIndex();
      if (hit.gen === this.sessionIdxGen) return hit.sig;
    }
    let idx = null;
    let hasCandidate = false;
    const parts = [];
    for (const [key, entry] of this.codeViews.entries()) {
      const md = entry?.props?.markdown;
      if (typeof md !== "string" || !md) continue;
      if (!entry?.props?.sessionKey && !extractSessionTokens(md).length) continue;
      hasCandidate = true;
      idx ??= this.sessionIndex();
      const sig = idx.signatureFor(md);
      if (sig) parts.push(`${key}=${sig}`);
    }
    const sig = parts.join(";");
    this._retainedSessCache = { codeVer, hasCandidate, gen: this.sessionIdxGen, sig };
    return sig;
  }

  /** Jumps directly to another Herdr session (`t242`, `omac/t12`), honoring Chat vs Terminal face.
   *  @param {string} address @param {import("gpui-kit").Context} cx @param {{ nested?: boolean }} [opts] */
  openSession(address, cx, { nested = false } = {}) {
    if (this.sharedChat) {
      this.flash("Session links stay on the host PC", cx, nested);
      return;
    }
    const plan = resolveSessionTarget(address, {
      agents: agents(),
      terminals: terminals(),
      spaces: spaces(),
      panes: panes(),
      chatPanes: /** @type {Record<string, string> | null} */ (shared(SHOWS)),
      chatViews: /** @type {Record<string, string> | null} */ (shared(VIEW_PANES)),
      chatFaces: /** @type {Record<string, any> | null} */ (shared("herdr-chat.faces")),
    });
    if (!plan.ok) {
      this.flash(plan.reason, cx, nested);
      return;
    }
    if (this.peekMode) this.closePeek();
    for (const [cmd, args] of plan.commands) run(cmd, args);
    this.debug.mark();
    this.notifyChat(cx, nested);
  }

  // A link in an answer: a file link (rich.js linkPaths, `file://…`, or a
  // relative/absolute path) opens in Herdr's files viewer (else an editor), as
  // a tool's path does, once it's there; HTTP(S) links go to the system.
  /** @param {string} url @param {import("gpui-kit").Context} cx @param {{ nested?: boolean }} [opts] */
  onLink(url, cx, { nested = false } = {}) {
    const bang = runLink(url);
    if (bang) return this.askRun([bang], cx, nested);
    const sess = sessionLink(url);
    if (sess) return this.openSession(sess.address, cx, { nested });
    const f = fileLink(url);
    if (f) return this.openFile(f.path, f.line, cx, { mustExist: true, anchor: f.anchor, nested });
    if (/^https?:\/\//i.test(url)) {
      const opener = /** @type {{ command?: string[] } | null} */ (shared("inapse-spaces.open-url"));
      if (Array.isArray(opener?.command) && opener.command.length > 0) {
        const me = this.myPane();
        const sp = me ? spaces().find((x) => x.tabs.some((tb) => tb.id === me.tab))?.id ?? null : null;
        const cmd = opener.command;
        const args = [...cmd.slice(1), url, ...(sp ? ["--space", sp] : [])];
        cx.spawn(async (cx) => {
          try {
            const r = await exec(cmd[0], args, { timeout: 25000 });
            // 0 = opened in space browser, 4 = explicitly refused & notified by OmaRelay (never double-open externally)
            if (r?.code === 0 || r?.code === 4) return;
          } catch {}
          cx.open_url(url);
        });
        return;
      }
      return cx.open_url(url);
    }
    this.flash(`Can't open link: ${url}`, cx, nested);
  }

  // ---- `!` commands in answers (bang.js) -------------------------------------------

  /** Whether the agent is actively mid-turn (either host state or attached terminal status). */
  isWorking() {
    return this.store.working() || this.viewStatus === "working";
  }

  /** Whether `!` shell commands can execute directly inside this chat (terminal views or native Pi RPC). */
  supportsBang() {
    return Boolean(this.view) || this.caps()?.bash === true;
  }

  /** Whether a user-initiated `!cmd` / `!!cmd` bash card is currently running. */
  hasRunningBang() {
    return this.store.items.some((i) => i.kind === "tool" && i.status === "running" && String(i.toolCallId ?? "").startsWith("you-bash"));
  }

  /** Returns `{ external: true, mainHome, ... }` when running inside a standalone companion pop-out OS window. */
  externalHost() {
    try {
      const raw = shared("inapse-spaces.ext-host");
      if (raw && typeof raw === "object" && raw.external === true && typeof raw.mainHome === "string" && raw.mainHome) {
        return raw;
      }
    } catch {}
    return null;
  }

  /** Whether `!` commands should spawn a standalone OS terminal window instead of `tab.new` (e.g. Jarvis F10 pop-out). */
  usesTerminalWindow() {
    return shouldSpawnTerminalWindow(layout(), this.externalHost(), this.popoutMode);
  }

  // What the answers' run bars and links do: where a `!` command can run.
  // `here`: the agent's name when it can run there (terminal views or native Pi RPC bash), else null (a new tab only).
  bangTarget() {
    return {
      here: this.supportsBang() ? this.providerName() : null,
      remote: this.remoteMachine() ?? (this.view ? machineOf(this.view) : null),
      working: this.isWorking(),
      terminalWindow: this.usesTerminalWindow(),
      stateOf: (/** @type {string[]} */ cmds, /** @type {string | null} */ barKey, /** @type {string | null} */ messageId) =>
        this.bangState(cmds, barKey, messageId),
      run: (/** @type {string[]} */ cmds, /** @type {string} */ where, /** @type {any} */ cx, /** @type {{ queue?: boolean, barKey?: string, clicks?: number | null } | undefined} */ opts) =>
        this.runBang(cmds, where, cx, opts),
    };
  }

  /** Storage key for persisted executed-command hashes (prefers terminal address so reopening the same session preserves checkmarks). */
  ranBangsKey() {
    return this.view || this.viewAttach || this.chat;
  }

  /** Lazily loads persisted executed-command hashes once `this.view` / `this.viewAttach` is known. */
  ensurePersistedRanBangs() {
    const k = this.ranBangsKey();
    if (this.ranBangsLoadedKey !== k) {
      this.ranBangsLoadedKey = k;
      this.persistedRanBangs = { ...readRanBangs(k), ...this.persistedRanBangs };
    }
    return k;
  }

  /** Records a `!` command run under its bar's mark, or an inline link's (runMarkKey: hashes only, never command text). */
  markBangRan(commands, where, { barKey = null, queued = false } = {}) {
    const k = this.ensurePersistedRanBangs();
    const hash = runMarkKey(commands, barKey);
    this.ranBangs.set(hash, { where, queued: Boolean(queued) });
    if (!queued) {
      this.persistedRanBangs[hash] = where;
      writeRanBangs(k, this.persistedRanBangs);
    }
  }

  /** Execution state for a `!` command bar or inline link: `{ ran, queued?, where }` or null. */
  bangState(commands, barKey = null, messageId = null) {
    this.ensurePersistedRanBangs();
    const hash = runMarkKey(commands, barKey);
    const mem = this.ranBangs.get(hash) ?? null;
    if (mem && !mem.queued) return { ran: true, where: mem.where };
    const auto = findAutoRan(this.store.state.items, messageId, commands);
    if (auto) {
      if (mem?.queued || !this.persistedRanBangs[hash]) {
        this.markBangRan(commands, auto.where, { barKey, queued: false });
      }
      return auto;
    }
    const saved = this.persistedRanBangs[hash] ?? null;
    if (saved) return { ran: true, where: saved };
    if (mem?.queued) return { ran: false, queued: true, where: mem.where };
    return null;
  }

  // An inline `! command` was clicked: the card above the composer asks where to run it.
  /** @param {string[]} commands @param {any} cx @param {boolean} [nested] */
  askRun(commands, cx, nested = false) {
    this.runAsk = { commands, at: Date.now() };
    this.debug.mark();
    this.notifyChat(cx, nested);
  }

  /** Forwards a `tab.new` / `space.new` command to Main Herdr and raises it so interactive prompts (sudo) are visible. */
  forwardRunTabToMain(mainHome, cmdName, cmdArgs, cx) {
    const argv = [`HERDR_APP_HOME=${mainHome}`, "herdr-app", "do", cmdName, JSON.stringify(cmdArgs)];
    const runForward = async (cx2) => {
      try {
        const r = await exec("env", argv, { timeout: 10000 });
        if (r.code !== 0) {
          this.flash(`Could not open run tab: ${(r.stderr || r.stdout || "").trim() || `exit ${r.code}`}`, cx2);
          return;
        }
        try {
          const cfgText = await fs.readFile(`${mainHome}/mods/inapse-spaces/config.json`, "utf8").catch(() => null);
          const cfg = cfgText ? JSON.parse(cfgText) : null;
          const checkout = typeof cfg?.checkout === "string" && cfg.checkout.startsWith("/")
            ? cfg.checkout
            : `${home()}/.local/share/omarelay/current`;
          const python3 = typeof cfg?.python3 === "string" && cfg.python3.startsWith("/") ? cfg.python3 : "python3";
          await exec(python3, [`${checkout}/scripts/popout_window.py`, "focus-main", "--main-home", mainHome], { timeout: 8000 });
        } catch {}
      } catch (e) {
        this.flash(`Could not open run tab: ${message(e)}`, cx2);
      }
    };
    if (cx?.spawn) cx.spawn(runForward);
    else void runForward(cx);
  }

  /** Spawns a visible interactive OS terminal window running `commands` in `folder` (used in pop-out chats like Jarvis). */
  spawnRunTerminal(commands, folder, cx, { onFallback = null } = {}) {
    const cmd = pickSpawnTerminalCommand({
      script: terminalScript(commands),
      cwd: folder ?? home(),
      platform: os.platform(),
    });
    const launch = async (cx2) => {
      try {
        const r = await exec(cmd.program, cmd.args, { timeout: 15000 });
        if (r.code === 0) return;
        if (onFallback && onFallback(cx2) !== false) return;
        const why = String(r.stderr || r.stdout || "").trim().split("\n").pop() || `exit ${r.code}`;
        this.flash(`Could not open terminal: ${why}`, cx2);
      } catch (e) {
        if (onFallback && onFallback(cx2) !== false) return;
        this.flash(`Could not open terminal: ${message(e)}`, cx2);
      }
    };
    if (cx?.spawn) cx.spawn(launch);
    else void launch(cx);
  }

  /** Opens a new terminal tab (or spawns a standalone terminal window from pop-outs) to run `commands`. */
  openRunTab(commands, space, folder, cx, opts = {}) {
    const me = this.myPane();
    const sp = space ?? (me ? spaces().find((x) => x.tabs.some((tb) => tb.id === me.tab))?.id ?? null : null);
    const dir = folder ?? this.cwd ?? this.store.state.cwd ?? null;
    const remote = this.remoteMachine() ?? (this.view ? machineOf(this.view) : null);
    const extHost = this.externalHost();
    const tabArgs = { name: "run", ...(sp ? { space: sp } : {}), ...(dir ? { folder: dir } : {}), argv: ["bash", "-c", tabScript(commands)] };
    this.lastRun = { where: "tab", commands, at: Date.now() };
    this.markBangRan(commands, "tab", { barKey: opts?.barKey ?? null, queued: false });
    if (this.usesTerminalWindow()) {
      if (!remote) {
        this.spawnRunTerminal(commands, dir, cx, {
          onFallback: (cx2) => {
            if (extHost?.mainHome) { this.forwardRunTabToMain(extHost.mainHome, "tab.new", tabArgs, cx2); return true; }
            if (hasTabBlock(layout())) { run("tab.new", tabArgs); return true; }
            return false;
          },
        });
      } else if (extHost?.mainHome) {
        this.forwardRunTabToMain(extHost.mainHome, "tab.new", tabArgs, cx);
      } else {
        run("tab.new", tabArgs);
      }
    } else {
      run("tab.new", tabArgs);
    }
    cx?.notify?.();
  }

  /** Opens a new terminal tab (or spawned terminal window from pop-outs) on this computer for a remote session's command. */
  openLocalRunTab(commands, cx, opts = {}) {
    this.lastRun = { where: "local", commands, at: Date.now() };
    this.markBangRan(commands, "local", { barKey: opts?.barKey ?? null, queued: false });
    const remoteCwd = this.cwd ?? this.store.state.cwd ?? null;
    const localHome = home();
    const candidates = localFolderCandidates(remoteCwd, localHome);
    const argv = ["bash", "-c", tabScript(commands)];
    const extHost = this.externalHost();
    const spawnWindow = this.usesTerminalWindow();
    cx?.notify?.();
    const launchInTab = (folder, cx2) => {
      const space = pickLocalSpace(spaces(), shared("inapse-spaces.history"));
      if (extHost?.mainHome) {
        if (space) this.forwardRunTabToMain(extHost.mainHome, "tab.new", { name: "run", space, ...(folder ? { folder } : {}), argv }, cx2);
        else this.forwardRunTabToMain(extHost.mainHome, "space.new", { machine: "", tab: "run", ...(folder ? { folder } : {}), argv }, cx2);
        return true;
      }
      if (!hasTabBlock(layout())) return false;
      if (space) run("tab.new", { name: "run", space, ...(folder ? { folder } : {}), argv });
      else run("space.new", { machine: "", tab: "run", ...(folder ? { folder } : {}), argv });
      return true;
    };
    const launch = (folder, cx2) => {
      if (spawnWindow) {
        this.spawnRunTerminal(commands, folder, cx2, { onFallback: (cx3) => launchInTab(folder, cx3) });
      } else {
        launchInTab(folder, cx2);
      }
    };
    if (!cx?.spawn || candidates.length <= 1) {
      launch(candidates[0] ?? localHome ?? null, cx);
      return;
    }
    cx.spawn(async (cx2) => {
      let folder = localHome || null;
      try {
        const r = await exec("/bin/sh", ["-c", 'for d in "$@"; do [ -d "$d" ] && { printf %s "$d"; exit 0; }; done; exit 1', "sh", ...candidates], { timeout: 5000 });
        if (r.code === 0 && r.stdout.trim()) folder = r.stdout.trim();
      } catch {}
      launch(folder, cx2);
    });
  }

  // Runs `commands` (one run: in order, stopping at the first that fails) in the agent, a new tab, or locally on this computer,
  // queueing into the follow-up lane while the agent is working (unless `opts.queue === false` for a tab).
  /** @param {string[]} commands @param {string} where "agent" | "tab" | "local" @param {any} cx @param {{ queue?: boolean | null, barKey?: string, clicks?: number | null }} [opts] */
  runBang(commands, where, cx, opts = {}) {
    // Which button ran it, and how (the click count GPUI gave; keyboard activation counts as a click): never the command.
    this.log(`run ${where}: ${opts.barKey ? `bar ${opts.barKey}` : "the run card"}${opts.clicks != null ? ` (clicks ${opts.clicks})` : ""}`);
    this.runAsk = null;
    const name = this.providerName();
    const working = this.isWorking();
    if (where === "local") {
      this.openLocalRunTab(commands, cx, { barKey: opts.barKey ?? null });
      return;
    }
    if (where === "agent") {
      const line = bangLine(commands);
      if (!this.supportsBang() || line === null) return;
      if (this.viewStatus === "blocked" || this.store.state.dialog) return this.flash(`${name} is asking something: answer it first`, cx);
      const shouldQueue = opts.queue === true || (opts.queue !== false && working);
      this.lastRun = { where, commands, queued: shouldQueue, at: Date.now() };
      this.markBangRan(commands, "agent", { barKey: opts.barKey ?? null, queued: shouldQueue });
      this.timeline.toBottom();
      if (shouldQueue) {
        this.fire("send", { text: `!${line}`, mode: "followUp", echo: false }, cx, (d, cx) => {
          if (d?.disposition === "queued") this.flash(`Queued in ${name} (after this turn)`, cx);
        });
      } else {
        // No bubble: the agent's own records show the run (a command card), once it's typed.
        this.fire("send", { text: `!${line}`, mode: "auto", echo: false }, cx);
      }
      return;
    }
    const me = this.myPane();
    const space = me ? spaces().find((sp) => sp.tabs.some((tb) => tb.id === me.tab))?.id ?? null : null;
    const folder = this.cwd ?? this.store.state.cwd ?? null;
    const shouldQueue = opts.queue === true || (opts.queue !== false && working);
    if (shouldQueue) {
      this.lastRun = { where, commands, queued: true, at: Date.now() };
      this.markBangRan(commands, "tab", { barKey: opts.barKey ?? null, queued: true });
      this.fire("queue_tab", { commands, space, folder }, cx, (d, cx) => {
        if (d?.disposition === "queued") this.flash("Queued in a new tab (after this turn)", cx);
      });
      return;
    }
    this.openRunTab(commands, space, folder, cx, { barKey: opts.barKey ?? null });
  }

  // The card for an inline `! command`: run or queue it here or in a new tab (Esc or × closes it).
  /** @param {any} t */
  runCard(t) {
    const ask = this.runAsk;
    if (!ask) return null;
    const here = this.supportsBang() ? this.providerName() : null;
    const remote = this.remoteMachine() ?? (this.view ? machineOf(this.view) : null);
    const working = this.isWorking();
    const terminalWindow = this.usesTerminalWindow();
    const line = bangLine(ask.commands);
    const st = this.bangState(ask.commands);
    const ranHere = Boolean(st?.ran && st.where === "agent");
    const ranTab = Boolean(st?.ran && st.where === "tab");
    const ranLocal = Boolean(st?.ran && st.where === "local");
    const btn = (/** @type {string} */ id, /** @type {string} */ label, /** @type {boolean} */ primary, /** @type {(cx: any) => void} */ fn, /** @type {boolean} */ done = false) =>
      h_flex().id(id).h(28).px(12).gap(6).items_center().rounded(7).cursor_pointer()
        .border_1().border_color(done ? alpha(t.ansi2, 0.55) : primary ? t.solid : t.input)
        .bg(done ? alpha(t.ansi2, 0.14) : primary ? t.solid : t.raised)
        .text_color(done ? t.ansi2 : primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium()
        .hover((s) => s.opacity(0.88)).on_click((_e, cx) => fn(cx))
        .when(done, (e) => e.child(icon("check", 12).text_color(t.ansi2)))
        .child(label);
    return v_flex().gap(8).p(12).rounded(10).border_1().border_color(t.border).bg(t.popover)
      .child(h_flex().gap(8).items_center()
        .child(icon(working ? "clock" : "terminal", 13).text_color(t.muted))
        .child(div().flex_1().min_w(0).text_size(13).font_semibold().child(working ? "Queue or run this command?" : "Run this command?"))
        .child(div().id("run-cancel").cursor_pointer().text_size(11).text_color(t.dim).hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => { this.runAsk = null; cx.notify(); }).child("Esc")))
      .child(div().px(10).py(6).rounded(7).bg(t.background).border_1().border_color(t.border).font_family(monoFont()).text_size(12.5)
        .child(`! ${line ?? ask.commands.join(" && ")}`))
      .child(h_flex().gap(8).flex_wrap()
        .when(Boolean(here) && line !== null, (e) => e.child(btn(
          "run-ask-here",
          working ? `Queue in ${here}` : `Run in ${here}`,
          true,
          (cx) => this.runBang(ask.commands, "agent", cx, { queue: working }),
          ranHere,
        )))
        // a new tab/terminal opens at once, so it never waits for the turn: only the run in the agent queues
        .child(btn(
          "run-ask-tab",
          terminalWindow && !remote ? "Run in a new terminal" : "Run in a new tab",
          !here,
          (cx) => this.runBang(ask.commands, "tab", cx, { queue: false }),
          ranTab,
        ))
        .when(Boolean(remote), (e) => e.child(btn(
          "run-ask-local",
          terminalWindow ? "Run locally in terminal" : "Run locally in new tab",
          false,
          (cx) => this.runBang(ask.commands, "local", cx, { queue: false }),
          ranLocal,
        )))
        .child(btn("run-ask-copy", "Copy", false, (cx) => { this.copy("run-ask", line ?? ask.commands.join("\n"), cx); this.runAsk = null; })));
  }

  // Non-blocking quota/usage-limit or fatal CLI error card above the composer (e.g. Antigravity's Verification Required or quota warning).
  /** @param {any} t */
  quotaCard(t) {
    const w = this.store.state.quotaWarning;
    if (!w) {
      this.dismissedQuotaId = null;
      return null;
    }
    if (this.dismissedQuotaId === w.id) return null;
    const btn = (/** @type {string} */ id, /** @type {string} */ label, /** @type {boolean} */ ghost, /** @type {string} */ what) =>
      h_flex().id(id).h(28).px(10).gap(6).items_center().rounded(7).cursor_pointer()
        .border_1().border_color(ghost ? t.border : t.input).bg(ghost ? t.surface : t.raised)
        .text_color(t.foreground).text_size(12).font_medium()
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.control(what, cx))
        .when(ghost, (e) => e.child(icon("terminal", 12.5).text_color(t.muted)))
        .child(label);
    const linkBtn = (/** @type {string} */ id, /** @type {string} */ label, /** @type {string} */ url, /** @type {boolean} */ primary) =>
      h_flex().id(id).h(28).px(10).gap(6).items_center().rounded(7).cursor_pointer()
        .border_1().border_color(primary ? t.solid : t.border)
        .bg(primary ? t.solid : t.surface)
        .text_color(primary ? t.solid_foreground : t.foreground).text_size(12).font_medium()
        .hover((s) => (primary ? s.opacity(0.88) : s.bg(t.hover)))
        .on_click((_e, cx) => this.onLink(url, cx))
        .child(icon("globe", 12.5).text_color(primary ? t.solid_foreground : t.muted))
        .child(label);
    const links = Array.isArray(w.links) ? w.links.filter((/** @type {any} */ l) => l && typeof l.label === "string" && typeof l.url === "string") : [];
    const title = w.title || "Quota reached";
    const showMessage = Boolean(w.message && w.message.trim() && w.message.trim().toLowerCase() !== title.trim().toLowerCase());
    const copyAll = quotaErrorCopyText(w);
    const selectCb = (vid, sel, meta, cx) => this.onTextSelection(vid, sel, meta, cx);
    return v_flex().id("quota-warning-card").gap(6).p(12).rounded(10).border_1()
      .border_color(alpha(t.ansi1, 0.45)).bg(alpha(t.ansi1, 0.08))
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.openMessageMenu({ it: null, text: copyAll }); })
      .child(h_flex().gap(8).items_center()
        .child(icon("alert", 14).text_color(t.ansi1))
        .child(div().flex_1().min_w(0).text_size(13).font_semibold().text_color(t.ansi1).child(title))
        .child(div().id("quota-dismiss-x").p(3).rounded(5).cursor_pointer().text_color(t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.control("quota:dismiss", cx))
          .child(icon("x", 12.5))))
      .when(showMessage, (e) => e.child(div().min_w(0).cursor_text().text_size(12.5).line_height("19px")
        .child(selectablePlain(`quota-msg-${w.id ?? "0"}`, w.message, { onSelect: selectCb }))))
      .when(Boolean(w.errorId), (e) => e.child(h_flex().gap(6).items_center().text_size(11.5).text_color(t.muted)
        .child(div().flex_none().child("Error ID:"))
        .child(div().flex_1().min_w(0).cursor_text().font_family(monoFont())
          .child(selectablePlain(`quota-errid-${w.id ?? "0"}`, w.errorId, { onSelect: selectCb })))))
      .child(h_flex().gap(8).pt(2).items_center().flex_wrap()
        .children(links.map((/** @type {{ label: string, url: string }} */ l, /** @type {number} */ idx) => linkBtn(`quota-link-${idx}`, l.label, l.url, idx === 0)))
        .when(Boolean(this.view), (e) => e.child(btn("quota-open-terminal", "Open terminal", true, "view:terminal")))
        .when(Boolean(copyAll), (e) => e.child(btn("quota-copy", this.copiedAt.has("quota:error") ? "Copied" : "Copy error", false, "quota:copy")))
        .child(div().flex_1())
        .child(btn("quota-dismiss", "Dismiss", false, "quota:dismiss")));
  }

  // Retained unsent/rejected messages right above the composer so rejected prompts are never lost.
  /** @param {any} t */
  unsentCard(t) {
    if (!this.failedSends?.length) return null;
    const dialogOpen = Boolean(this.store.state.dialog);
    const tone = dialogOpen ? (t.ansi3 ?? t.blocked) : t.ansi1;
    const countLabel = this.failedSends.some(x => x.uncertain) ? "Check message delivery" :
      this.failedSends.length === 1 ? "Message not sent" : `${this.failedSends.length} messages not sent`;
    const selectCb = (vid, sel, meta, cx) => this.onTextSelection(vid, sel, meta, cx);
    const copyCtx = { t, copy: (id, txt, cx) => this.copy(id, txt, cx), copied: (id) => this.copiedAt.has(id) };
    const btn = (id, label, { primary = false, disabled = false, ic = null, what }) => {
      let el = h_flex().id(id).flex_none().h(26).px(10).gap(5).items_center().rounded(6)
        .border_1().border_color(primary ? t.solid : t.input)
        .bg(primary ? t.solid : t.raised)
        .text_color(primary ? t.solid_foreground : t.foreground).text_size(11.5).font_medium();
      if (disabled) el = el.opacity(0.6);
      else el = el.cursor_pointer().hover((s) => s.opacity(0.86)).on_click((_e, cx) => this.control(what, cx));
      if (ic) el = el.child(ic);
      return el.child(label);
    };
    const rows = this.failedSends.map((item, idx) => {
      const sum = failedSendSummary(item);
      const retrying = this.retryingSendId === item.id;
      const reasonText = String(item.reason ?? "");
      const rowCopy = [reasonText, item.text].filter((s) => typeof s === "string" && s.trim()).join("\n\n");
      return v_flex().id(`unsent-item-${idx}`).gap(6)
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.openMessageMenu({ it: null, text: rowCopy }); })
        .when(idx > 0, (e) => e.pt(8).border_t_1().border_color(alpha(tone, 0.22)))
        .child(h_flex().w_full().min_w(0).gap(6).items_start()
          .child(div().flex_1().min_w(0).cursor_text().text_size(12).line_height("17px")
            .child(selectablePlain(`unsent-reason-${item.id}`, reasonText, { onSelect: selectCb })))
          .when(Boolean(reasonText), (e) => e.child(div().flex_none().child(copyButton(`unsent-err:${item.id}`, reasonText, copyCtx, { size: 11.5, tip: "Copy error" })))))
        .when(Boolean(sum.preview || sum.attachments.length), (e) => e.child(
          v_flex().px(10).py(7).gap(5).rounded(7).bg(t.background).border_1().border_color(alpha(t.border, 0.9))
            .when(Boolean(sum.preview), (b) => b.child(div().min_w(0).cursor_text().text_size(12.5).line_height("18px")
              .child(selectablePlain(`unsent-prev-${item.id}`, sum.preview, { onSelect: selectCb }))))
            .when(sum.attachments.length > 0, (b) => b.child(
              h_flex().gap(5).flex_wrap().children(sum.attachments.map((label, ai) =>
                div().id(`unsent-att-${idx}-${ai}`).px(6).py(1).rounded(4).bg(t.raised).border_1().border_color(t.border).text_size(10.5).text_color(t.muted).child(label),
              )),
            )),
        ))
        .child(h_flex().gap(6).items_center().flex_wrap()
          .when(!item.uncertain, el => el.child(btn(`unsent-retry-${idx}`, retrying ? "Sending…" : "Try again", {
            primary: !dialogOpen,
            disabled: retrying,
            ic: retrying ? spinner(11, !dialogOpen ? t.solid_foreground : t.foreground) : icon("rotate", 11.5),
            what: `unsent:retry:${item.id}`,
          })))
          .child(btn(`unsent-edit-${idx}`, "Edit", {
            disabled: retrying,
            ic: icon("pencil", 11),
            what: `unsent:edit:${item.id}`,
          }))
          .child(btn(`unsent-copy-${idx}`, "Copy", {
            ic: icon("copy", 11),
            what: `unsent:copy:${item.id}`,
          }))
          .child(div().flex_1())
          .child(div().id(`unsent-dismiss-${idx}`).p(4).rounded(5).cursor_pointer().text_color(t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip("Discard unsent message")
            .on_click((_e, cx) => this.control(`unsent:dismiss:${item.id}`, cx))
            .child(icon("x", 12))));
    });
    return v_flex().id("unsent-card").w_full().gap(8).p(11).rounded(10).border_1()
      .border_color(alpha(tone, 0.45)).bg(alpha(tone, 0.08))
      .child(h_flex().gap(7).items_center()
        .child(icon("alert", 13.5).text_color(tone))
        .child(div().flex_1().min_w(0).text_size(12.5).font_semibold().text_color(tone).child(countLabel))
        .when(dialogOpen, (e) => e.child(div().px(6).py(1).rounded(5).bg(alpha(tone, 0.16)).text_size(10.5).font_medium().text_color(tone).child("Answer above first"))))
      .children(rows);
  }

  // A file a tool touched or an answer linked, in Herdr's files viewer or an
  // editor (files.js). `mustExist`: a path an answer named, checked first (in
  // the chat's folder, on the space's machine).
  openFile(path, line, cx, { mustExist = false, anchor = null, nested = false } = {}) {
    if (this.sharedChat) {
      const text = line ? `${path}:${line}` : String(path ?? "");
      if (text) {
        cx.write_to_clipboard(text);
        this.flash(`Copied host path ${text}`, cx, nested);
      }
      return;
    }
    const me = this.myPane();
    const machine = this.remoteMachine();
    const cwd = this.cwd ?? this.store.state.cwd;
    let abs = resolveFilePath(path, cwd, machine ? null : this.homeDir);
    this.lastOpen = { path: abs, line: line ?? null, at: Date.now(), how: null };
    cx.spawn(async (cx) => {
      try {
        if (mustExist || abs === "~" || abs.startsWith("~/")) {
          const check = 'case "$1" in "~/"*) p="$HOME/${1#~/}" ;; "~") p="$HOME" ;; *) p="$1" ;; esac; '
            + 'if [ -f "$p" ]; then printf "f\\n%s" "$p"; elif [ -d "$p" ]; then printf "d\\n%s" "$p"; else exit 1; fi';
          const r = await exec("/bin/sh", ["-c", check, "sh", abs], machine ? { on: machine, timeout: 15000 } : { timeout: 15000 });
          let kind = null;
          if (r.code !== 0) {
            const fb = mustExist && !/^(?:\/|~)/.test(String(path ?? ""))
              ? await resolveRelativeFallback(path, cwd, machine)
              : null;
            if (fb) {
              kind = fb.kind;
              abs = fb.path;
              this.lastOpen.path = abs;
            } else if (mustExist) {
              this.lastOpen.how = "missing";
              this.flash(`No file ${tildePath(abs)}`, cx, nested);
              this.debug.mark();
              return;
            }
          } else {
            const [k, resolved] = r.stdout.split("\n");
            kind = k;
            if (resolved) {
              abs = resolved;
              this.lastOpen.path = abs;
            }
          }
          if (kind === "d") {
            const shown = openFolder({ path: abs, cwd, machine });
            if (shown) {
              this.lastOpen.how = shown.how;
              if (this.peekMode) this.closePeek();
            } else {
              const ext = machine ? null : await openExternalFolder({ path: abs });
              if (ext?.how) {
                this.lastOpen.how = ext.how;
                if (this.peekMode) this.closePeek();
              } else {
                this.lastOpen.how = "dir";
                this.flash(ext?.refused || `Folder ${tildePath(abs)}`, cx, nested);
              }
            }
            this.debug.mark();
            this.notifyChat(cx, nested);
            return;
          }
        }
        const r = await openFile({ path: abs, line, anchor, cwd, pane: me?.pane, tab: me?.tab, space: this.place?.space, machine });
        this.lastOpen.how = r.how;
        if (r.refused) this.flash(`Not in the browser: ${r.refused}`, cx, nested);
        if (r.terminal) {
          this.editorTerm = { address: r.terminal, at: Date.now(), seen: false };
        }
        if (this.peekMode && (r.how === "browser" || r.how === "default-app" || r.how === "my-files" || r.how === "better-files")) {
          this.closePeek();
        }
      } catch (e) {
        this.lastOpen.how = "failed";
        this.flash(`open ${path}: ${message(e)}`, cx, nested);
      }
      this.debug.mark();
      this.notifyChat(cx, nested);
    });
  }

  // Extension statuses: the non-empty ones, minus those hidden from the footer.
  visibleStatuses() {
    // Providers without extension widgets also publish native statuses, e.g. Codex limits.
    if (this.caps()?.extensionUi === false && this.providerId() !== "codex") return [];
    const hidden = new Set(this.prefs.hiddenStatuses);
    return this.store.state.statuses.map((x) => ({ key: x.key, spans: x.spans, text: spansText(x.spans).trim() }))
      .filter((x) => x.text && !hidden.has(x.key));
  }

  hiddenStatuses() {
    if (this.caps()?.extensionUi === false && this.providerId() !== "codex") return [];
    const hidden = new Set(this.prefs.hiddenStatuses);
    return this.store.state.statuses.filter((x) => hidden.has(x.key) && spansText(x.spans).trim());
  }

  widgetOpen(key) {
    return Boolean(this.prefs.widgetsOpen[key]);
  }

  bgDetailUnsupportedForConn() {
    return this.bgDetailUnsupportedConn != null && this.bgDetailUnsupportedConn === (this.conn?.connects ?? 0);
  }

  // Whether the background strip is currently visible on screen (including peek/popout overlays, excluding
  // folded strips, hidden windows, off-tab chats, terminal face, or panes hidden behind a zoomed sibling).
  bgIsVisible(me = this.myPane?.(), win = this._snapWindow?.(), curFocus = this._snapFocused?.()) {
    if (this.bgClosed) return false;
    if (win?.visible === false) return false;
    if (this.view && this.face !== "chat") return false;
    if (this.peekMode || this.popoutMode) return true;
    if (!me || curFocus?.tab !== me.tab) return false;
    const panes = typeof this._snapPanes === "function" ? this._snapPanes() : [];
    return !panes.some((p) => p.tab === me.tab && p.zoomed && p.pane !== me.pane);
  }

  // A background strip row opened or closed (chrome.js bgDetail): its detail is read now, then once a second.
  bgOpen(id, cx) {
    this.bgOpenGen = (this.bgOpenGen ?? 0) + 1;
    if (this.bgOpenId === id) {
      this.bgOpenId = null;
      this.bgDetail = null;
      this.bgFetchQueued = false;
      this.debug.mark();
      cx.notify();
      return;
    }
    const unsupported = this.bgDetailUnsupportedForConn();
    this.bgOpenId = id;
    this.bgDetail = unsupported ? { id, error: "Restart the chat to see this" } : null;
    this.bgFetchQueued = false;
    this.debug.mark();
    cx.notify();
    if (!unsupported) this.bgFetch(cx);
  }

  // Not through req(): its answer is a command's output, kept out of the ops the debug dump shows.
  bgFetch(cx) {
    const id = this.bgOpenId;
    if (!id || !this.bgIsVisible() || this.bgDetailUnsupportedForConn()) return;
    if (this.bgFetching) {
      this.bgFetchQueued = true;
      return;
    }
    const gen = this.bgOpenGen ?? 0;
    const connSeq = this.conn?.connects ?? 0;
    const reqGen = (this.bgFetchReqGen = (this.bgFetchReqGen ?? 0) + 1);
    this.bgFetching = true;
    this.bgFetchQueued = false;
    cx.spawn(async (cx) => {
      let applied = false;
      try {
        const d = await this.conn.req("background_detail", { task: id });
        if ((this.bgOpenGen ?? 0) === gen && this.bgOpenId === id && (this.conn?.connects ?? 0) === connSeq) {
          this.bgDetail = d?.detail ?? { id, error: "It has ended" };
          applied = true;
        }
      } catch (e) {
        const unknown = /Unknown op/.test(message(e));
        const sameConn = (this.conn?.connects ?? 0) === connSeq;
        if (unknown && sameConn) {
          this.bgDetailUnsupportedConn = connSeq;
          // Apply the unsupported note to whichever row is currently open on this connection so a rapid A->B switch never hangs on "Reading…".
          if (this.bgOpenId) {
            this.bgDetail = { id: this.bgOpenId, error: "Restart the chat to see this" };
            applied = true;
          }
        } else if (sameConn && (this.bgOpenGen ?? 0) === gen && this.bgOpenId === id) {
          this.bgDetail = { id, error: message(e) };
          applied = true;
        }
      } finally {
        if (this.bgFetchReqGen === reqGen) {
          this.bgFetching = false;
          const rerun = this.bgFetchQueued && Boolean(this.bgOpenId) && this.bgIsVisible() && !this.bgDetailUnsupportedForConn();
          this.bgFetchQueued = false;
          if (rerun) this.bgFetch(cx);
        }
      }
      if (applied) cx.notify();
    });
  }

  bgStop(id, cx) {
    this.fire("background_stop", { task: id }, cx, (d, cx) => {
      this.flash(d?.stopped ? "Stopped" : "It had ended", cx);
      this.bgFetch(cx);
    });
  }

  more(id, cx) {
    this.fire("tool_output", { item: id }, cx, (d, cx) => {
      this.full.set(id, d?.text ?? "");
      this.expanded.add(`out:${id}`);
      this._expandedVer++;
      this.timeline.clearOsc();
      this.syncCode(cx);
      this.debug.mark();
    });
  }

  // The click handlers' code, by name (also `chat.click:<name>`).
  control(name, cx) {
    const what = name;
    const d = this.store.state.dialog;
    switch (what) {
      case "chip:reply-style": return this.openReplyStylePicker(cx);
      case "chip:model": return this.openModelPicker(cx);
      case "view:terminal": return this.showFace("terminal", cx);
      case "chip:thinking": return this.openThinkingPicker(cx);
      case "chip:permission": return this.openModePicker(cx);
      case "handoff:return": return this.returnToChat(cx);
      case "handoff:show": return this.showHandoff(cx);
      case "handoff:close": return this.closeTui(cx);
      case "handoff:cancel": this.confirmClose = null; break;
      case "conflict:go": return this.goToConflict(cx);
      case "conflict:take": return this.fire("take_over", {}, cx);
      case "statuses": return this.setStatusesOpen(!this.statusesOpen, cx);
      // The folder under the composer or agent name: its path copied.
      case "folder": {
        const path = this.store.state.cwd || this.cwd || "";
        if (!path) return;
        const h = String(this.homeDir ?? "").replace(/\/+$/, "");
        const shown = h && (path === h || path.startsWith(h + "/")) ? "~" + path.slice(h.length) : path;
        cx.write_to_clipboard(path);
        this.copied = path.length;
        this.lastCopy = { id: "folder", len: path.length, text: path };
        notify({ title: "Copied path", body: shown, level: "info" });
        return this.flash(`Copied ${shown}`, cx);
      }
      // The + menu: native file picker, "@" or "/" menus, or the clipboard's image.
      case "chip:resources": {
        const me = this.myPane();
        if (!me || !this.hasInapseSpaces()) return;
        this.publishShows(me);
        run("pane.focus", { pane: me.pane });
        run("inapse-spaces.links");
        break;
      }
      case "plus:drafts":
        this.plusOpen = false;
        this.memory.toggle(cx);
        break;
      case "plus:upload":
        this.plusOpen = false;
        this.uploadFiles(cx);
        break;
      case "plus:upload-md":
        this.plusOpen = false;
        this.uploadFiles(cx, { forceMode: "auto" });
        break;
      case "plus:file":
      case "plus:command": {
        this.plusOpen = false;
        const v = this.composer.value, ch = what === "plus:file" ? "@" : "/";
        this.composer.set(v === "" ? ch : `${v}${/\s$/.test(v) ? "" : " "}${ch}`);
        this.composer.focus();
        this.updateMenu(cx);
        break;
      }
      case "plus:image":
        this.plusOpen = false;
        this.composer.focus();
        this.pasteImage(cx);
        break;
      // The mic: the desktop's dictation starts (or stops); it types into the composer, which has the keyboard.
      case "dictate": {
        this.composer.focus();
        const cmd = this.dictation;
        if (!cmd) return;
        cx.spawn(async (cx) => {
          await cx.sleep(0);
          let r;
          try { r = await exec(cmd, ["toggle"]); } catch (e) { r = { code: 1, stderr: message(e) }; }
          if (r.code !== 0) this.flash(`Dictation: ${String(r.stderr || r.stdout || `exit ${r.code}`).trim().split("\n")[0]}`, cx);
        });
        break;
      }
      case "update:restart": this.updater.want(); break;
      case "branch": {
        const what = this.store.state.git?.name;
        if (!what) return;
        cx.write_to_clipboard(what);
        this.copied = what.length;
        this.lastCopy = { id: "branch", len: what.length, text: what };
        return this.flash(`Copied ${what}`, cx);
      }
      case "status:toggle-hidden": this.showHidden = !this.showHidden; break;
      case "plan":
        this.planOpen = !this.planOpen;
        if (this.planOpen) {
          this._planPinnedForRecap = Boolean(this._recapVisibleLastFrame && !this.store.working());
          this._planRestoreOnWork = false;
        } else {
          this._planPinnedForRecap = false;
          this._planRestoreOnWork = false;
        }
        break;
      case "background":
        this.bgClosed = !this.bgClosed;
        if (!this.bgClosed && this.bgOpenId && !this.bgDetailUnsupportedForConn()) this.bgFetch(cx);
        break;
      case "activity:toggle": return this.toggleActivity(cx);
      case "activity:copy": {
        const entries = this.activityLogEntries();
        const text = formatActivityLog(entries);
        if (!text) return this.flash("Nothing to copy", cx);
        this.copy("activity:all", text, cx);
        return this.flash(`Copied ${plural(entries.length, "activity entry", "activity entries")}`, cx);
      }
      case "activity:latest": {
        this.activityFollow = true;
        this.activityPointerDown = false;
        const n = this.activityLogEntries().length;
        this.activityScrollCount = n;
        if (n > 0) this.activityScroll.scroll_to_item(n - 1);
        break;
      }
      case "activity:reset-height": return this.resetActivityHeight(cx);
      case "latest": this.timeline.toBottom(); break;
      case "selection:add": return this.addSelectionToChat(cx);
      case "send": return this.send(cx);
      case "peek:tab": return this.openAsTab(cx);
      case "peek:close": return this.closePeek();
      case "shared:leave": return this.leaveShared(cx);
      case "shared:close": return this.closeSharedTab();
      case "shared:retry": return this.retryShared(cx);
      case "shared:toggle-log": return this.toggleSharedLog(cx);
      case "shared:copy-diag": return this.copySharedDiagnostics(cx);
      case "stop": return this.abort(cx);
      case "restart":
        if (this.conn.status === "stopped" || this.conn.status === "failed") { this.byeAt = null; this.conn.restart(); }
        else this.fire("resume", {}, cx);
        break;
      case "dialog:submit": return this.answer("submit", null, cx);
      case "dialog:cancel": return this.answer("cancel", null, cx);
      case "quota:dismiss": this.dismissedQuotaId = this.store.state.quotaWarning?.id ?? null; break;
      case "quota:copy": {
        const text = quotaErrorCopyText(this.store.state.quotaWarning);
        if (text) this.copy("quota:error", text, cx);
        break;
      }
      default:
        if (what.startsWith("unsent:retry:")) return this.retryFailedSend(what.slice(13), cx);
        if (what.startsWith("unsent:edit:")) return this.editFailedSend(what.slice(12), cx);
        if (what.startsWith("unsent:copy:")) {
          const item = this.failedSends.find((x) => x.id === what.slice(12));
          if (item) this.copy(`unsent:${item.id}`, item.text, cx);
          break;
        }
        if (what.startsWith("unsent:dismiss:")) return this.dismissFailedSend(what.slice(15), cx);
        if (what.startsWith("swarm:")) return this.swarm?.control(what.slice(6), cx);
        if (what.startsWith("artifact:")) return this.artifacts?.control(what.slice(9), cx);
        if (what.startsWith("recap:")) return this.recapReplies?.control(what.slice(6), cx);
        if (what === "dock:tab:gallery") { this.rightDockTab = "gallery"; break; }
        if (what === "dock:tab:mod") { this.rightDockTab = "mod"; break; }
        if (what.startsWith("gallery:")) {
          const sub = what.slice(8);
          if (sub === "toggle") return this.toggleGallery(cx);
          if (sub === "open") return this.openGallery(cx);
          if (sub === "close") return this.closeGallery(cx);
          if (sub === "dismiss-bar") {
            this.galleryState = dismissNarrowGalleryNotice(this.galleryState, this.sessionMedia());
            break;
          }
          if (sub === "toggle-auto") {
            const next = this.imageGalleryMode() === "auto" ? "manual" : "auto";
            return this.setImageGalleryMode(next, cx);
          }
          if (sub === "toggle-inline") return this.toggleInlineImages(cx);
          if (sub === "toggle-turn-only") {
            this.galleryState = { ...this.galleryState, highlightOnly: !this.galleryState.highlightOnly };
            break;
          }
          if (sub === "clear-highlight") {
            this.galleryState = { ...this.galleryState, highlightItemId: null, highlightOnly: false };
            break;
          }
          if (sub === "filter:outputs" || sub === "filter:all") {
            const filter = sub.slice(7);
            const filtered = filterGalleryMedia(this.sessionMedia(), filter);
            const selectedId = filtered.some((m) => m.id === this.galleryState.selectedId) ? this.galleryState.selectedId : (filtered[0]?.id ?? null);
            this.galleryState = { ...this.galleryState, filter, selectedId };
            break;
          }
          if (sub === "layout:grid" || sub === "layout:detail") {
            const layout = sub.slice(7);
            const filtered = filterGalleryMedia(this.sessionMedia(), this.galleryState.filter);
            const selectedId = this.galleryState.selectedId && filtered.some((m) => m.id === this.galleryState.selectedId)
              ? this.galleryState.selectedId
              : (filtered[0]?.id ?? null);
            this.galleryState = { ...this.galleryState, layout, selectedId };
            break;
          }
          if (sub.startsWith("select:")) {
            this.galleryState = { ...this.galleryState, selectedId: sub.slice(7) };
            break;
          }
          if (sub === "more") {
            this.galleryState = { ...this.galleryState, limit: (this.galleryState.limit ?? 40) + 40 };
            break;
          }
          break;
        }
        if (what.startsWith("bg:open:")) return this.bgOpen(what.slice(8), cx);
        if (what.startsWith("bg:stop:")) return this.bgStop(what.slice(8), cx);
        if (what.startsWith("bg:copy:")) {
          const id = what.slice(8);
          const d = this.bgDetail?.id === id ? this.bgDetail : null;
          const now = Date.now() - (this.bgSkew ?? 0);
          const text = bgDetailCopyText(d, now);
          if (!text) return this.flash("Nothing to copy", cx);
          this.copy(`bg-detail:${id}`, text, cx);
          return this.flash("Copied background task details", cx);
        }
        if (what.startsWith("bg:output:")) {
          const f = this.bgDetail?.id === what.slice(10) ? this.bgDetail.outputFile : null;
          if (f) this.openFile(f, undefined, cx, { mustExist: true });
          break;
        }
        if (what.startsWith("dialog:choice:")) {
          const ch = d?.choices?.find((x) => x.id === what.slice(14));
          if (ch) return this.answer("choice", this.dialog.choiceAnswer(ch), cx);
          break;
        }
        if (what.startsWith("dialog:reason:")) { this.dialog.field?.set_value?.(what.slice(14)); break; }
        if (what.startsWith("dialog:other:")) { // dialog:other:<question index>:<text>
          const [qi, ...rest] = what.slice(13).split(":");
          this.dialog.form?.setOther(Number(qi), rest.join(":"));
          break;
        }
        if (what.startsWith("picker:scope:")) return this.picker?.scope(Number(what.slice(13)), cx);
        if (what.startsWith("picker:")) return this.picker?.choose(Number(what.slice(7)), cx);
        if (what.startsWith("copy-chat:")) {
          const it = this.store.get(what.slice(10));
          if (it) {
            const env = it.kind === "user" ? parseSystemEnvelope(it) : null;
            const text = env
              ? env.copyText
              : it.kind === "user"
                ? typedText(it)
                : it.kind === "assistant"
                  ? assistantCopyText(it)
                  : it.kind === "notice"
                    ? noticeText(it)
                    : it.kind === "plan"
                      ? planCopyText(it)
                      : it.kind === "tool"
                        ? toolCopyText(it, this.full.get(it.id) ?? null)
                        : it.text ?? "";
            this.copy(`msg-chat:${it.id}`, formatForChat(text), cx);
          }
          break;
        }
        if (what.startsWith("copy:")) {
          const it = this.store.get(what.slice(5));
          if (it) {
            const env = it.kind === "user" ? parseSystemEnvelope(it) : null;
            const text = env
              ? env.copyText
              : it.kind === "user"
                ? typedText(it)
                : it.kind === "assistant"
                  ? assistantCopyText(it)
                  : it.kind === "notice"
                    ? noticeText(it)
                    : it.kind === "plan"
                      ? planCopyText(it)
                      : it.kind === "tool"
                        ? toolCopyText(it, this.full.get(it.id) ?? null)
                        : it.text ?? "";
            this.copy(`msg:${it.id}`, text, cx);
          }
          break;
        }
        if (what.startsWith("edit:")) {
          const it = this.store.get(what.slice(5));
          if (it) this.editResend(it, cx);
          break;
        }
        if (what.startsWith("enlarge:chip:")) {
          const ch = this.composer.chips[Number(what.slice(13))];
          if (ch?.kind === "paste") this.openPastePreview(ch.id, cx);
          else if (ch && ch.kind !== "file") this.enlarge(ch.path, ch.size, cx);
          break;
        }
        if (what.startsWith("chip-x:")) {
          this.composer.removeChip(Number(what.slice(7)), cx);
          break;
        }
        if (what === "paste:close") return this.closePastePreview(cx);
        if (what.startsWith("paste:preview:")) return this.openPastePreview(what.slice(14), cx);
        if (what.startsWith("paste:unpack:")) return this.unpackPaste(what.slice(13), cx);
        if (what.startsWith("paste:retry:")) return this.retryPasteUpload(what.slice(12), cx);
        if (what.startsWith("paste:remove:")) return this.removePasteChip(what.slice(13), cx);
        if (what.startsWith("paste:copy:")) {
          const ch = this.findPasteChip(what.slice(11));
          if (ch) this.copy("paste-preview", ch.text, cx);
          break;
        }
        if (what.startsWith("enlarge:")) {
          const [, id, k] = what.split(":");
          const it = this.store.get(id);
          const svg = it?.blocks?.[Number(k)]?.svg;
          const img = svg ?? it?.images?.[Number(k)] ?? it?.imagePaths?.[Number(k)];
          if (img) this.enlarge(img, svg ? this.svgSize(svg) : it.imageSizes?.[Number(k)] ?? null, cx);
          break;
        }
        if (what.startsWith("open:")) {
          const it = this.store.get(what.slice(5));
          const d = it?.detail;
          if (d?.path) this.openFile(d.path, lineOf(d), cx);
          break;
        }
        if (what.startsWith("queue:")) {
          const [, op, id] = what.split(":");
          return this.queueRow(op, id, cx);
        }
        if (what.startsWith("widget:")) {
          const k = what.slice(7);
          this.prefs.widgetsOpen[k] = !this.prefs.widgetsOpen[k];
          savePrefs(this.prefs);
          break;
        }
        if (what.startsWith("status:hide:") || what.startsWith("status:show:")) {
          const k = what.slice(12);
          const set = new Set(this.prefs.hiddenStatuses);
          if (what.startsWith("status:hide:")) set.add(k); else set.delete(k);
          this.prefs.hiddenStatuses = [...set];
          savePrefs(this.prefs);
          break;
        }
        this.log(`unknown control ${name}`);
    }
    this.debug.mark();
    cx.notify();
  }

  commands(cx) {
    const queue = [];
    let wake = null;
    cx.spawn(async () => {
      for (;;) {
        queue.push(await nextCommand());
        if (wake) wake();
      }
    });
    cx.spawn(async (cx) => {
      for (;;) {
        if (!queue.length) await new Promise((r) => (wake = r));
        wake = null;
        const c = queue.shift();
        try {
          this.command(c, cx);
        } catch (e) {
          this.log(`command ${c}: ${message(e)}`);
        }
        this.debug.mark();
        cx.notify();
      }
    });
  }

  command(c, cx) {
    this.log(`command ${c}`);
    // codesel:<block key>:<line>:<col>:<line>:<col>: select in a code block, as a drag does (E2E).
    if (c.startsWith("codesel:")) {
      const [r0, c0, r1, c1] = c.split(":").slice(-4).map(Number);
      const key = c.slice(8).split(":").slice(0, -4).join(":");
      const v = this.codeSel.get(key);
      if (v) {
        v.sel = { a: { r: r0, c: c0 }, b: { r: r1, c: c1 } };
        v.focus?.focus();
        const text = v.selectedText?.() ?? null;
        this.onCodeSelection(key, text ? { text, itemId: v.p?.itemId ?? null, lang: v.p?.lang ?? null, position: null } : null, cx);
        try { cx.notify(this.codeViews.get(key)?.entity); } catch { this.code.died(key); cx.notify(); }
      }
      else this.log(`codesel: no code block ${key}`);
      return;
    }
    if (c === "focus") this.focusInput(); else if (c.startsWith("toggle:")) this.toggle(c.slice(7), cx);
    else if (c.startsWith("click:")) this.control(c.slice(6), cx);
    else if (c === "scroll:up") this.timeline.scrollBy(600);
    else if (c === "scroll:down") this.timeline.scrollBy(-600);
    else if (c.startsWith("key:")) this.action(`herdrchat_${c.slice(4)}`, cx);
    else if (c.startsWith("drop:")) this.drop(c.slice(5).split(","), cx);
    else if (c.startsWith("hover:")) this.setHover(c.slice(6) || this.hover, Boolean(c.slice(6)), cx);
    else if (c.startsWith("svghover:")) this.setSvgHover(c.slice(9) || this.svgHover, Boolean(c.slice(9)), cx);
    else if (c === "clear") { this.pastePreviewId = null; this.editingQueued = null; this.composer.clear(); }
    else if (c.startsWith("paste:")) this.collapsePaste(c.slice(6), cx);
    else if (c.startsWith("wheel:")) this.wheel(Number(c.slice(6)), cx);
    else if (c === "outside") this.outside(cx);
    else if (c === "menu") this.openPaneMenu();
    else if (c.startsWith("shortcut:")) this.shortcut(c.slice(9), cx);
    else if (c.startsWith("type:")) { this.composer.set(this.composer.value + c.slice(5)); this.updateMenu(cx); } // E2E: when the window drops keys
  }

  // ---- terminal hand-offs ----------------------------------------------------------

  showTranscript(cx) {
    // The host's pane is hidden (a zoom can't show it): a peek over the tab.
    const term = hostTerminal(this.chat);
    if (!term) return this.flash("The chat's host isn't running", cx);
    run("terminal.peek", { terminal: term.address });
    this.transcript = "peek";
    this.debug.mark();
    cx.notify();
  }

  // mode "session": the chat's session in the agent's TUI (op handoff → its
  // argv, then resume); "utility": a built-in's own argv (/login, /settings),
  // in the chat's folder, then resume. Either runs in a terminal with no pane,
  // shown in a dialog over the chat (openTermDialog): the chat stays where it
  // is, and the dialog closes when the terminal ends. `input`: typed into the
  // terminal once the agent is idle ("/login"), so the person lands on that screen.
  startHandoff(mode, name, cx, utilityArgv, input) {
    if (this.sharedChat) return this.flash(`/${name} is host-only in shared chats`, cx);
    if (this.sub) return this.flash(`/${name} isn't available in a sub-agent's chat: its parent drives this session (/transcript shows the host's terminal)`, cx);
    if (this.handoff) return this.flash(`${this.providerName()}'s terminal is already open`, cx);
    this.handoff = { mode, name, terminal: null, at: Date.now(), overlay: null };
    this.debug.mark();
    cx.spawn(async (cx) => {
      try {
        // A chat in another machine's space: the TUI runs there, as its host does.
        const machine = this.place ? machineOf(this.place.pane) : null;
        const cfg = await readConfig(await hostSide(machine));
        // The TUI's command: the adapter's (e.g. `claude --resume <id>`). The
        // person's settings `<agent>.tui` replaces the program, keeping its arguments.
        const prog = cfg.agent(this.providerId()).tui;
        let argv;
        if (mode === "session") {
          const d = await this.req("handoff", {}, cx, { timeout: 20000 });
          if (!d?.argv?.length) throw new Error("this chat has no session yet");
          argv = prog ? withProgram(d.argv, prog) : [...d.argv];
        } else argv = prog ? withProgram(utilityArgv, prog) : [...utilityArgv];
        // No herdr.space/tab labels: no pane, so the layout and the chat's tab stay as they are.
        const r = await hc(["run", "--bg", "--json", "--no-parent", ...(machine ? ["--on", machine] : []), "--name", `chat-tui-${this.chat}`, "--cwd", this.cwd ?? this.store.state.cwd ?? "/",
          "--label", `herdr-chat.tui=${this.chat}`, "--", ...argv]);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || "hc run failed");
        this.handoff.terminal = JSON.parse(r.stdout).address;
        this.handoff.argv = argv;
        this.log(`handoff ${name}: ${argv.join(" ")} in ${this.handoff.terminal}`);
        this.openTermDialog();
        // The host owns the hand-off: it watches this terminal and resumes when it ends.
        // (Its address as the host's own core names it: "t7", not "box/t7".)
        if (mode === "session") this.req("handoff_started", { terminal: bare(this.handoff.terminal) }, cx)
          .then(() => { this.handoff && (this.handoff.reported = true); }, () => {});
        if (input) this.typeWhenIdle(this.handoff.terminal, input);
      } catch (e) {
        this.flash(`/${name}: ${message(e)}`, cx);
        const wasSession = this.handoff?.mode === "session"; // (a utility never stopped the agent)
        this.handoff = null;
        if (wasSession && this.store.state.phase === "handoff") this.fire("resume", {}, cx);
      }
      this.debug.mark();
      cx.notify();
    });
  }

  // The hand-off's terminal in a dialog over the window, under termbar.js's bar.
  openTermDialog() {
    const h = this.handoff ?? (this.store.state.handoff?.terminal ? { mode: "session", name: "tui", terminal: this.store.state.handoff.terminal } : null);
    if (!h?.terminal) return;
    const agent = this.providerName();
    const termbar = { terminal: h.terminal, mode: h.mode, provider: this.providerId(), agent,
      title: h.name === "tui" ? `${agent} · terminal UI` : `${agent} · /${h.name}` };
    h.overlay = openOverlay({ kind: "dialog", modal: true, width: 0.86, height: 0.86, layout: { type: "column", children: [
      { type: "block", size: { px: 40 }, content: { mod: MOD, props: { termbar } } },
      { type: "block", content: { terminal: h.terminal } },
    ] } });
    if (!this.handoff) this.handoff = { ...h, at: Date.now(), seen: true, reported: true };
  }

  // Types `text` into a terminal once its agent is idle (`hc wait`, then `hc send --if idle`).
  typeWhenIdle(terminal, text) {
    hc(["wait", terminal, "--timeout", "30", "--json"])
      .then(() => hc(["send", terminal, text, "--if", "idle", "--json"]))
      .then((r) => this.log(`typed ${text} into ${terminal}: ${(r?.stdout ?? "").trim()}`), (e) => this.log(`typing ${text} into ${terminal}: ${message(e)}`));
  }

  // A host that owns the hand-off (state.handoff) resumes by itself; an older one is asked to.
  hostOwnsHandoff() {
    return "handoff" in this.store.state;
  }

  finishHandoff(cx) {
    const h = this.handoff;
    this.handoff = null;
    this.confirmClose = null;
    if (h.overlay) closeOverlay(h.overlay);
    this.log(`handoff ${h.name} finished`);
    if (h.mode === "utility" || !this.hostOwnsHandoff() || !h.reported) this.fire("resume", {}, cx);
    const me = this.myPane();
    if (me) run("pane.focus", { pane: me.pane });
    this.refocus(cx);
    this.debug.mark();
  }

  // The banner's Show it: the hand-off's terminal in its dialog again (closed, or
  // gone with an app restart), else its tab when Open as tab gave it one.
  showHandoff(cx) {
    const term = this.handoff?.terminal ?? this.store.state.handoff?.terminal ?? null;
    if (!term) return;
    const pane = panes().find((p) => p.terminal === term);
    if (pane) run("pane.focus", { pane: pane.pane });
    else this.openTermDialog();
    this.debug.mark();
    cx.notify();
  }

  // The banner's Return to chat: a TUI still running is closed first, after a confirm.
  returnToChat(cx) {
    const term = this.store.state.handoff?.terminal ?? this.handoff?.terminal ?? null;
    const live = term && terminals().some((t) => t.address === term && t.state === "live");
    if (live) {
      this.confirmClose = Date.now();
      this.debug.mark();
      cx.notify();
      return;
    }
    this.closeTui(cx);
  }

  closeTui(cx) {
    const term = this.store.state.handoff?.terminal ?? this.handoff?.terminal ?? null;
    this.confirmClose = null;
    if (term) run("terminal.kill", { terminal: term });
    if (this.handoff?.overlay) closeOverlay(this.handoff.overlay);
    this.log(`return to chat${term ? `: closed ${term}` : ""}`);
    this.handoff = null;
    this.fire("resume", {}, cx);
    const me = this.myPane();
    if (me) run("pane.focus", { pane: me.pane });
    this.refocus(cx);
    this.debug.mark();
    cx.notify();
  }

  // The conflict banner's Go to that chat: its own pane (the layout document), else its host's terminal.
  goToConflict(cx) {
    const c = this.store.state.conflict;
    if (!c) return;
    cx.spawn(async (cx) => {
      try {
        this.docPanes = modPanes(await readDoc(), MOD);
      } catch {}
      const other = this.docPanes?.find((x) => x.props?.chat === c.chat && panes().some((p) => p.pane === x.pane));
      this.lastGo = other ? { pane: other.pane } : { terminal: c.terminal ?? null };
      if (other) {
        run("tab.select", { id: other.tab });
        run("pane.focus", { pane: other.pane });
      } else if (c.terminal) run("agent.focus", { terminal: c.terminal });
      else this.flash("The other chat isn't open in this window", cx);
      this.debug.mark();
      cx.notify();
    });
  }

  close() {
    if (this.messageMenuView) { this.messageMenuView.close?.(); return; }
    if (this.btwView) { this.btwView.close(); return; }
    if (this.viewer || this.termbar) return;
    this.closed = true;
    this.publishUnsent(false);
    if (this.memory?.active && !this.memory.active.saved) {
      this.memory.active.at = 0;
      this.memory.observeDraft({ spawn: f => { void f({}); } }, Date.now());
    }
    const sharedPane = this._sharedPaneId ?? this.place?.pane ?? null;
    if (sharedPane && this.sharedChat) {
      try {
        const { changed, next } = removeSharedPaneEntry(shared(SHARED_PANES), sharedPane);
        if (changed) setShared(SHARED_PANES, next);
      } catch {}
    }
    if (this.place?.pane) {
      try {
        const readyMap = /** @type {Record<string, any> | null} */ (shared(READY_SHARED));
        if (readyMap && this.place.pane in readyMap) {
          const next = { ...readyMap };
          delete next[this.place.pane];
          setShared(READY_SHARED, next);
        }
      } catch {}
    }
    this.publishGalleryPane();
    this.wakeRender?.();
    this.rootFocus?.release?.();
    this.activityScroll?.release?.();
    this.swarm?.release?.();
    this.artifacts?.release?.();
    try { this.petView?.release?.(); } catch {}
    this.petView = null;
    owners.delete(this.uid);
    // A sub-agent's host is its parent's: closing its peek or its tab leaves it running.
    if (this.sub || this.sharedChat || hostTerminal(this.chat)?.parent) {
      if (this.sharedChat && this.conn?.link && this.conn.status === "connected") {
        try { this.conn.link.send({ t: "req", id: "leave-close", op: "leave" }).catch?.(() => {}); } catch {}
      }
      this.conn?.close();
      return;
    }
    // The chat's pane closed alone leaves the host's hidden pane, a tab that
    // shows nothing. The host watches for that itself (host/panewatch.ts): it
    // closes its pane, and the tab with it.
    this.conn?.close();
  }

  // ---- a sub-agent's chat ----------------------------------------------------------

  subTerm() {
    return this.sub ? this._snapTerminals().find((t) => t.address === this.sub) ?? null : null;
  }

  subStatus() {
    return this._snapAgents().find((a) => a.address === this.sub)?.status ?? this.subTerm()?.status ?? null;
  }

  subKey() {
    const k = this.subTerm();
    return `${k?.state}:${this.subStatus()}:${k?.name}:${k?.parent}`;
  }

  closePeek() {
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  // Open as tab: the chat in a tab of the parent's space (the one already open, if any). The host
  // stays paneless, under its parent: a tab closed (which ends its panes' terminals) leaves it running.
  openAsTab(cx) {
    const k = this.subTerm();
    const all = terminals();
    const parent = k?.parent ? all.find((t) => t.address === k.parent) : null;
    const pm = machineOf(parent?.address);
    const tabOf = (addr) => qualify(pm, parent?.labels?.["herdr.tab"]) ?? panes().find((p) => p.terminal === addr)?.tab ?? null;
    const ptab = parent ? tabOf(parent.address) : null;
    const space = qualify(pm, parent?.labels?.["herdr.space"]) ?? spaces().find((sp) => sp.tabs.some((x) => x.id === ptab))?.id ?? focused()?.space ?? null;
    const name = k?.name || this.displayName();
    const provider = this.store.state.provider ?? this.conn.provider ?? this.provider ?? null;
    cx.spawn(async (cx) => {
      let open = null;
      try {
        open = modPanes(await readDoc(), MOD).find((x) => x.props?.chat === this.chat && x.props?.subagent && panes().some((p) => p.pane === x.pane));
      } catch {}
      if (open) {
        run("tab.select", { id: open.tab });
        run("pane.focus", { pane: open.pane });
      } else {
        run("tab.new", { name: name.length > 32 ? name.slice(0, 31) + "…" : name, ...(space ? { space } : {}), mod: MOD,
          props: { chat: this.chat, subagent: this.sub, ...(provider ? { provider } : {}), ...(this.cwd ? { cwd: this.cwd } : {}) } });
      }
      this.openedTab = { at: Date.now(), space, existing: open?.tab ?? null };
      this.log(`open as tab: ${open ? `tab ${open.tab} already has it` : `new tab in ${space ?? "the focused space"}`}`);
      this.closePeek();
      this.debug.mark();
      cx.notify();
    });
  }

  // The bar on top of a sub-agent's chat, as the peek mod draws it: who, how it's doing, from whom.
  subBar(t) {
    const k = this.subTerm();
    const st = this.subStatus();
    const parent = k?.parent ? terminals().find((p) => p.address === k.parent) : null;
    const words = { working: "working", blocked: "needs you", done: "finished", idle: "idle", error: "error" };
    const color = st === "error" ? t.ansi1 : t[st] ?? t.dim;
    const button = (id, label, what) => div().id(id).flex_none().px(8).py(2).rounded(5).text_color(t.muted).cursor_pointer()
      .hover((x) => x.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => this.control(what, cx)).child(label);
    const ended = k?.state !== "live";
    return h_flex().id("sub-bar").flex_none().h(34).w_full().px(12).gap(8).items_center().bg(t.surface).border_b_1().border_color(t.border).text_size(12)
      .child(st === "working" && !ended ? spinner(11) : div().w(12).flex_none().text_color(color).child(ended ? "·" : st === "idle" ? "○" : "●"))
      .child(div().truncate().font_semibold().text_color(t.foreground).child(k?.name || k?.template || this.displayName()))
      .child(div().flex_none().text_color(ended ? t.dim : color).child(ended ? "ended" : words[st] ?? st ?? ""))
      .when(Boolean(parent), (e) => e.child(div().truncate().text_color(t.dim).child(`from ${parent.name || parent.address}`)))
      .child(div().flex_1())
      .when(this.peekMode && !ended, (e) => e.child(button("sub-tab", "↗ Open as tab", "peek:tab")))
      .when(this.peekMode, (e) => e.child(button("sub-close", "✕", "peek:close")));
  }

  // ---- Team Chat Sharing guest view ------------------------------------------------

  sharedMeta() {
    if (!this.sharedChat) return null;
    return this.store?.state?.shared ?? this.sharedChat;
  }

  sharedHealth(now = Date.now()) {
    return resolveSharedConnState({
      connStatus: this.conn?.status ?? "connecting",
      connError: this.conn?.error ?? null,
      loaded: Boolean(this.store?.loaded),
      sharedEndedReason: this.sharedEndedReason,
      sharedEndedMessage: this.sharedEndedMessage,
      sharedReason: this.conn?.sharedReason ?? null,
      meta: this.sharedMeta(),
      sharedStatus: this.sharedStatusDiag ?? this.conn?.sharedStatus ?? null,
      now,
    });
  }

  isSharedReadOnly() {
    const m = this.sharedMeta();
    return Boolean(this.sharedChat && m?.role !== "collaborate");
  }

  sharedRemaining(expiresAt, ended = false) {
    if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= 0) return null;
    const secs = Math.round((expiresAt - Date.now()) / 1000);
    if (secs <= -15 || (secs <= 0 && ended)) return "expired";
    if (secs <= 0) return "expiring";
    if (secs < 60) return "<1m left";
    const mins = Math.round(secs / 60);
    if (mins < 60) return `${mins}m left`;
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem ? `${hrs}h ${rem}m left` : `${hrs}h left`;
  }

  sharedDiagLines(now = Date.now()) {
    const m = this.sharedMeta();
    const h = this.sharedHealth(now);
    return formatSharedDiagnostics({
      chat: this.chat,
      hostName: m?.hostName ?? "",
      providerName: this.providerName(),
      title: m?.sessionTitle || this.displayName(),
      connStatus: this.conn?.status ?? "connecting",
      connError: this.conn?.error ?? null,
      connState: h.connState,
      endedReason: h.endedReason,
      endedMessage: this.sharedEndedMessage ?? h.connDetail,
      expiresAt: m?.expiresAt ?? null,
      loaded: Boolean(this.store?.loaded),
      elapsedMs: now - (this.openedAt ?? now),
      logLines: this.logLines,
      sharedStatus: this.sharedStatusDiag ?? this.conn?.sharedStatus ?? null,
      now,
    });
  }

  sharedUnavailableInfo(now = Date.now()) {
    const m = this.sharedMeta();
    const h = this.sharedHealth(now);
    const host = m?.hostName || "The host";
    const reason = h.endedReason || this.conn?.sharedReason || null;
    const exp = typeof m?.expiresAt === "number" && Number.isFinite(m.expiresAt) && m.expiresAt > 0 ? m.expiresAt : null;
    let expNote = null;
    if (exp && now > exp) {
      const mins = Math.max(1, Math.round((now - exp) / 60000));
      expNote = `Expired ${mins >= 120 ? `${Math.round(mins / 60)}h` : `${mins}m`} ago`;
    }
    const subtitle = [
      m?.hostName ? `Shared by ${m.hostName}` : "Shared session",
      this.providerName(),
      expNote,
    ].filter(Boolean).join(" · ");

    if (reason === "expired") {
      return {
        title: "Share link expired",
        subtitle,
        message: `${host}'s share link has expired. Remove this tab, or ask ${host} to share a new link.`,
        tone: "muted",
        retryable: false,
      };
    }
    if (reason === "kicked") {
      return {
        title: "Removed from shared session",
        subtitle,
        message: this.sharedEndedMessage || `You were removed from this shared chat by ${host}.`,
        tone: "warn",
        retryable: false,
      };
    }
    if (reason === "host_disconnected" || reason === "host_timeout") {
      return {
        title: `${host}'s computer went offline`,
        subtitle,
        message: this.sharedEndedMessage || `${host}'s computer disconnected from the Team Chat relay and the share closed. Remove this tab and re-join once they are back online.`,
        tone: "warn",
        retryable: false,
      };
    }
    if (reason === "chat_ended" || reason === "share_ended" || reason === "host_shutdown" || reason === "not_found" || reason === "left") {
      return {
        title: reason === "left" ? "Left shared session" : "Shared session ended",
        subtitle,
        message: this.sharedEndedMessage || h.connDetail || `${host} ended this shared session.`,
        tone: "muted",
        retryable: false,
      };
    }
    if (reason === "bridge_gone") {
      return {
        title: "Shared session disconnected",
        subtitle,
        message: this.conn?.error || "The local viewer bridge for this shared session is no longer running (the share may have ended, expired, or this tab survived a restart). Remove this tab and re-join from Team Chat if it is still live.",
        tone: "warn",
        retryable: true,
      };
    }
    return {
      title: "Could not connect to shared session",
      subtitle,
      message: this.sharedEndedMessage || this.conn?.error || h.connDetail || "Unable to connect to the shared session.",
      tone: "error",
      retryable: true,
    };
  }

  retryShared(cx) {
    if (!this.sharedChat) return;
    this.sharedEndedReason = null;
    this.sharedEndedMessage = null;
    this.preparingBarMax = 0;
    this.openedAt = Date.now();
    this.log("shared: manual retry requested");
    this.conn.restart();
    this.publishShared();
    this.debug.mark();
    cx?.notify?.();
  }

  toggleSharedLog(cx) {
    this.sharedLogOpen = !this.sharedLogOpen;
    if (this.sharedLogOpen && this.chat) {
      cx?.spawn?.(async (cx2) => {
        const st = await readSharedStatus(this.chat);
        if (st) this.sharedStatusDiag = st;
        cx2?.notify?.();
      });
    }
    this.debug.mark();
    cx?.notify?.();
  }

  copySharedDiagnostics(cx) {
    const text = this.sharedDiagLines().join("\n");
    cx?.write_to_clipboard?.(text);
    this.flash("Copied connection diagnostics", cx);
  }

  leaveShared(cx) {
    if (this.conn?.status === "connected") {
      this.conn.req("leave", {}, { timeout: 2500 }).catch(() => {});
    }
    this.closeSharedTab();
    cx?.notify?.();
  }

  closeSharedTab() {
    const me = this.resolvePane?.() ?? this.myPane();
    const sharedPane = me?.pane ?? this._sharedPaneId ?? this.place?.pane ?? null;
    if (sharedPane && this.sharedChat) {
      try {
        const { changed, next } = removeSharedPaneEntry(shared(SHARED_PANES), sharedPane);
        if (changed) setShared(SHARED_PANES, next);
      } catch {}
    }
    const allPanes = panes() ?? [];
    const tabId = me?.tab ?? this.place?.tab ?? null;
    const siblings = tabId && sharedPane ? allPanes.filter((p) => p?.tab === tabId && p.pane !== sharedPane) : [];
    if (tabId && siblings.length === 0) run("tab.close", { id: tabId });
    else if (sharedPane) run("pane.close", { pane: sharedPane });
  }

  sharedBar(t) {
    const m = this.sharedMeta();
    if (!m) return null;
    const h = this.sharedHealth();
    const collab = m.role === "collaborate";
    const working = this.store.working();
    const ended = h.ended;
    const failed = h.connState === "failed";
    const connecting = h.connState === "connecting";
    const hostOffline = h.connState === "host_offline";
    const reconnecting = h.connState === "reconnecting";
    const roleColor = ended
      ? t.dim
      : (failed || hostOffline || reconnecting)
        ? t.blocked
        : connecting
          ? t.muted
          : collab
            ? t.ansi2
            : t.accent;
    const roleLabel = ended
      ? (h.endedReason === "expired" ? "Expired" : "Ended")
      : failed
        ? "Disconnected"
        : hostOffline
          ? "Host offline"
          : reconnecting
            ? "Reconnecting…"
            : connecting
              ? "Connecting…"
              : collab
                ? `Collaborating as ${m.viewerName || "you"}`
                : "View only";
    const people = Array.isArray(m.participants) ? m.participants : [];
    const peopleTip = people.length
      ? people.map((p) => `${p.name} (${p.role === "host" ? "host" : p.role})`).join(" · ")
      : `Shared by ${m.hostName || "host"}`;
    const left = !ended ? this.sharedRemaining(m.expiresAt, ended || failed) : null;
    const actionLabel = ended || failed ? "Remove" : connecting ? "Cancel" : "Leave";
    const actionWhat = ended || failed || connecting ? "shared:close" : "shared:leave";
    const dotEl = (connecting || reconnecting)
      ? spinner(11, reconnecting ? t.blocked : t.accent)
      : working && h.connState === "live"
        ? spinner(11, t.accent)
        : div().w(10).flex_none().text_color(ended ? t.dim : (failed || hostOffline) ? t.blocked : t.ansi2).child(ended ? "·" : "●");
    return h_flex().id("shared-bar").flex_none().h(36).w_full().px(12).gap(8).items_center()
      .bg(t.surface).border_b_1().border_color(t.border).text_size(12)
      .child(dotEl)
      .child(div().truncate().font_semibold().text_color(t.foreground).child(m.sessionTitle || this.displayName()))
      .child(div().flex_none().text_color(t.dim).child(`Shared by ${m.hostName || "host"}`))
      .child(h_flex().id("shared-role-pill").flex_none().h(22).px(8).items_center().rounded(6)
        .bg(alpha(roleColor, 0.14)).border_1().border_color(alpha(roleColor, 0.34))
        .text_size(11).font_medium().text_color(roleColor).child(roleLabel))
      .when(people.length > 0 && h.connState === "live", (e) => e.child(div().id("shared-people").flex_none().px(6).py(2).rounded(5).bg(t.raised)
        .text_size(11).text_color(t.muted).tooltip(peopleTip).child(`${people.length} online`)))
      .when(Boolean(left), (e) => e.child(div().flex_none().text_size(11).text_color(left === "expired" ? t.blocked : t.dim).child(left)))
      .child(div().flex_1())
      .when(hostOffline || reconnecting || failed || ended, (e) => e.child(
        div().id("shared-bar-diag").flex_none().px(7).py(3).rounded(6).border_1().border_color(t.input)
          .text_size(11.5).text_color(t.muted).cursor_pointer()
          .hover((x) => x.bg(t.hover).text_color(t.foreground))
          .tooltip("Copy non-secret connection diagnostics")
          .on_click((_e, cx) => this.control("shared:copy-diag", cx))
          .child("Copy log"),
      ))
      .child(div().id("shared-leave").flex_none().px(8).py(3).rounded(6).border_1().border_color(t.input)
        .text_size(11.5).text_color(t.muted).cursor_pointer()
        .hover((x) => x.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => this.control(actionWhat, cx))
        .child(actionLabel));
  }

  sharedApprovalCard(t) {
    const m = this.sharedMeta();
    const ap = m?.hostApproval;
    if (!ap) return null;
    const detail = ap.toolTitle ? `${ap.title}: ${ap.toolTitle}` : ap.title;
    return h_flex().id("shared-host-approval").w_full().min_w(0).px(12).py(8).gap(8).items_center()
      .rounded(10).border_1().border_color(alpha(t.blocked, 0.4)).bg(alpha(t.blocked, 0.08))
      .text_size(12.5).text_color(t.foreground)
      .child(icon("alert", 13).text_color(t.blocked))
      .child(div().flex_1().min_w(0).whitespace_normal().child(`Waiting for ${m.hostName || "the host"} to approve · ${detail}`));
  }

  // ---- what the E2E reads -------------------------------------------------------

  dump() {
    const s = this.store.state;
    const host = hostTerminal(this.chat);
    const me = this.myPane();
    const m = this.composer.menu;
    // Built here too, not taken from the last render: a window that isn't drawn (locked screen) doesn't render.
    const plainMode = this.isPlainMode();
    const rows = buildRows(this.store.items, s, { plainMode });
    const group = (r) => {
      const open = this.groups.get(r.id) ?? defaultOpen(r);
      return { items: r.items.map((x) => x.id), open, cards: groupCards(r, open, rows.children, plainMode).map((x) => x.id) };
    };
    return {
      chat: this.chat, cwd: this.cwd, props: props(), renders: this.renders ?? 0, replyStyle: this.replyStyle(),
      sub: this.sub, peekMode: this.peekMode, subStatus: this.sub ? this.subStatus() : null, subState: this.subTerm()?.state ?? null, openedTab: this.openedTab ?? null,
      connection: { status: this.conn.status, error: this.conn.error, connects: this.conn.connects, autoStart: this.conn.autoStart, link: this.conn.link?.kind ?? null },
      seq: this.store.seq, snapshots: this.store.snapshots,
      provider: s.provider ?? this.conn.provider ?? this.provider ?? null, providerName: this.providerName(),
      capabilities: s.capabilities ?? null, permissionMode: s.permissionMode ?? null,
      phase: s.phase, error: s.error, model: s.model ? `${s.model.provider}/${s.model.id}` : null, thinking: s.thinking,
      sessionFile: s.sessionFile, sessionName: s.sessionName, usage: s.usage, queue: s.queue,
      plan: s.plan?.steps?.length ? { ...planProgress(s.plan), steps: s.plan.steps.map((x) => [x.text, x.status]), open: Boolean(this.planOpen) } : null,
      background: s.background ? { rows: (this.bgShown ?? []).map((r) => [r.kind, r.name, r.state, r.meta]), shells: s.background.shells, monitors: s.background.monitors, open: !this.bgClosed,
        opened: this.bgOpenId ?? null, detail: this.bgDetail ? { kind: this.bgDetail.kind ?? null, state: this.bgDetail.state ?? null, lines: bgDetailLines(this.bgDetail).length, stoppable: Boolean(this.bgDetail.stoppable), error: this.bgDetail.error ?? null } : null } : null,
      swarm: this.swarm?.dump(s.swarm) ?? null,
      artifacts: this.artifacts?.dump(s) ?? null,
      btw: s.btw ? { threads: s.btw.threads.length, activeId: s.btw.activeId } : null,
      dialog: s.dialog ? { id: s.dialog.id, method: s.dialog.method, title: s.dialog.title, value: this.dialog.field ? this.dialog.value() : null,
        ...this.dialog.form?.debugState() } : null,
      quotaWarning: s.quotaWarning ?? null,
      statuses: s.statuses.map((x) => ({ key: x.key, text: x.spans.map((y) => y.text).join("") })),
      widgets: s.widgets.map((w) => w.key), commands: s.commands.length,
      modUi: s.modUi ? { band: Boolean(s.modUi.band), panes: s.modUi.panes.map((p) => p.id), shown: s.modUi.shown, docked: Boolean(this.modDock), fields: [...this.modUi.fields.keys()] } : null, commandNames: s.commands.map((c) => c.name),
      items: this.store.items.map((it) => ({ id: it.id, kind: it.kind, ...(it.parent ? { parent: it.parent } : {}), ...(it.status ? { status: it.status } : {}), ...(it.streaming ? { streaming: true } : {}),
        ...(it.detail?.type === "agent" ? { live: cardLive(it, rows.children).map((x) => x.id) } : {}),
        ...(it.kind === "user" ? { text: it.text.slice(0, 200), source: it.source, from: it.from ?? null, via: it.via ?? null, system: isSystemItem(it), skill: it.skill?.name ?? null, quick: it.quickReply?.state ?? null } : {}),
        ...(it.kind === "tool" ? { name: it.name, title: it.title, images: it.images ?? [] } : {}),
        ...(it.kind === "assistant" ? { len: it.text.length, stopReason: it.stopReason ?? null } : {}),
        ...(it.kind === "notice" ? { level: it.level, text: (it.text ?? "").slice(0, 200), source: it.source ?? null } : {}) })),
      hasOlder: this.store.hasOlder,
      expanded: [...this.expanded], full: [...this.full.keys()],
      sticky: this.timeline.sticky, top: Math.round(this.timeline.top), viewH: this.timeline.viewH, scale: this.timeline.scale, shown: this.timeline.shown,
      composer: { text: this.composer.value, pills: this.composer.tokens().map((x) => ({ ...x.range, id: x.token.id, label: x.token.label ?? null })), cursor: this.composer.cursor, message: this.composer.message(), chips: this.composer.chips.map((c) => c.path ?? null), chipKinds: this.composer.chips.map((c) => c.kind ?? "image"), pastes: this.composer.pasteChips().map((c) => ({ id: c.id, lineCount: c.lineCount, charCount: c.charCount, mode: c.mode, path: c.path ?? null, pending: Boolean(c.pending), error: c.error ?? null })), pastePreview: this.pastePreviewId ?? null, pending: this.composer.chips.filter((c) => c.pending).length, chipImages: this.composer.chips.map((c) => (c.path ? homeRel(c.path, appHome()) : null)), chipSizes: this.composer.chips.map((c) => c.size ?? null), focused: this.composer.focused, context: this.composer.context(), history: this.composer.history ? this.composer.history.i : null, editingQueued: this.editingQueued ? { lane: this.editingQueued.lane, count: this.editingQueued.count ?? 1 } : null },
      menu: m ? { kind: m.kind, query: m.query, start: m.start ?? null, sel: m.sel, top: m.top ?? 0, wheeled: m.wheeled ?? 0, count: m.items.length,
        items: m.items.slice(0, 12).map((x) => (typeof x === "string" ? x : x.name)) } : null,
      picker: this.picker ? pickerDump(this.picker) : null,
      closedBy: this.closedBy ?? null, footerTier: this.footerTier ?? null, footerStatuses: this.footerStatuses ?? null, bottomH: this.bottomH ?? null, queueLabels: queueLabels(s).map((x) => x[0]), byeAt: this.byeAt ?? null,
      handoff: this.handoff, transcript: this.transcript, hostHandoff: s.handoff ?? null, conflict: s.conflict ?? null,
      confirmClose: Boolean(this.confirmClose), lastGo: this.lastGo ?? null,
      placeFrom: this.placeFrom, placeError: this.placeError ?? null, healed: this.healed ?? 0,
      hostHidden: this.hide?.hidden ?? null, hostNodePane: this.hide?.pane ?? null, hostNodeTab: this.hide?.tab ?? null, hideWrites: this.hide?.writes.length ?? 0, hideWaits: this.hide?.waits ?? 0, hidePhased: this.phased ?? 0, hideUnphased: this.unphased ?? 0,
      hideError: this.hide?.error ?? null, widths: this.widths ?? [],
      hostAgent: ((a) => (a ? { pane: a.pane, tab: a.tab, status: a.status } : null))(host && agents().find((x) => x.address === host.address)),
      windowActive: Boolean(appWindow()?.active), tabStatus: spaces().flatMap((sp) => sp.tabs).find((x) => x.id === me?.tab)?.status ?? null, fallback: this.fallback, redirects: this.redirects ?? 0, redirectsFromRender: this.redirectsFromRender ?? 0, seenSent: this.seenSent ?? null,
      hostTab: qualify(machineOf(host?.address), host?.labels?.["herdr.tab"]) ?? null, tabPanes: panes().filter((p) => p.tab === me?.tab).map((p) => ({ pane: p.pane, terminal: p.terminal, mod: p.mod ?? null })),
      shortcuts: this.keysReady ? shortcuts() : null, keyErrors: keyErrors, lastShortcut: this.lastShortcut ?? null, lastNewChat: this.lastNewChat ?? null,
      reports: this.store.items.filter((it) => it.kind === "user" && isReport(it)).map((it) => it.id),
      place: this.place, zoomed: me?.zoomed ?? null, zoomedPane: panes().find((p) => p.tab === me?.tab && p.zoomed)?.pane ?? null, paneTitle: me?.title ?? null, name: this.displayName(),
      tabName: spaces().flatMap((sp) => sp.tabs).find((x) => x.id === me?.tab)?.name ?? null, host: host ? { address: host.address, status: host.status } : null,
      hostPane: this.hostPane()?.pane ?? null, focusedPane: focused()?.pane ?? null,
      flash: this.flashText?.text ?? null, lastSend: this.lastSend ?? null, lastAnswer: this.lastAnswer ?? null, copied: this.copied ?? null, lastPaste: this.lastPaste ?? null,
      ops: this.ops.slice(-20).map((o) => ({ op: o.op, ok: o.ok, error: o.error, data: o.op === "send" || o.op === "abort" || o.op === "handoff" ? o.data : undefined })),
      log: this.logLines.slice(-30),
      // v2 view state
      width: this.width, colW: this.colW(), empty: this.isEmpty(), preparing: this.isPreparing(),
      rows: space(rows).map((r) => ({ id: r.id, kind: r.kind, gap: r.gap, slot: r.slot, ...(r.kind === "group" ? group(r) : {}),
        ...(r.footer ? { footer: r.footer } : {}), ...(r.kind === "item" ? { item: r.item.kind } : {}) })),
      activity: this.activity(), activityOpen: this.supportsActivity() && this.activityOpen, activityHeight: this.activityHeight ?? this.prefs?.activityHeight ?? null, activityLogCount: this.activityLogEntries().length, failedSends: this.failedSends?.length ?? 0, lastCopy: this.lastCopy ?? null,
      codeViews: { made: this.code.views.size, wanted: this.code.wanted.size, dead: this.code.dead },
      codeBlocks: [...this.codeSel].map(([key, v]) => ({ key, linesW: Math.round(v.linesW), viewW: Math.round(v.viewW), sel: v.sel, focused: Boolean(v.focus?.is_focused?.()) })), lastOpen: this.lastOpen ?? null, editorTerm: this.editorTerm ?? null, lastQuote: this.lastQuote ?? null, selectionOffer: Boolean(this.activeAgentSelection()),
      find: this.find ? { query: this.find.query, matches: this.find.matches.length, total: this.find.total, cur: this.find.cur, current: this.find.current?.id ?? null, rowId: this.find.rowId, busy: this.find.busy, label: this.find.label() } : null,
      statusesShown: this.visibleStatuses().map((x) => x.key), statusesHidden: this.prefs.hiddenStatuses, footerChips: this.footerChips ?? null, composerCompact: this.composerCompact ?? null, branch: this.branchShown ?? null, plusOpen: Boolean(this.plusOpen), dictation: this.dictation ?? null,
      update: { ...this.updater.dump(this.conn.welcome), healing: this.healing ?? null },
      widgetsOpen: this.prefs.widgetsOpen, themeSent: Boolean(this.themeSent), themeOk: this.themeOk ?? null,
      enlarged: this.enlarged ?? null, svgHover: this.svgHover ?? null, svgSizes: Object.fromEntries(this.svgSizes),
      heightsSeen: this.timeline.heightsSeen?.dump() ?? null, oscLocked: this.timeline.oscLocked(), thumbsSeen: this.thumbsSeen?.dump() ?? null,
      blocks: this.store.items.filter((it) => it.kind === "assistant" && it.blocks?.length).map((it) => ({ id: it.id, types: it.blocks.map((b) => b.type + (b.open ? "*" : "")) })),
      renderError: this.renderError ?? null,
      perf: this.perf ? { renders: this.perf.n, avgMs: +(this.perf.total / this.perf.n).toFixed(2), maxMs: this.perf.max } : null,
      settings: { font_family: settings()?.font_family ?? null, font: settings()?.font ?? null, dark: settings()?.dark ?? null },
    };
  }

  // ---- view -------------------------------------------------------------------------

  banner(t) {
    const c = this.conn;
    const s = this.store.state;
    // buttons: [[id, label, control]] (the first is the main one)
    const copyCtx = { t, copy: (id, txt, cx) => this.copy(id, txt, cx), copied: (id) => this.copiedAt.has(id) };
    const row = (color, iconEl, text, buttons = []) => {
      const msg = String(text ?? "");
      const showCopy = Boolean(msg) && (color === t.ansi1 || color === t.blocked);
      return h_flex().w_full().min_w(0).px(12).py(8).gap(10).items_center().rounded(10).border_1()
        .border_color(alpha(color, 0.35)).bg(alpha(color, 0.08)).text_size(12.5).line_height("18px").text_color(t.foreground)
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.openMessageMenu({ it: null, text: msg }); })
        .child(iconEl.text_color(color))
        .child(div().flex_1().min_w(0).cursor_text().child(selectablePlain("banner-text", msg, {
          onSelect: (vid, sel, meta, cx) => this.onTextSelection(vid, sel, meta, cx),
        })))
        .when(showCopy, (e) => e.child(div().flex_none().child(copyButton("banner", msg, copyCtx, { size: 12, tip: "Copy message" }))))
        .children(buttons.map(([id, label, what], i) => h_flex().id(id).flex_none().h(26).px(10).items_center().rounded(6).cursor_pointer()
          .bg(i === 0 ? t.solid : t.raised).text_color(i === 0 ? t.solid_foreground : t.foreground)
          .border_1().border_color(i === 0 ? t.solid : t.input).text_size(12).hover((x) => x.opacity(0.85))
          .on_click((_e, cx) => this.control(what, cx)).child(label)));
    };
    const restart = (label) => [["banner-btn", label, "restart"]];
    // Silent background host auto-restart on install: hide transient reconnect/stop flicker for up to 10 s.
    const silentUpdate = Boolean(this.healing?.from === "update" && Date.now() - this.healing.at < 10_000);
    if (silentUpdate && (c.status === "stopped" || c.status === "starting" || c.status === "connecting" || c.status === "reconnecting")) return null;
    if (this.sharedChat) {
      if (!this.store.loaded) return null; // centered preparingState or sharedUnavailableState owns initial load/failure UX
      const h = this.sharedHealth();
      if (h.ended || h.connState === "failed") {
        const reason = this.sharedEndedMessage
          ?? (h.endedReason === "kicked"
            ? "You were removed from this shared chat by the host."
            : h.endedReason === "expired"
              ? "This share link expired."
              : h.endedReason === "host_disconnected" || h.endedReason === "host_timeout"
                ? `${this.sharedMeta()?.hostName || "The host"}'s computer went offline.`
                : h.endedReason === "chat_ended"
                  ? "The shared chat ended on the host PC."
                  : h.connDetail || c.error || "The host ended this share.");
        return row(t.muted, icon("info", 13), reason, [
          ["shared-close-btn", "Remove tab", "shared:close"],
          ["shared-banner-diag", "Copy log", "shared:copy-diag"],
        ]);
      }
      if (h.connState === "host_offline") {
        const host = this.sharedMeta()?.hostName || "The host";
        return row(t.blocked, icon("alert", 13), `${host}'s computer disconnected — waiting for it to reconnect…`, [
          ["shared-offline-leave", "Leave", "shared:leave"],
          ["shared-offline-diag", "Copy log", "shared:copy-diag"],
        ]);
      }
      if (h.connState === "reconnecting") {
        return row(t.blocked, spinner(12), h.connDetail || "Reconnecting to Team Chat relay…", [
          ["shared-reconn-leave", "Leave", "shared:leave"],
          ["shared-reconn-diag", "Copy log", "shared:copy-diag"],
        ]);
      }
      return null;
    }
    if (this.sub && (c.status === "stopped" || c.status === "failed")) return row(t.muted, icon("info", 13), "The sub-agent ended. Its parent started it and ends it; the session is kept.");
    if (c.status === "stopped" && this.byeAt) return row(t.muted, icon("info", 13), "This chat was closed: its session moved to another chat (Take over there).", restart("Reopen here"));
    if (c.status === "stopped") return row(t.blocked, icon("alert", 13), "The chat's host stopped. The session is kept.", restart("Restart"));
    if (c.status === "failed") return row(t.ansi1, icon("alert", 13), c.error ?? "Couldn't start the host", restart("Retry"));
    if (this.launch && !s.dialog && !["error", "exited", "conflict", "handoff"].includes(s.phase)) {
      const { slow, status } = this.launch;
      const trouble = status && status !== "waiting";
      if (!trouble && !slow) return null;
      const text = trouble ? "Check the terminal to continue. Your draft is here."
        : "Still starting. The terminal may need your attention.";
      return row(trouble ? t.blocked : t.muted, trouble ? icon("alert", 13) : spinner(12), text,
        [["startup-terminal", "Show terminal", "view:terminal"]]);
    }
    if (c.status === "starting") return row(t.muted, spinner(12), `Starting ${this.providerName()}…`);
    if (c.status === "connecting" && !this.store.loaded) return row(t.muted, spinner(12), c.error ? `Connecting… (${c.error})` : "Connecting…");
    if (c.status === "reconnecting" || c.status === "connecting") return row(t.blocked, spinner(12), "Reconnecting…");
    if (s.phase === "exited" || s.phase === "error") return row(t.ansi1, icon("alert", 13), s.error ?? `${this.providerName()} exited`, restart(`Restart ${this.providerName()}`));
    if (s.phase === "handoff") {
      if (this.confirmClose) return row(t.blocked, icon("terminal", 13), `Close ${this.providerName()}'s terminal UI? What it's doing there stops.`,
        [["handoff-close", "Close it", "handoff:close"], ["handoff-cancel", "Cancel", "handoff:cancel"]]);
      return row(t.muted, icon("terminal", 13), `${this.providerName()} is open in its terminal UI. Quit it there, or come back here.`,
        [["handoff-show", "Show it", "handoff:show"], ["handoff-return", "Return to chat", "handoff:return"]]);
    }
    if (s.phase === "conflict") {
      const k = s.conflict ?? {};
      const where = k.chat ? "another chat" : `another ${this.providerName()}${k.pid ? ` (pid ${k.pid})` : ""}`;
      if (!k.chat) return row(t.blocked, icon("alert", 13), `This session is open in ${where}. Quit it there, then check again.`,
        [["conflict-again", "Check again", "restart"]]);
      return row(t.blocked, icon("alert", 13), `This session is open in ${where}. Two writers would corrupt it.`,
        [["conflict-go", "Go to that chat", "conflict:go"], ["conflict-take", "Take over", "conflict:take"]]);
    }
    const u = this.updater.bar(c.welcome, this.providerName());
    if (u) return row(t.muted, icon("rotate", 13), u.text, u.button ? [["update-restart", "Restart", "update:restart"]] : []);
    return null;
  }

  // Initial load before the host's first snapshot arrives: holds a centered preparing view so the
  // composer never flashes at the bottom of the pane and then jumps to the center.
  isPreparing() {
    if (this.launch) return false;
    const sharedEnded = Boolean(this.sharedChat && this.sharedHealth().ended);
    return isChatPreparing({
      loaded: this.store.loaded,
      connStatus: this.conn?.status ?? "connecting",
      phase: this.store.state.phase,
      sharedEnded,
    });
  }

  /** True while inapse-spaces' ChatPrepare modal is centered over this tab/pane. */
  isCoveredByLauncher() {
    const me = this.myPane();
    return isCoveredByLauncher(shared(COVER_SHARED), {
      paneId: me?.pane ?? this.place?.pane ?? null,
      tabId: me?.tab ?? this.place?.tab ?? null,
      providerId: this.providerId(),
    });
  }

  /** Computes strictly monotonic progress and stage label for the centered preparing screen. */
  preparingInfo() {
    const sh = this.sharedChat ? this.sharedHealth() : null;
    const sharedPhase = sh?.connState === "host_offline"
      ? "host_offline"
      : sh?.connState === "reconnecting"
        ? "relay_reconnecting"
        : null;
    const sharedDetail = this.sharedChat
      ? (sh?.connDetail && sh.connDetail !== "Connecting to shared chat…" ? sh.connDetail : null)
      : null;
    const info = preparingProgress({
      connStatus: this.conn?.status ?? "connecting",
      hasPlace: Boolean(this.place || this.peekMode || this.sharedChat),
      isView: Boolean(this.view),
      isShared: Boolean(this.sharedChat),
      sharedPhase,
      sharedDetail,
      sharedHostName: this.sharedChat ? (this.sharedMeta()?.hostName || null) : null,
      providerName: this.providerName(),
      elapsedMs: Date.now() - (this.openedAt ?? Date.now()),
      prevProgress: this.preparingBarMax ?? 0,
    });
    this.preparingBarMax = info.progress;
    return info;
  }

  // A new chat: nothing said yet (startup notices don't count).
  isEmpty() {
    return Boolean(this.launch || this.store.loaded) && !this.store.hasOlder && !this.store.items.some((it) => it.kind !== "notice") && !this.store.working();
  }

  // What the activity line says while Pi works or waits.
  activity() {
    const s = this.store.state;
    if (s.dialog) return { text: "Waiting for you", waiting: true, since: null };
    if (s.phase === "compacting") return { text: "Compacting…", since: null };
    if (s.phase !== "working") return null;
    if (s.provider === "codex" && s.activityText === "∞ Sleeping") {
      return { text: "∞ Sleeping · send a message to steer", since: null };
    }
    // Clean: what the agent last said it was doing, else the kind of step at work, in plain words
    // (the work group above it stays folded, so no raw command or path shows).
    if (this.isPlainMode()) return { text: plainProgress(this.store.items) ?? this.plainStep() ?? "Working", since: null };
    const live = typeof s.activityText === "string" && s.activityText.trim() ? s.activityText.trim() : null;
    const swarmLead = (() => {
      if (!s.swarm || s.swarm.done) return null;
      const ms = Array.isArray(s.swarm.members) ? s.swarm.members : [];
      const lead = ms.find((m) => !m.role_worker && !m.killed && m.name !== "coordinator" && m.status === "blocked")
        ?? ms.find((m) => !m.role_worker && !m.killed && m.name !== "coordinator" && m.status === "working" && m.activity)
        ?? ms.find((m) => !m.role_worker && !m.killed && m.name !== "coordinator" && m.status === "working")
        ?? null;
      if (!lead) return null;
      const detail = lead.status === "blocked" ? (lead.failure?.message || lead.activity || "Needs approval") : (lead.activity || "Working…");
      return `@${lead.name} · ${detail}`;
    })();
    const items = this.store.items;
    for (let i = items.length - 1; i >= 0 && i >= items.length - 40; i--) {
      const it = items[i];
      if (it.kind === "tool" && (it.status === "running" || it.status === "pending")) {
        // When the coordinator is parked in `swarm_wait`, surface live swarm worker activity instead of a frozen wait label.
        if (it.name === "swarm_wait" && (live || swarmLead)) return { text: live ?? swarmLead, since: null };
        // Code Mode: a Poll says what it waits for ("Waiting for #12 Run the tests"), a script its description.
        if (it.name === "Poll" && it.title) return { text: it.title, since: it.ts };
        if (it.name === "REPL" && it.title && it.title !== "REPL") return { text: `Running ${it.title}`, since: it.ts };
        if (it.title && it.title !== it.name) return { text: it.title, since: it.ts };
        return { text: `Running ${it.name}`, since: it.ts };
      }
      // Its row counts the seconds, or the live row of the folded card it's in (rows.js liveSteps).
      if (it.kind === "thinking" && it.streaming) return { text: live ?? swarmLead ?? "Working", since: null };
      if (it.kind === "assistant" && it.streaming) return { text: it.text ? "Writing" : (live ?? swarmLead ?? "Working"), since: null };
      if (it.kind === "user") break;
    }
    return { text: live ?? swarmLead ?? "Working", since: null };
  }

  // The one column everything shares: ≤ 800 px, centered, 24 px padding (12 below 600 px).
  column(el) {
    return div().w_full().flex().justify_center().child(el.w_full().min_w(0).max_w(COL_MAX).px(this.pad()));
  }

  // The widths the chat was laid out at, newest last (the E2E counts a split's reflows).
  // ---- what the agent's mods draw (modui.js)

  /** How tall this chat draws its pet (pet.js). */
  petHeight() {
    const cfg = shared("herdr.pet");
    const jarvis = Boolean(this.lastPetInput?.isJarvis);
    const asset = resolveChatPetAsset(cfg, {
      providerId: this.providerId(), chatKey: this.view || this.viewAttach || this.chat, jarvis: this.isJarvisChat(),
    });
    return resolveChatPetHeight(cfg, asset, jarvis);
  }

  /** Its pet's own view draws again, with what the chat just gave it. The app takes that from a task only, never from
   *  a render (it threw, and the pet was then drawn by the chat: the whole of it, for every frame of the pet). */
  redrawPet(cx) {
    if (this.petRedraw || typeof cx?.timer?.after !== "function") return;
    this.petRedraw = true;
    cx.timer.after(0, (cx) => {
      this.petRedraw = false;
      if (this.closed || !this.petView) return;
      try { this.petView.set_props({ ownerId: this.uid, rev: ++this.petRev }); }
      catch {
        this.petView = null; // released: the chat draws it itself
        cx.notify();
      }
    });
  }

  /** One more draw of the chat: its pet's box went out of sight, or came back. */
  lookAtPetAgain(cx, ms) {
    if (this.petLook || typeof cx?.timer?.after !== "function") return;
    this.petLook = true;
    cx.timer.after(Math.max(16, ms + 20), (cx) => {
      this.petLook = false;
      if (!this.closed) cx.notify();
    });
  }

  /** A mod's pane sits beside the timeline when the chat is wide enough, else above the composer. */
  modDocked() {
    if (!this.modUi?.ui?.panes?.length) return (this.modDock = false);
    const w = this.rightDockOpen || this.modDock ? this.outerW ?? this.width : this.width;
    return (this.modDock = Boolean(w && w >= DOCK_MIN));
  }

  modPaneW() {
    const ui = this.modUi.ui;
    const p = ui?.panes?.find((x) => x.id === ui.shown) ?? ui?.panes?.at(-1);
    const want = p?.columns ? p.columns * 7.5 + 26 : 380;
    return Math.round(Math.min(Math.max(want, 300), (this.outerW ?? this.width ?? 1000) * 0.45));
  }

  modInlineH() {
    const ui = this.modUi.ui;
    const p = ui?.panes?.find((x) => x.id === ui.shown);
    return Math.min(p?.rows ? p.rows * 18 + 60 : 300, 360);
  }

  // The store increments its version even for a clock or usage update. Keep the
  // rows across state-only patches; cachedRows still checks phase, dialog and style.
  // During a reply the last visible text row can change without regrouping the
  // history. Keep row ids and offsets, replacing only the row the renderer draws.
  advanceRowsCache(rec) {
    const hit = this._rowsCache;
    if (!hit || hit.ver + 1 !== this.store.version || hit.items !== this.store.items ||
        hit.len !== hit.items.length || rec.remove?.length) return;
    if (rec.upsert?.length) {
      if (rec.upsert.length !== 1 || (hit.phase !== "working" && hit.phase !== "compacting")) return;
      const item = rec.upsert[0];
      const i = hit.rows.length - 2; // activity follows the live answer
      const row = hit.rows[i];
      if (row?.kind !== "item" || row.item.id !== item.id || item !== hit.items[hit.len - 1]) return;
      // A first word, tool call, nested item or completed message can change
      // earlier folds, spacing or footers. Leave those to the full builder.
      if (!streamingAnswer(row.item) || !streamingAnswer(item)) return;
      hit.rows[i] = { ...row, item };
    }
    hit.ver = this.store.version;
  }

  /** Memoized spaced timeline rows; rebuilt only when store version, phase, dialog, or plainMode changes. */
  cachedRows(plainMode = this.isPlainMode()) {
    const s = this.store.state;
    const items = this.store.items;
    const ver = this.store.version;
    const phase = s.phase;
    const hasDialog = Boolean(s.dialog);
    const hit = this._rowsCache;
    if (
      hit &&
      hit.ver === ver &&
      hit.items === items &&
      hit.len === items.length &&
      hit.plainMode === plainMode &&
      hit.phase === phase &&
      hit.hasDialog === hasDialog
    ) {
      return hit.rows;
    }
    const rows = space(buildRows(items, s, { plainMode }));
    this._rowsCache = { ver, items, len: items.length, plainMode, phase, hasDialog, rows };
    return rows;
  }

  /** The chat, and a right-side docked panel (Image Gallery and/or ModUi pane) when wide enough. */
  withRightDock(el, cx) {
    const frameCtx = this._frameCtx;
    this._frameCtx = null;
    const hasMod = this.modDocked();
    const hasGallery = this.galleryDocked();
    this.rightDockOpen = hasMod || hasGallery;
    if (!this.rightDockOpen) return el;

    const t = frameCtx?.t ?? theme();
    const ctxObj = frameCtx ?? this.ctx(t);
    const both = hasMod && hasGallery;
    const showGallery = hasGallery && (!both || this.rightDockTab !== "mod");
    const dockW = showGallery ? this.galleryWidth() : this.modPaneW();

    let dockContent;
    if (showGallery) {
      dockContent = galleryPanel(this, t, ctxObj, { docked: true, width: dockW, showDockTabs: both });
    } else {
      const modPane = this.modUi.pane(t, ctxObj, { docked: true });
      if (both) {
        const outputsCount = filterGalleryMedia(this.sessionMedia(), "outputs").length;
        const tabBar = h_flex().flex_none().gap(4).px(10).py(6).items_center().border_l_1().border_b_1().border_color(t.border).bg(t.background)
          .child(h_flex().id("dock-tab-gallery").h(22).px(8).items_center().rounded(6).cursor_pointer().text_size(11.5).text_color(t.muted)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => this.control("dock:tab:gallery", cx))
            .child(`Gallery (${outputsCount})`))
          .child(h_flex().id("dock-tab-mod").h(22).px(8).items_center().rounded(6).cursor_pointer().text_size(11.5).font_medium().text_color(t.foreground).bg(t.raised)
            .on_click((_e, cx) => this.control("dock:tab:mod", cx))
            .child("Plugin"));
        dockContent = v_flex().size_full().min_h(0).child(tabBar).child(div().flex_1().min_h(0).child(modPane));
      } else {
        dockContent = modPane;
      }
    }

    const finishGalleryResize = (_e, cx) => {
      const r = this.galleryResize;
      if (!r) return;
      this.galleryResize = null;
      if (r.moved) {
        this._galleryResizeTapAt = 0;
        const finalW = clampGalleryWidth(r.width, this.outerW ?? this.width ?? 1200);
        this.prefs.galleryWidth = finalW;
        savePrefs(this.prefs);
      }
      cx?.notify?.();
    };
    const moveGalleryResize = (e, cx) => {
      const r = this.galleryResize;
      if (!r) return;
      if ("pressed_button" in (e ?? {}) && e.pressed_button !== "left") {
        finishGalleryResize(e, cx);
        return;
      }
      const posX = Number(e?.position?.x);
      if (!Number.isFinite(posX)) return;
      const rawDx = r.startX - posX;
      if (!r.moved && Math.abs(rawDx) < 2) return;
      r.moved = true;
      const logicalDx = rawDx / appZoom();
      const nextW = clampGalleryWidth(r.startW + logicalDx, this.outerW ?? this.width ?? 1200);
      if (nextW !== r.width) {
        r.width = nextW;
        cx?.notify?.();
      }
    };
    const startGalleryResize = (e, cx) => {
      cx?.stop_propagation?.();
      const now = Date.now();
      const clickCount = Number(e?.click_count) || 0;
      const rapidTap = Boolean(this._galleryResizeTapAt && now - this._galleryResizeTapAt <= 360);
      if (clickCount >= 2 || rapidTap) {
        this.galleryResize = null;
        this._galleryResizeTapAt = 0;
        this.prefs.galleryWidth = null;
        savePrefs(this.prefs);
        cx?.notify?.();
        return;
      }
      this._galleryResizeTapAt = now;
      const posX = Number(e?.position?.x);
      if (!Number.isFinite(posX)) return;
      this.galleryResize = { startX: posX, startW: dockW, width: dockW, moved: false };
      cx?.notify?.();
    };

    const resizeHandle = showGallery
      ? div().id("gallery-resizer").absolute().top(0).bottom(0).left(-3).w(6).cursor_ew_resize()
          .on_hover((h, cx) => { this.galleryResizeHover = h; cx.notify(); })
          .on_mouse_down("left", startGalleryResize)
          .child(div().w(2).h_full().ml(2).bg(this.galleryResize || this.galleryResizeHover ? alpha(t.accent, 0.55) : alpha(t.border, 0)))
      : null;

    return h_flex().id("chat-outer").size_full().min_h(0)
      .when(Boolean(this.galleryResize), (x) => x.cursor_ew_resize().on_window_mouse_move(moveGalleryResize).on_window_mouse_up("left", finishGalleryResize))
      .on_size_change((sz, cx) => {
        if (Math.abs(sz.width - (this.outerW ?? 0)) > 0.5 || Math.abs(sz.height - (this.outerH ?? 0)) > 0.5) {
          this.outerW = sz.width;
          this.outerH = sz.height;
          this.reportModRoom(cx);
          cx.notify();
        }
      })
      .child(div().flex_1().min_w(0).h_full().child(el))
      .child(div().relative().flex_none().h_full().w(dockW).child(dockContent).when(Boolean(resizeHandle), (x) => x.child(resizeHandle)));
  }

  /** The room the band and the pane have, for the mods' `e.viewport`. */
  reportModRoom(cx) {
    if (!this.modUi?.any()) return;
    const docked = this.modDocked();
    const pane = docked ? { w: this.modPaneW() - 26, h: (this.outerH ?? 600) - 60 } : { w: this.colW() - 26, h: this.modInlineH() - 60 };
    this.modUi.report(this.colW(), pane, docked, cx);
  }

  sized(w) {
    (this.widths ??= []).push(Math.round(w));
    if (this.widths.length > 16) this.widths.shift();
    this.debug.mark();
  }

  pad() {
    return this.width && this.width < 600 ? 12 : 24;
  }

  colW() {
    return Math.min(COL_MAX, this.width || COL_MAX) - 2 * this.pad();
  }

  ctx(t, precomputedActEntries = null) {
    const hasActivity = this.supportsActivity();
    const plainMode = this.isPlainMode();
    const findQuery = this.find?.query?.trim() || null;
    return {
      t, mono: monoFont(), expanded: this.expanded, full: this.full, cwd: this.cwd, colW: this.colW(), now: Date.now(),
      codeBg: t.background, line: alpha(t.border, 0.7), hover: this.hover, activity: this.activity(),
      activityOpen: hasActivity && this.activityOpen, activityLogCount: (precomputedActEntries ?? this.activityLogEntries()).length,
      activityKey: hasActivity ? keyHint("expandInfo") : null, toggleActivity: hasActivity ? (cx) => this.toggleActivity(cx) : null,
      // A finished block's retained view, mounted by `mount`; null: none yet, or it was released (rich.js draws it inline).
      mountView: (key, mount) => this.code.mount(key, mount),
      toggle: (id, cx) => this.toggle(id, cx), more: (id, cx) => this.more(id, cx),
      copy: (id, text, cx) => this.copy(id, text, cx), copied: (id) => this.copiedAt.has(id),
      enlarge: (p, size, cx) => this.enlarge(p, size, cx), svgSize: (p) => this.svgSize(p), traceThumb: (p, w, h) => this.thumbsSeen?.add(p, w, h),
      previewPaste: (id, cx) => this.openPastePreview(id, cx),
      previewDoc: (id, cx) => this.openDocPreview(id, cx),
      toggleDocMode: (id, cx) => this.toggleDocMode(id, cx),
      // A terminal's chat view: its terminal, back to the chat once the TUI is at its prompt (a question answered there).
      terminalView: this.view ? (cx) => this.visitTerminal(cx) : null,
      imageRel: (p, opts) => this.imageRel(p, opts), imagePending: (p) => this.imagePending(p), imageThumb: (p) => this.imageThumb(p),
      quote: (/** @type {any} */ it, /** @type {import("gpui-kit").Context} */ cx, /** @type {string | null} */ shownText = null) => this.quote(it, cx, shownText),
      messageMenu: (/** @type {any} */ it, /** @type {string} */ text, /** @type {string | null} */ original = null) => this.openMessageMenu({ it, text, original }),
      plainMode,
      plainStep: plainMode ? this.plainStep() : null,
      onSelect: (/** @type {string} */ vid, /** @type {any} */ sel, /** @type {any} */ meta, /** @type {import("gpui-kit").Context} */ cx) => this.onTextSelection(vid, sel, meta, cx),
      findQuery,
      findColor: findQuery ? alpha(t.ansi3 ?? t.accent, 0.35) : null,
      runBang: this.sub || this.sharedChat ? null : this.bangTarget(),
      readOnly: this.isSharedReadOnly(),
      viewerName: this.sharedMeta()?.viewerName ?? null,
      openFile: (p, line, cx) => this.openFile(p, line, cx), onLink: (/** @type {string} */ url, /** @type {import("gpui-kit").Context} */ cx) => this.onLink(url, cx), editResend: (it, cx) => this.editResend(it, cx),
      linkSession: (/** @type {string} */ text) => this.linkSessionText(text),
      resolveSession: (/** @type {string} */ tok, /** @type {string} */ before) => this.cachedSessionIndex().resolve(tok, before),
      openSession: (/** @type {string} */ addr, /** @type {import("gpui-kit").Context} */ cx) => this.openSession(addr, cx),
      setHover: (id, on, cx) => this.setHover(id, on, cx), svgHover: this.svgHover ?? null, findItem: this.find?.current?.id ?? this.jumpHighlightId ?? null,
      galleryOpen: Boolean(this.galleryState?.open), inlineImages: this.inlineImagesMode(), openGallery: (cx) => this.openGallery(cx), openGalleryForItem: (itemId, cx) => this.openGalleryForItem(itemId, cx),
      setSvgHover: (key, on, cx) => this.setSvgHover(key, on, cx), groupOpen: (id) => this.groups.get(id),
      groupAnim: (id) => this.groupAnims.get(id) ?? null, groupMeasured: (id, h, cx) => this.groupMeasured(id, h, cx),
      modelName: (m) => this.modelName(m), showCost: this.caps()?.cost !== false,
      children: this.children, color: (fg) => (fg?.startsWith("#") ? fg : t[fg] ?? null),
    };
  }

  modelName(m) {
    const s = this.store.state.model;
    if (s && (`${s.provider}/${s.id}` === m || s.id === m)) return s.name || s.id;
    // An alias resolved by the agent ("haiku" → "claude-haiku-5-5"): the current model's name.
    if (s?.id && s.name && String(m).toLowerCase().includes(String(s.id).toLowerCase())) return s.name;
    const known = this.modelNames?.get(m);
    return known ?? String(m).split("/").pop();
  }

  render(cx) {
    if (this.messageMenuView) return this.messageMenuView.render(cx);
    if (this.btwView) return this.btwView.render(cx);
    if (this.viewer) return this.viewer.render(cx);
    if (this.termbar) return this.termbar.render(cx);
    // The host's hidden pane took the focus (agent.focus, the agents list, cmd-]): a
    // focus change re-renders, so give it back now, not on the next tick.
    const fp = focused()?.pane;
    if (fp && fp === this.hide?.pane && !this.handoff) cx.spawn(async (cx) => { await cx.sleep(1); if (this.redirectFocus(cx)) { this.redirectsFromRender = (this.redirectsFromRender ?? 0) + 1; this.debug.mark(); cx.notify(); } });
    const t0 = Date.now();
    const prevFrame = beginChatFrame();
    this._inFrame = true;
    this._frameFocusedPane = fp ?? null;
    let el;
    try {
      el = this.withRightDock(this.renderChat(cx), cx);
    } catch (e) {
      // A render that throws keeps the last frame: say why in the dump (and on screen).
      this.renderError = `${message(e)} ${String(e?.stack ?? "").split("\n").slice(0, 4).join(" | ")}`;
      this.debug.mark();
      this.makeCodeSoon(cx);
      return div().p(16).text_color(theme().ansi1).child(`render failed: ${this.renderError}`);
    } finally {
      this._inFrame = false;
      this._frameReplyStyle = undefined;
      this._frameFocusedPane = undefined;
      endChatFrame(prevFrame);
    }
    this.makeCodeSoon(cx);
    this.renderError = null;
    const ms = Date.now() - t0;
    const p = (this.perf ??= { n: 0, total: 0, max: 0 });
    p.n++; p.total += ms; p.max = Math.max(p.max, ms);
    return el;
  }

  renderChat(cx) {
    this.renders = (this.renders ?? 0) + 1;
    this.consumeBtwQuote(cx);
    this.consumeGalleryJump(cx);
    this.consumeGalleryQuote(cx);
    this.consumeGalleryToggle(cx);
    this.publishGalleryPane();
    const t = theme();
    const s = this.store.state;
    const plainMode = this.isPlainMode();
    if (this.replyStyle() !== this.seenReplyStyle) {
      if (this.seenReplyStyle !== undefined) this.clearSelections(cx);
      this.seenReplyStyle = this.replyStyle();
    }
    this._frameCtx = null;
    const rows = (this.rows = this.cachedRows(plainMode));
    this.children = rows.children;
    const actEntries = this.activityLogEntries();
    const c = (this._frameCtx = this.ctx(t, actEntries));
    const preparing = this.isPreparing();
    const empty = this.isEmpty();
    const banner = preparing ? null : this.banner(t);
    const widgets = s.capabilities?.extensionUi === false ? [] : s.widgets;
    const above = widgets.filter((w) => w.placement !== "belowEditor");
    const below = widgets.filter((w) => w.placement === "belowEditor");
    // The open menu or picker: an overlay above the composer (a Popup anchored to it,
    // painted over the timeline), never in the flow.
    const menu = this.picker ? this.picker.view(t, (a, cx) => this.action(a, cx), { onOutside: (cx) => this.outside(cx) })
      : menuView(this.composer.menu, t, { onPick: (i, cx) => this.pickMenu(i, cx), onWheel: (dy, cx) => this.wheel(dy, cx),
        onOutside: (cx) => this.outside(cx), keys: (name) => this.slashKey(name) });
    const working = this.store.working();
    const keyName = (a, plain) => { const k = keyHint(a); return k === "↩" ? plain : k; };
    const sendKey = keyName("steer", "Enter");
    const followKey = keyName("followUp", null);
    const upQueued = !s.dialog && !this.composer.value.trim() && !this.composer.chips.length && !this.composer.history
      ? this.store.editableQueuedForUp()
      : null;
    const sendNowOnEnter = resolveEmptyComposerEnter({
      mode: "auto",
      value: this.composer.value,
      chips: this.composer.chips,
      dialog: s.dialog,
      picker: this.picker,
      menu: this.composer.menu?.items?.length ? this.composer.menu : null,
      history: this.composer.history,
      editingQueued: Boolean(this.editingQueued),
      sendingNow: Boolean(this.sendingNow),
      queue: s.queue,
    }).kind === "send_now";
    const launchHint = this.launch && !s.dialog && (!this.launch.status || this.launch.status === "waiting")
      ? (this.launch.queued ? "Queued · sends when ready. Edit to cancel." : "Starting… Enter sends when ready.")
      : null;
    const hintText = this.flashText?.text ?? launchHint ?? (s.dialog
      ? (s.dialog.method === "permission" ? "Answer above · Esc denies" : s.dialog.method === "artifact" ? "Review above · Enter approves · Esc dismisses" : "Answer above · Esc cancels")
      : working
      ? [
          upQueued && "↑ edits queued",
          sendNowOnEnter
            ? sendKey && `${sendKey} sends now`
            : sendKey && `${sendKey} ${s.capabilities?.steer === false ? "queues" : "steers"}`,
          !sendNowOnEnter && followKey && `${followKey} after this run`,
          "Esc stops",
        ].filter(Boolean).join(" · ")
      : upQueued || (sendNowOnEnter && sendKey)
      ? [upQueued && "↑ edits queued", sendNowOnEnter && sendKey && `${sendKey} sends now`].filter(Boolean).join(" · ")
      : this.peekMode && this.composer.focused && !this.composer.value ? "Esc closes" : null);
    // A new chat's card is the full one (+, hint, mic and send in it); once there's a conversation it's a
    // reply's, one row as in the Claude app, with the mic kept beside send and + and the hint moving under it.
    // (Before the history loads it's the full card: a new chat's stays so, without a flash.)
    const compact = (this.composerCompact = this.store.loaded && !empty);
    const hintColor = this.flashText ? t.blocked : t.dim;
    const sharedReadOnly = this.isSharedReadOnly();
    const sharedMeta = this.sharedMeta();
    const sharedApproval = this.sharedApprovalCard(t);
    const quotaCard = !s.dialog ? this.quotaCard(t) : null;
    const dialogEl = s.dialog
      ? (s.dialog.method === "artifact"
        ? artifactDialogCard(this, s.dialog, s.dialogsPending, t, c)
        : this.dialog.view(s.dialog, s.dialogsPending, t, (k, v, cx) => this.answer(k, v, cx), c))
      : null;
    this.recapReplies?.sync(cx);
    const recapFlags = {
      hasDialog: Boolean(dialogEl),
      hasSharedApproval: Boolean(sharedApproval),
      hasQuotaCard: Boolean(quotaCard),
      hasRunAsk: Boolean(this.runAsk),
    };
    this.recapRenderFlags = recapFlags;
    const footerAtBottom = this.timeline.sticky || (this.timeline.viewH > 0 && this.timeline.total <= this.timeline.viewH);
    const recapFooter = !empty && !preparing
      ? (this.recapReplies?.footerView(t, { ...recapFlags, canEmbedReplies: footerAtBottom }) ?? null)
      : null;
    const embeddedInFooter = Boolean(recapFooter?.embedsReplies);
    const recapReplyCard = this.recapReplies?.view(t, { ...recapFlags, embeddedInFooter }) ?? null;
    const recapShortcutsArmed = Boolean(
      recapFooter?.armShortcuts
      || (recapReplyCard && this.recapReplies?.activeCard(recapFlags)?.shortcuts !== false),
    );
    this.composer.recapCard = Boolean(recapShortcutsArmed && !this.recapReplies?.sending);
    c.recapFooterEl = recapFooter?.el ?? null;
    const recapVisible = Boolean(recapFooter?.el);
    this._recapVisibleLastFrame = recapVisible;
    const hasActivity = this.supportsActivity();
    const actCollapse = resolveActivityAutoCollapse({
      supportsActivity: hasActivity,
      working,
      recapVisible: this.activityResize ? false : recapVisible,
      activityOpen: this.activityOpen,
      pinnedForRecap: this._activityPinnedForRecap,
      restoreOnWork: this._activityRestoreOnWork,
    });
    if (actCollapse.changed) {
      this.activityOpen = actCollapse.activityOpen;
      this._activityPinnedForRecap = actCollapse.pinnedForRecap;
      this._activityRestoreOnWork = actCollapse.restoreOnWork;
      if (!this.activityOpen) {
        this.activityPointerDown = false;
        this.activityResize = null;
        this.activityResizeHover = false;
        if (this.textSelection?.itemId === "activity") this.textSelection = null;
      }
      c.activityOpen = hasActivity && this.activityOpen;
    }
    const hasPlan = Boolean(s.plan?.steps?.length);
    const planFinished = hasPlan ? planProgress(s.plan).finished : false;
    const planCollapse = resolvePlanAutoCollapse({
      hasPlan,
      planFinished,
      working,
      recapVisible,
      planOpen: this.planOpen,
      pinnedForRecap: this._planPinnedForRecap,
      restoreOnWork: this._planRestoreOnWork,
    });
    if (planCollapse.changed) {
      this.planOpen = planCollapse.planOpen;
      this._planPinnedForRecap = planCollapse.pinnedForRecap;
      this._planRestoreOnWork = planCollapse.restoreOnWork;
    }
    const plus = this.sharedChat ? null : plusButton(this, t, { side: compact ? 26 : 30 });
    const mic = sharedReadOnly ? null : micButton(this, t);
    const editBar = sharedReadOnly ? null : editingQueuedBar(this, t, { compact, working });
    const editColor = this.editingQueued ? (this.editingQueued.lane === "followUp" ? t.ansi3 : t.ansi4) : null;
    const composer = sharedReadOnly
      ? h_flex().id("shared-readonly-bar").w_full().min_h(40).px(12).py(8).gap(8).items_center().rounded(10)
          .border_1().border_color(t.border).bg(t.surface).text_size(12.5).text_color(t.muted)
          .child(icon("eye", 13.5).text_color(t.dim))
          .child(div().flex_1().min_w(0).whitespace_normal()
            .child(`View-only shared chat · Ask ${sharedMeta?.hostName || "the host"} to switch to Collaborate to send messages.`))
      : Popup.new("composer-anchor", this.composer.view(t, { ...c, working, stoppable: working || this.hasRunningBang(), compact, plus: compact ? null : plus, mic,
          editingQueuedBar: editBar, editingQueuedLane: this.editingQueued?.lane ?? null, editingQueuedColor: editColor,
          hint: compact ? null : hintText, hintColor, action: (a, cx) => this.action(a, cx) }))
          .anchor("bottom_left").w_full()
          .when(Boolean(menu), (e) => e.content(div().w(this.colW()).pb(8).child(menu)));
    // A mod's pane or Image Gallery where there's no room beside the timeline: above the composer.
    const modInline = !this.modDocked() ? this.modUi.pane(t, c, { docked: false, maxH: this.modInlineH() }) : null;
    const galleryInline = this.galleryState?.open && !this.galleryDocked()
      ? galleryPanel(this, t, c, { docked: false, width: this.colW(), maxH: 300 })
      : null;
    const galleryBar = !this.galleryState?.open ? galleryNarrowBar(this, t) : null;
    // Its height is in the dump: an open menu must not change it (an overlay, not the flow).
    if (actEntries.length === 0 && this.textSelection?.itemId === "activity") this.textSelection = null;
    const actSelecting = this.activityPointerDown || this.textSelection?.itemId === "activity";
    if (actEntries.length < this.activityScrollCount) this.activityScrollCount = actEntries.length;
    else if (this.activityOpen && this.activityFollow && !actSelecting && actEntries.length > this.activityScrollCount) {
      this.activityScrollCount = actEntries.length;
      this.activityScroll.scroll_to_item(actEntries.length - 1);
    } else if (this.activityOpen && !this.activityFollow && !actSelecting && typeof this.activityScroll?.offset === "function") {
      const off = this.activityScroll.offset();
      const vp = this.activityScroll.viewport_size();
      const ct = this.activityScroll.content_size();
      if (ct.height > 0 && off.y + vp.height >= ct.height - 2) this.activityFollow = true;
    }
    this._lastComposerRenderSig = this.composerRenderSig();
    const bottom = v_flex().id("chat-bottom").w_full().gap(8)
      .on_size_change((sz, cx) => {
        if (Math.abs(sz.height - (this.bottomH ?? 0)) > 0.5) {
          const prevH = this.bottomH ?? 0;
          this.bottomH = sz.height;
          this.debug.mark();
          if (prevH > 0) cx?.notify?.();
        }
      })
      .when(Boolean(dialogEl), (e) => e.child(dialogEl))
      .when(Boolean(sharedApproval), (e) => e.child(sharedApproval))
      .when(Boolean(quotaCard), (e) => e.child(quotaCard))
      .when(Boolean(this.runAsk) && !s.dialog, (e) => e.child(this.runCard(t)))
      .when(Boolean(recapReplyCard), (e) => e.child(recapReplyCard))
      .children([modInline, galleryInline, galleryBar, widgetTray(this, above, t), btwStrip(this, s, t), artifactStrip(this, s, t), swarmDrawer(this, s, t, c), swarmStrip(this, s, t), backgroundStrip(this, s, t), activityDrawer(this, s, t, actEntries), queueChips(this, s, t), planStrip(this, s, t), this.modUi.band(t, c)].filter(Boolean))
      .children(this.sharedChat || this.sub || this.peekMode ? [] : conversationRows(this, t))
      .when(this.failedSends.length > 0, (e) => e.child(this.unsentCard(t)))
      .child(composer)
      .children([widgetTray(this, below, t)].filter(Boolean))
      // Under the card, as the Claude app has it: the folder and its branch; the model, its effort and the mode.
      .child(div().px(4).child(underRow(this, t, {
        width: this.colW() - 8,
        recap: compact && !preparing && this.recapReplies?.composerShortcut(recapVisible, footerAtBottom),
        ...(compact ? { lead: [plus], hint: hintText, hintColor } : {}),
      })));
    // The terminal view's own Chat | Terminal pill, unless the top bar has the switch: at the top right, or in a slim row.
    const pill = Boolean(this.view) && !this.sub && !this.barSwitch();
    const floats = pill && this.viewFloats();
    const gPlan = this.glassPlan(t);
    const glass = this.glassColumn(t, gPlan);
    let root = v_flex().id("herdr-chat").key_context("HerdrChat").size_full().min_h(0).bg(gPlan.chatBg).text_color(t.foreground).text_size(13)
      .when(Boolean(this.activityResize), (el) => el.cursor_ns_resize())
      .relative().children(glass ? [glass] : [])
      .on_size_change((sz, cx) => {
        this.height = sz.height;
        if (Math.abs(sz.width - this.width) > 0.5) { this.width = sz.width; this.sized(sz.width); this.reportModRoom(cx); cx.notify(); }
        // A hidden pane gets no room: shown or hidden, by this app's flip or another's, the face is read again now.
        if (this.view) { this.faceReadAt = 0; this.faceAgain = this.faceReading; }
      })
      .on_drop((e, cx) => this.drop(e.paths ?? [], cx))
      .children(this.sharedChat ? [this.sharedBar(t)].filter(Boolean) : this.sub ? [this.subBar(t)] : pill && !floats ? [h_flex().flex_none().w_full().justify_end().pt(4).px(10).child(this.viewBar(t))] : [])
      .children(banner ? [div().flex_none().pt(10).child(this.column(div().child(banner)))] : []);
    for (const a of Object.keys(SHORTCUTS)) root = root.on_action(actionName(a), (_e, cx) => this.shortcut(a, cx));
    // Super+C's Ctrl+Shift+C (or Ctrl+Insert) outside an input: copy the active TextView selection.
    root = root.on_action("herdrchat_copy", (_e, cx) => this.copySelectedText(cx));
    // Typing, pasting, and the pointer over the chat: the composer claims the keyboard (claim.js).
    root = root.on_action("herdrchat_paste_anywhere", (_e, cx) => this.pasteAnywhere(cx))
      .on_action("herdrchat_paste_anywhere_external", (_e, cx) => this.pasteAnywhere(cx, { preferExternal: true }))
      .on_key_down((e, cx) => this.typeAnywhere(e, cx))
      .on_hover((h, cx) => this.hoverClaim(h, cx))
      .on_mouse_down("left", () => this.pressIn())
      .on_mouse_down("right", () => this.openPaneMenu())
      .on_mouse_down_out(() => { this.keysElsewhere = true; });
    if (this.rootFocus) root = root.track_focus(this.rootFocus);

    if (preparing) {
      if (this.isCoveredByLauncher()) {
        return this.hud(root.child(v_flex().id("chat-preparing-covered").flex_1().min_h(0)), t, floats, c);
      }
      const prep = this.preparingInfo();
      return this.hud(root.child(v_flex().flex_1().min_h(0).justify_center().pb(40)
        .child(this.column(preparingState(this, t, prep)))), t, floats, c);
    }

    if (this.sharedChat && !this.store.loaded) {
      return this.hud(root.child(v_flex().flex_1().min_h(0).justify_center().pb(40)
        .child(this.column(sharedUnavailableState(this, t, this.sharedUnavailableInfo())))), t, floats, c);
    }

    const petCfg = shared("herdr.pet");
    const petActiveCfg = Boolean(petCfg && typeof petCfg === "object" && petCfg.enabled !== false && petCfg.chatView !== "off");
    // The boxes a pet can be let go on (pet-boxes.js), and the row it stands in when it was let go on one of them.
    const petZoomNow = appZoom();
    const petBoxesOn = Boolean(petCfg && typeof petCfg === "object" && petActiveCfg && petCfg.areas === true);
    this.petBoxes ??= new ChatBoxes({
      petH: () => this.petHeight(),
      onInset: (inset, cx) => { if (this.chatPet?.perchMoved(inset)) cx?.notify?.(); },
    });
    const petBoxesNew = this.petBoxes.begin({
      pane: this.place?.pane ?? null, zoom: petZoomNow, pad: this.pad(), on: petBoxesOn, perch: petBoxesOn ? this.chatPet?.perchBox : null,
    });
    if (petBoxesNew) {
      // The answers' own views (codeview.js) don't redraw with the chat: the ones with a table have boxes too. A view
      // can't be redrawn from inside a render, so right after it.
      const tables = [...this.codeViews.values()].filter((v) => v.props?.markdown?.includes("|"));
      if (tables.length && typeof cx?.timer?.after === "function") {
        cx.timer.after(0, (cx) => { for (const { entity } of tables) try { cx.notify(entity); } catch {} });
      }
    }
    const petLanded = petBoxesOn ? this.petBoxes.takeArrival() : null;
    if (petLanded) {
      this.chatPet?.land(petLanded, this.view || this.viewAttach || this.chat || this.place?.pane || "");
      this.petBoxes.perch = this.chatPet?.perchBox ?? null;
    }
    c.petBox = petBoxesOn ? (el, id, label) => this.petBoxes.box(el, id, label) : null;
    if (c.petBox && c.recapFooterEl) c.recapFooterEl = c.petBox(div().w_full().min_w(0).child(c.recapFooterEl), "recap", "Recap");
    const petRow = petActiveCfg && this.petView && !empty ? this.chatPet?.perchRow ?? null : null;
    // Jarvis's own chat always has his pet; how it behaves (`isJarvisChat`) goes for any chat with that pet.
    const jarvisChat = petActiveCfg && this.isJarvisChat();
    const isJarvisChat = jarvisChat || Boolean(petActiveCfg && petCfg?.active?.id === "jarvis-echo");
    const buildBottomWithPet = (activeTimelineRows = null) => {
      let chatPet = null;
      // Its row is only there to stand in once it's drawn: else it's over the composer.
      const petRowY = petRow && activeTimelineRows ? this.timeline.rowY(petRow) : null;
      const petInRow = petRowY !== null;
      if (!petActiveCfg) {
        this.lastPetInput = null;
        this.lastPetSig = "";
        this.chatPet?.disable?.(this.place?.pane ?? null, Date.now(), this._frameFocusedPane ?? null);
      } else {
        let lastAssistantStop = null;
        const chatItems = this.store.items;
        if (Array.isArray(chatItems)) {
          for (let i = chatItems.length - 1; i >= 0; i--) {
            if (chatItems[i]?.kind === "assistant") { lastAssistantStop = chatItems[i]?.stopReason ?? null; break; }
          }
        }
        const petZoom = appZoom();
        const petPaneW = this.timeline.viewW || (this.width ? this.width / petZoom : 0) || COL_MAX;
        const petHasModDock = this.modDocked();
        const petHasGalleryDock = this.galleryDocked();
        const petDockOpen = petHasModDock || petHasGalleryDock;
        const petShowGallery = petHasGalleryDock && (!petHasModDock || this.rightDockTab !== "mod");
        const petDockW = petDockOpen ? (petShowGallery ? this.galleryWidth() : this.modPaneW()) : 0;
        const petOuterPaneW = petDockOpen
          ? Math.max(petPaneW, (this.outerW ? this.outerW / petZoom : 0) || (petPaneW + petDockW))
          : petPaneW;
        const petColOuterW = Math.min(COL_MAX, petPaneW);
        const petBottomH = this.bottomH ? this.bottomH / petZoom : 110;
        const petPaneH = (this.height ? this.height / petZoom : 0) || ((this.timeline.viewH || 480) + petBottomH);
        const petProviderId = this.providerId();
        const petChatKey = this.view || this.viewAttach || this.chat;
        let userBubblePerch = null;
        if (isJarvisChat && !empty && Array.isArray(activeTimelineRows) && activeTimelineRows.length > 0 && this.timeline.viewH > 0) {
          const petAsset = resolveChatPetAsset(petCfg, { providerId: petProviderId, chatKey: petChatKey, jarvis: jarvisChat });
          const petH = resolveChatPetHeight(petCfg, petAsset, true);
          userBubblePerch = resolveDoneUserBubblePerch({
            rows: activeTimelineRows,
            rowHeight: (r) => this.timeline.h(r),
            viewH: this.timeline.viewH,
            top: this.timeline.top,
            sticky: this.timeline.sticky,
            hasOlder: Boolean(this.store.hasOlder),
            petHeight: petH,
            bottomGap: 20,
            isUserBubble: isUserBubbleRow,
          });
        }
        const petInput = {
          working: this.isWorking(),
          hasDialog: Boolean(s.dialog) || pendingArtifactsOf(s.artifacts).length > 0,
          hasRunAsk: Boolean(this.runAsk),
          viewStatus: this.viewStatus ?? null,
          phase: s.phase ?? null,
          lastStopReason: lastAssistantStop,
          providerId: this.providerId(),
          provider: this.providerName(),
          chatKey: petChatKey,
          isJarvis: isJarvisChat,
          jarvisChat,
          userBubblePerch,
          perchRow: petInRow ? petRow : null,
          // In steps: it only tells whether its bubble still fits above it.
          perchRoom: petInRow ? Math.round((petRowY + (this.chatPet?.perch?.iy ?? 0)) / 8) * 8 : 0,
          colW: this.colW(),
          colOuterW: petColOuterW,
          colPad: this.pad(),
          paneW: petPaneW,
          outerPaneW: petOuterPaneW,
          paneH: petPaneH,
          bottomH: petBottomH,
          isEmpty: empty,
          zoom: petZoom,
          activityLog: s.activityLog,
          items: this.store.items,
          swarm: s.swarm,
          t,
          paneId: this.place?.pane ?? null,
          isClosed: () => Boolean(this.closed),
        };
        this.lastPetInput = petInput;
        const actLogArr = Array.isArray(s.activityLog) ? s.activityLog : null;
        const actTail = actLogArr && actLogArr.length ? actLogArr[actLogArr.length - 1] : null;
        const itemTail = Array.isArray(chatItems) && chatItems.length ? chatItems[chatItems.length - 1] : null;
        const swarmSig = Array.isArray(s.swarm?.workers)
          ? s.swarm.workers.map((w) => `${w.id ?? ""}:${w.status ?? ""}:${w.activity ?? ""}`).join(",")
          : "";
        const rawPaneComm = shared("herdr.pane.comm");
        const commEdge = rawPaneComm && typeof rawPaneComm === "object" && Array.isArray(rawPaneComm.edges) && petInput.paneId
          ? rawPaneComm.edges.find((e) => e && (e.state === "active" || e.state === "blocked") && (e.fromPane === petInput.paneId || e.toPane === petInput.paneId))
          : null;
        const commIsSender = Boolean(commEdge && commEdge.fromPane === petInput.paneId);
        const commGaze = commEdge
          ? (Number.isInteger(commIsSender ? commEdge.fromGaze : commEdge.toGaze)
            ? (commIsSender ? commEdge.fromGaze : commEdge.toGaze)
            : -1)
          : -1;
        const commSig = commEdge
          ? `${commEdge.key ?? ""}:${commEdge.state}:${commEdge.kind}:${commEdge.at}:${commIsSender ? "s" : "r"}:${commGaze}`
          : "";
        const winNow = frameWindow();
        const perchSig = userBubblePerch ? `${userBubblePerch.rowId ?? ""}:${userBubblePerch.y}` : "";
        const petSig = [
          petInput.working ? 1 : 0,
          petInput.hasDialog ? 1 : 0,
          petInput.hasRunAsk ? 1 : 0,
          this.viewStatus ?? "",
          s.phase ?? "",
          lastAssistantStop ?? "",
          petInput.providerId ?? "",
          petInput.chatKey ?? "",
          jarvisChat ? 2 : isJarvisChat ? 1 : 0,
          perchSig,
          petInput.perchRow ?? "",
          petInput.perchRoom,
          this.chatPet?.perch ? JSON.stringify(this.chatPet.perch) : "",
          carriedPet(),
          petCfg?.home ?? "",
          Math.round(petInput.colW),
          Math.round(petPaneW),
          Math.round(petOuterPaneW),
          Math.round(petPaneH),
          Math.round(petBottomH),
          empty ? 1 : 0,
          petZoom,
          actLogArr ? actLogArr.length : 0,
          actTail ? `${actTail.id ?? ""}:${actTail.tool ?? ""}:${actTail.status ?? ""}:${actTail.text ?? ""}` : "",
          Array.isArray(chatItems) ? chatItems.length : 0,
          itemTail ? `${itemTail.id ?? ""}:${itemTail.kind ?? ""}:${itemTail.tool ?? ""}:${itemTail.status ?? ""}:${itemTail.streaming ? 1 : 0}` : "",
          swarmSig,
          commSig,
          petInput.paneId ?? "",
          winNow?.active !== false ? 1 : 0,
          t.background ?? "",
          t.accent ?? "",
        ].join("|");
        let petOverlayEl = null;
        if (this.petView) {
          if (petSig !== this.lastPetSig) {
            this.lastPetSig = petSig;
            this.redrawPet(cx);
          }
          petOverlayEl = petInRow ? div().size(0) : div().absolute().top(0).left(0).right(0).h(0).child(this.petView);
        }
        // Pass per-frame host snapshots ONLY to the inline fallback (never into lastPetInput, so ChatPetView stays independently reactive).
        chatPet = petOverlayEl
          ? { overlay: petOverlayEl }
          : (this.chatPet?.render({
              ...petInput,
              cfg: petCfg ?? null,
              rawPaneComm: rawPaneComm ?? null,
              focusedPane: this._frameFocusedPane ?? null,
              win: winNow ?? null,
              cx,
            }) ?? null);
      }
      const petOffsetTop = chatPet && !chatPet.overlay ? (chatPet.top ?? -(chatPet.height - 6)) : 0;
      const bottomWithPet = chatPet
        ? v_flex().relative().w_full().child(bottom)
            .child(chatPet.overlay ?? (chatPet.left !== null && chatPet.left !== undefined
              ? div().absolute().top(petOffsetTop).left(chatPet.left).child(chatPet.el)
              : div().absolute().top(petOffsetTop).right(10).child(chatPet.el)))
        : bottom;
      return this.petBoxes.frame(bottomWithPet, "bottom");
    };

    if (empty) {
      // Startup notices (an extension's warning) don't end the empty state: they show under it.
      const notes = rows.filter((r) => r.kind === "item" && r.item.kind === "notice").slice(-3);
      return this.hud(root.child(v_flex().flex_1().min_h(0).justify_center().pb(40)
        .child(this.column(v_flex().gap(18).child(emptyState(this, t)).child(buildBottomWithPet(null))
          .when(notes.length > 0, (e) => e.child(v_flex().gap(2).children(notes.map((r) => row(r, c)))))))), t, floats, c);
    }
    // Find's match or Gallery jump highlight: its row, or in a work group, its own step (cards.js, c.findItem).
    const activeMarkId = this.find?.rowId ?? this.jumpHighlightRowId ?? null;
    const mark = activeMarkId?.startsWith("g-") ? null : activeMarkId;
    const recapRowId = recapFooter?.el ? `recap-footer-${recapFooter.layout}` : null;
    if (recapRowId && this._lastRecapEmbedded !== embeddedInFooter) {
      this._lastRecapEmbedded = embeddedInFooter;
      this.timeline.clearOsc(recapRowId);
    } else if (!recapRowId) {
      this._lastRecapEmbedded = false;
    }
    let timelineRows = rows;
    if (recapRowId) {
      const recapEstH = recapFooter.layout === "expanded" ? (embeddedInFooter ? 280 : 220) : 48;
      if (this._timelineRowsCache?.rows === rows && this._timelineRowsCache.rowId === recapRowId && this._timelineRowsCache.estH === recapEstH) {
        timelineRows = this._timelineRowsCache.out;
      } else {
        timelineRows = [...rows, { id: recapRowId, kind: "recap", gap: 14, estH: recapEstH }];
        this._timelineRowsCache = { rows, rowId: recapRowId, estH: recapEstH, out: timelineRows };
      }
    }
    const petSlot = (el) => div().relative().w_full().child(el)
      .child(div().absolute().top(0).left(0).right(0).h(0).child(this.petView));
    const timeline = this.timeline.view(timelineRows, (r) => {
      const el = this.petBoxes.row(this.column(r.id === mark ? findMark(row(r, c), t) : row(r, c)), r.id);
      return r.id === petRow ? petSlot(el) : el;
    }, {
      onNearTop: (opts) => this.wantOlder(opts),
      hasOlder: this.store.hasOlder,
      autoOlder: !this.autoOlderPaused && this.store.items.length < MAX_VIEW_ITEMS,
      thumb: alpha(t.muted, 0.35),
      notifyOnStickyResize: Boolean(isJarvisChat && !working),
    });
    if (this.autoOlderPaused && this.timeline.viewH > 0 && this.timeline.total >= this.timeline.viewH + OVERSCAN) {
      this.autoOlderPaused = false;
    }
    if (petBoxesOn && this.chatPet?.perch?.row) {
      const y = this.timeline.rowY(this.chatPet.perch.row);
      const wait = this.chatPet.trackPerch(y === null ? null : y + this.chatPet.perch.iy, this.timeline.viewH);
      const isHere = this.chatPet.perchRow;
      if (wait !== null || isHere !== petRow) this.lookAtPetAgain(cx, wait ?? 0);
    }
    const bottomWithPet = buildBottomWithPet(timelineRows);
    const recordTimelineBounds = (e, cx) => {
      if (!e?.bounds) return;
      const b = e.bounds;
      const prev = this.timelineBounds;
      const changed = !prev || Math.abs(prev.x - b.x) > 0.5 || Math.abs(prev.y - b.y) > 0.5 || Math.abs(prev.width - b.width) > 0.5 || Math.abs(prev.height - b.height) > 0.5;
      this.timelineBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
      if (changed && this.activeAgentSelection()) cx?.notify?.();
    };
    const activeSel = this.activeAgentSelection();
    const addKey = keyHint("focusComposer");
    const pillW = addKey ? Math.round(148 + addKey.length * 6.5) : 112;
    const pillH = 28;
    const selTop = activeSel ? (activeSel.kind === "code" ? this.codeSelectionTop : this.textSelectionTop) : null;
    const pillPos = activeSel && activeSel.inTimeline
      ? placeSelectionPill({
          position: activeSel.position,
          bounds: this.timelineBounds,
          zoom: appZoom(),
          viewW: this.timeline.viewW || (this.width ? this.width / appZoom() : 0),
          viewH: this.timeline.viewH,
          scrollDelta: selTop != null ? this.timeline.top - selTop : 0,
          pillW,
          pillH,
        })
      : null;
    const selPill = activeSel
      ? h_flex()
          .id("selection-add-chat")
          .h(pillH)
          .px(9)
          .gap(6)
          .items_center()
          .rounded(14)
          .bg(t.popover)
          .border_1()
          .border_color(alpha(t.accent, 0.45))
          .text_size(12)
          .text_color(t.foreground)
          .cursor_pointer()
          .shadow_md()
          .hover((x) => x.bg(t.hover).border_color(alpha(t.accent, 0.7)))
          .tooltip(addKey ? `Add selected text to chat (${addKey})` : "Add selected text to chat")
          .on_mouse_down("left", (_e, cx) => {
            this.pressIn();
            cx.stop_propagation();
            this.addSelectionToChat(cx, activeSel);
          })
          .child(icon("quote", 12).text_color(t.accent))
          .when(Boolean(addKey), (e) => e
            .child(div().px(5).py(1).rounded(5).bg(alpha(t.accent, 0.14)).border_1().border_color(alpha(t.accent, 0.3))
              .text_size(11).font_medium().text_color(t.accent).child(addKey))
            .child(div().text_color(t.muted).child("to add to chat")))
          .when(!addKey, (e) => e.child("Add to chat"))
      : null;
    const dockedPill = selPill && !pillPos ? selPill : null;
    const latestPill = !this.timeline.sticky
      ? h_flex().id("latest").h(26).px(11).gap(6).items_center()
          .rounded(13).bg(t.popover).border_1().border_color(t.input).text_size(12).text_color(t.foreground).cursor_pointer().shadow_md()
          .hover((x) => x.bg(t.hover)).on_click((_e, cx) => this.control("latest", cx))
          .child(icon("arrow-down", 12)).child("Latest")
      : null;
    return this.hud(root
      // Find's bar: a strip above the timeline (never over a message), at the column's right.
      .when(Boolean(this.find), (e) => e.child(div().flex_none().pt(8).pb(4)
        .child(this.column(h_flex().justify_end().child(this.find?.view(t, (a, cx) => this.findAction(a, cx)))))))
      .child(this.petBoxes.frame(div().id("chat-timeline-wrap"), "timeline").relative().flex_1().min_h(0).flex().flex_col()
        .on_mouse_down("left", recordTimelineBounds)
        .on_window_mouse_up("left", recordTimelineBounds)
        .child(timeline)
        // Scrolled up: a band of background at the bottom edge, so ↓ Latest sits on it, never on text.
        // Over glass, only across the column: the sides stay clear.
        .when(!this.timeline.sticky, (e) => e.child(div().absolute().bottom(0).left(0).right(0).flex().justify_center()
          .child(div().h(16).w_full().when(gPlan.active, (b) => b.max_w(COL_MAX)).bg(alpha(t.background, 0.92)))))
        .when(Boolean(selPill && pillPos), (e) => e.child(div().absolute().left(pillPos.left).top(pillPos.top).child(selPill))))
      // ↓ Latest (and any docked selection notification) sits on the timeline's bottom edge, over the gap above the composer, not the text.
      // pt: room between the last output and the composer (feedback row 5)
      .child(div().relative().flex_none().pt(20).pb(6).child(this.column(bottomWithPet))
        .when(Boolean(dockedPill || latestPill), (e) => e.child(div().absolute().top(-14).left(0).right(0).flex().justify_center()
          .child(h_flex().gap(8).items_center().children([dockedPill, latestPill].filter(Boolean)))))), t, floats, c);
  }

  // The terminal view's floating switch, the paste preview modal, and the FPS HUD (debug/fps): on top
  // of the chat, last children of the root.
  hud(el, t, floats = false, c = null) {
    if (floats) el = el.relative().child(div().absolute().top(8).right(14).child(this.viewBar(t)));
    const modal = this.pastePreviewModal(t);
    if (modal) el = el.relative().child(modal);
    const docModal = this.docPreviewModal(t);
    if (docModal) el = el.relative().child(docModal);
    const swModal = this.swarm?.open && this.swarm.modal && this.store.state.swarm
      ? swarmModal(this, this.store.state, t, c ?? this.ctx(t))
      : null;
    if (swModal) el = el.relative().child(swModal);
    const artModal = this.artifacts?.modalOpen
      ? artifactModal(this, this.store.state, t, c ?? this.ctx(t))
      : null;
    if (artModal) el = el.relative().child(artModal);
    return this.debug?.fps ? el.relative().child(fps_monitor()) : el;
  }

  // From render: only notice; tick() fetches.
  wantOlder({ manual = false } = {}) {
    if (manual) this.autoOlderPaused = false;
    if (this.store.hasOlder && !this.loadingOlder && this.store.items.length) this.olderWanted = true;
  }

  fetchOlder(cx) {
    this.olderWanted = false;
    this.loadingOlder = true;
    const before = this.store.items[0]?.id;
    cx.spawn(async (cx) => {
      try {
        const d = await this.req("history", { before, limit: 100 }, cx);
        const older = d?.items ?? [];
        this.timeline.prepended();
        this.store.prepend(older, d?.hasOlder);
        this.syncCode(cx);
        this.scheduleLazyFlush(cx);
      } catch (e) {
        this.flash(`history: ${message(e)}`, cx);
      } finally {
        this.loadingOlder = false;
    this.autoOlderPaused = false;
        this.debug.mark();
        cx.notify();
      }
    });
  }
}

// The open picker in the debug dump: its first 12 rows.
function pickerDump(pk) {
  const items = pk.items();
  const top = items.slice(0, 12);
  return {
    kind: pk.kind, sel: pk.sel, top: pk.top ?? 0, wheeled: pk.wheeled ?? 0, count: items.length, hint: pk.hint,
    items: top.map((x) => x.value), labels: top.map((x) => x.label), metas: top.map((x) => x.meta ?? null),
    scope: pk.scopes?.index ?? null, scopeLabels: pk.scopes?.labels ?? null, loading: pk.loading, stale: pk.stale, progress: pk.progress,
  };
}

// Text as it reads, for finding a copied passage in a message's markdown: no
// emphasis, code, heading, quote or table marks, a link as its words, spaces as one.
/** @param {string} s */
function plainText(s) {
  return s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`~#>|•]/g, " ").replace(/^\s*[-+]\s+/gm, " ")
    .replace(/\s+/g, " ").trim().toLowerCase();
}

// A message on one line, for a picker row.
function oneLine(text) {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  return t.length > 140 ? t.slice(0, 139).trimEnd() + "…" : t;
}

// A message another agent sent (cards.js draws it as a report card): an
// `hc send` report (source external, or queued as a steer first) with its sender.
function isReport(it) {
  if (it.source === "teammate" || unwrapTeammate(it.text).author) return false;
  return Boolean(it.from ?? unwrapHc(it.text).from);
}

// A timeline row rendered as a right-aligned user prompt bubble (excludes `hc send` reports and system cards).
function isUserBubbleRow(r) {
  if (r?.kind !== "item" || r.item?.kind !== "user") return false;
  const it = r.item;
  if (isReport(it)) return false;
  const tm = unwrapTeammate(it.text);
  const teammate = it.source === "teammate" ? (it.from || tm.author) : tm.author;
  if (!teammate && parseSystemEnvelope(it)) return false;
  return true;
}

// An argv with its program replaced (settings `<agent>.tui`), keeping an
// `env K=V…` prefix (Pi's hand-off: `env HERDR_CHAT_HANDOFF=… pi --session <f>`).
function withProgram(argv, prog) {
  let i = 0;
  if (/(^|\/)env$/.test(argv[0] ?? "")) {
    i = 1;
    while (i < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i])) i++;
  }
  return [...argv.slice(0, i), ...prog, ...argv.slice(i + 1)];
}

// Per-key choices that outlive the chat: statuses hidden from the footer,
// widgets left open (localStorage, per mod copy).
function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem("herdr-chat.prefs") ?? "{}");
    const actH = Number(p.activityHeight);
    const galW = Number(p.galleryWidth);
    return {
      hiddenStatuses: Array.isArray(p.hiddenStatuses) ? p.hiddenStatuses : [],
      widgetsOpen: p.widgetsOpen ?? {},
      activityHeight: Number.isFinite(actH) && actH >= ACTIVITY_HEIGHT_MIN ? Math.round(actH) : null,
      galleryWidth: Number.isFinite(galW) && galW >= GALLERY_WIDTH_MIN ? Math.round(galW) : null,
      inlineImages: normalizeInlineImagesMode(p.inlineImages),
    };
  } catch {
    return { hiddenStatuses: [], widgetsOpen: {}, activityHeight: null, galleryWidth: null, inlineImages: DEFAULT_INLINE_IMAGES };
  }
}

function savePrefs(p) {
  try {
    localStorage.setItem("herdr-chat.prefs", JSON.stringify(p));
  } catch {}
}

// Executed `!` command hashes per chat/terminal (localStorage, capped to last 40 chats × 80 hashes;
// stores only FNV-1a hashes and "agent"|"tab", never raw command strings).
const RAN_BANGS_KEY = "herdr-chat.ran-bangs";

function readRanBangs(chatKey) {
  if (!chatKey) return {};
  try {
    const all = JSON.parse(localStorage.getItem(RAN_BANGS_KEY) ?? "{}");
    const rec = all && typeof all === "object" ? all[chatKey] : null;
    return rec && typeof rec.map === "object" && rec.map ? { ...rec.map } : {};
  } catch {
    return {};
  }
}

function writeRanBangs(chatKey, map) {
  if (!chatKey) return;
  try {
    const raw = JSON.parse(localStorage.getItem(RAN_BANGS_KEY) ?? "{}");
    const all = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    const entries = Object.entries(map).slice(-80);
    all[chatKey] = { at: Date.now(), map: Object.fromEntries(entries) };
    const sorted = Object.entries(all).sort((a, b) => (Number(b[1]?.at) || 0) - (Number(a[1]?.at) || 0)).slice(0, 40);
    localStorage.setItem(RAN_BANGS_KEY, JSON.stringify(Object.fromEntries(sorted)));
  } catch {}
}
