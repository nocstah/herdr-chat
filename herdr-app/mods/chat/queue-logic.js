// Pure helpers for queued-message keyboard actions in the composer (Arrow Up to edit, Enter to send immediately).
// Kept free of gpui-kit / herdr imports so Node unit tests exercise it directly.

/**
 * Lists every queued item that can be taken back into the composer for editing,
 * in visual top-to-bottom order (steer oldest→newest, then follow-up oldest→newest).
 * Skips non-removable rows and queued new-tab runs (`kind === "tab"`).
 *
 * @param {any} queue
 * @returns {{ id: string, lane: "steer" | "followUp", text: string, kind: string }[]}
 */
export function editableQueuedItems(queue) {
  if (!queue || typeof queue !== "object") return [];
  const out = [];
  const steering = Array.isArray(queue.steering) ? queue.steering : [];
  for (let i = 0; i < steering.length; i++) {
    const id = queue.steeringIds?.[i] ?? null;
    if (!id || !queue.steeringRemovable?.[i]) continue;
    out.push({ id: String(id), lane: "steer", text: String(steering[i] ?? ""), kind: "message" });
  }
  const followUp = Array.isArray(queue.followUp) ? queue.followUp : [];
  for (let i = 0; i < followUp.length; i++) {
    const id = queue.followUpIds?.[i] ?? null;
    const kind = queue.followUpKinds?.[i] ?? "message";
    if (!id || !queue.followUpRemovable?.[i] || kind === "tab") continue;
    out.push({ id: String(id), lane: "followUp", text: String(followUp[i] ?? ""), kind });
  }
  return out;
}

/**
 * Maintains the order in which editable queued items appeared so Arrow Up edits
 * the most recently queued editable item across both lanes (falling back to visual
 * bottom-most order when multiple items arrive together in a snapshot).
 *
 * @param {string[]} prevOrder
 * @param {any} queue
 * @param {{ reset?: boolean }} [opts]
 * @returns {string[]}
 */
export function trackQueueOrder(prevOrder, queue, { reset = false } = {}) {
  const items = editableQueuedItems(queue);
  if (reset || !Array.isArray(prevOrder) || !prevOrder.length) return items.map((x) => x.id);
  const live = new Set(items.map((x) => x.id));
  const next = [];
  const seen = new Set();
  for (const id of prevOrder) {
    if (live.has(id) && !seen.has(id)) {
      next.push(id);
      seen.add(id);
    }
  }
  for (const item of items) {
    if (!seen.has(item.id)) {
      next.push(item.id);
      seen.add(item.id);
    }
  }
  return next;
}

/**
 * Picks the queued message Arrow Up should pull back into the composer for editing:
 * the most recently queued editable item (else the visual bottom-most editable item),
 * or null when no queued item is editable.
 *
 * @param {any} queue
 * @param {string[]} [order]
 * @returns {{ id: string, lane: "steer" | "followUp", text: string, kind: string } | null}
 */
export function pickEditableQueuedForUp(queue, order = []) {
  const items = editableQueuedItems(queue);
  if (!items.length) return null;
  if (Array.isArray(order) && order.length) {
    const byId = new Map(items.map((x) => [x.id, x]));
    for (let i = order.length - 1; i >= 0; i--) {
      const hit = byId.get(order[i]);
      if (hit) return hit;
    }
  }
  return items[items.length - 1];
}

/**
 * Decides what Arrow Up in the composer does when no picker, dialog card, or menu is open:
 * - `{ kind: "noop" }`: a queue_edit request is already in flight.
 * - `{ kind: "edit_queued", item }`: composer is genuinely empty and not walking sent history,
 *   and an editable queued message is waiting.
 * - `{ kind: "recall" }`: walk sent prompt history as before.
 *
 * @param {{ value?: string, chips?: unknown[], history?: unknown, queueEditing?: boolean, queue?: any, order?: string[] }} state
 * @returns {{ kind: "noop" } | { kind: "recall" } | { kind: "edit_queued", item: { id: string, lane: "steer" | "followUp", text: string, kind: string } }}
 */
export function resolveComposerUp({ value = "", chips = [], history = null, queueEditing = false, queue = null, order = [] } = {}) {
  if (queueEditing) return { kind: "noop" };
  const empty = !String(value ?? "").trim() && (!Array.isArray(chips) || chips.length === 0);
  if (empty && !history) {
    const item = pickEditableQueuedForUp(queue, order);
    if (item) return { kind: "edit_queued", item };
  }
  return { kind: "recall" };
}

/**
 * Decides what pressing Enter (`mode === "auto"`) on an empty composer does:
 * - `{ kind: "send_now" }`: composer is empty (no text or attachments), no dialog/picker/menu is open,
 *   not walking sent history or discarding a queued edit, no send-now is already in flight, and at least
 *   one queued steering message supports immediate delivery (`queue.steeringSendNow`).
 * - `{ kind: "noop" }`: otherwise do nothing.
 *
 * @param {{
 *   mode?: string,
 *   value?: string,
 *   chips?: unknown[],
 *   dialog?: unknown,
 *   picker?: unknown,
 *   menu?: unknown,
 *   history?: unknown,
 *   editingQueued?: boolean,
 *   sendingNow?: boolean,
 *   queue?: any,
 * }} state
 * @returns {{ kind: "send_now" } | { kind: "noop" }}
 */
export function resolveEmptyComposerEnter({
  mode = "auto",
  value = "",
  chips = [],
  dialog = null,
  picker = null,
  menu = null,
  history = null,
  editingQueued = false,
  sendingNow = false,
  queue = null,
} = {}) {
  if (mode !== "auto") return { kind: "noop" };
  if (dialog || picker || menu || history || editingQueued || sendingNow) return { kind: "noop" };
  const empty = !String(value ?? "").trim() && (!Array.isArray(chips) || chips.length === 0);
  if (!empty) return { kind: "noop" };
  const steering = Array.isArray(queue?.steering) ? queue.steering : [];
  if (steering.length > 0 && Boolean(queue?.steeringSendNow)) return { kind: "send_now" };
  return { kind: "noop" };
}
