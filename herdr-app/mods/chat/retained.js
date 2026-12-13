// Finished blocks as retained views (codeview.js), and where they are made.
//
// Herdr gives a view made with cx.new to the view whose host call is running, not to the task that asks
// (herdr-shell queue_nested_view_creation takes scope::current_view(); a task's cx.notify() goes to its owner,
// its cx.new does not). A chat's records, history pages and settings reads resume in whichever view's call
// settled their promise, and the picture viewer, the message menu and the terminal bar are views of this mod
// too. A code view made while one of them was running belonged to it and was released when it closed; the chat
// kept it, so every redraw after threw "this Entity has been released and can no longer be mounted" and the
// chat showed only "render failed" until the mod was reloaded.
//
// So a block's view is only asked for here (`set`), and made by `make` in a timer the chat's own render
// starts, whose call is the chat's (main.js makeCodeSoon). Meanwhile the block draws inline, as a streaming
// one does. A view found released when it is mounted or updated is dropped and asked for again; one released
// three times stays inline, so a view that cannot live never makes the chat redraw in a loop.

const RELEASED = /has been released/i;
const DEATHS = 3;

export class RetainedViews {
  /**
   * @param {(props: object, cx: any) => any} create  makes a block's view: cx.new(CodeView, props)
   * @param {(key: string) => void} [dropped]  a block's view went (main.js forgets its selection)
   */
  constructor(create, dropped = () => {}) {
    this.create = create;
    this.dropped = dropped;
    /** @type {Map<string, {entity: any, props: any, block: any}>} key → its view */
    this.views = new Map();
    /** @type {Map<string, {props: any, block: any}>} key → its view to make, in the chat's own call */
    this.wanted = new Map();
    /** @type {Map<string, number>} key → how often its view was found released */
    this.deaths = new Map();
    this.dead = 0; // views found released (the debug dump)
    this.version = 0; // bumps whenever views are added, updated, or released
    this.batchLimit = Infinity;
    /** @type {((key: string) => boolean) | null} */
    this.prioritize = null;
  }

  /** @param {string} key */
  entity(key) {
    return this.views.get(key)?.entity ?? null;
  }

  /** The block a key's view shows, made or asked for. @param {string} key */
  block(key) {
    return this.views.get(key)?.block ?? this.wanted.get(key)?.block ?? null;
  }

  /**
   * A block's props: its view is asked for when it has none, and updated when they changed.
   * @param {string} key @param {any} props @param {any} block @param {(was: any, now: any) => boolean} same
   */
  set(key, props, block, same) {
    const cur = this.views.get(key);
    if (!cur) {
      if ((this.deaths.get(key) ?? 0) < DEATHS) this.wanted.set(key, { props, block });
      return;
    }
    if (same(cur.props, props)) return;
    const prevBlock = cur.block;
    cur.block = block;
    try {
      cur.entity.set_props(props);
    } catch (e) {
      cur.block = prevBlock;
      if (!RELEASED.test(String(/** @type {any} */ (e)?.message ?? e))) throw e;
      this.died(key, { props, block });
      return;
    }
    cur.props = props;
    this.version++;
  }

  /** Keeps the views of `keys` and releases the rest. @param {Set<string>} keys */
  keep(keys) {
    let changed = false;
    for (const [k, v] of this.views) {
      if (keys.has(k)) continue;
      try {
        v.entity.release();
      } catch {} // released already
      this.views.delete(k);
      this.dropped(k);
      changed = true;
    }
    if (changed) this.version++;
    for (const k of this.wanted.keys()) if (!keys.has(k)) this.wanted.delete(k);
    for (const k of this.deaths.keys()) if (!keys.has(k)) this.deaths.delete(k);
  }

  /**
   * A block's view mounted by `mount` (its parent element with the view as a child); null when it has none, or
   * when it was released (then it is asked for again, and the block draws inline).
   * @param {string} key @param {(view: any) => any} mount
   */
  mount(key, mount) {
    const view = this.entity(key);
    if (!view) return null;
    try {
      return mount(view);
    } catch (e) {
      if (!RELEASED.test(String(/** @type {any} */ (e)?.message ?? e))) throw e;
      this.died(key);
      return null;
    }
  }

  /** @param {string} key @param {{props: any, block: any}} [want] its newest props, when they came with the news */
  died(key, want) {
    const cur = this.views.get(key);
    if (this.views.delete(key)) this.version++;
    this.dropped(key);
    this.dead++;
    const n = (this.deaths.get(key) ?? 0) + 1;
    this.deaths.set(key, n);
    const again = want ?? (cur ? { props: cur.props, block: cur.block } : null);
    if (again && n < DEATHS) this.wanted.set(key, again);
    else this.wanted.delete(key);
  }

  /** Makes the views asked for. Only where the running view is the chat: a timer its render started. */
  make(cx) {
    if (!this.wanted.size) return 0;
    const limit = this.batchLimit;
    let keys;
    if (this.wanted.size <= limit) {
      keys = [...this.wanted.keys()];
    } else {
      const prio = [];
      const rest = [];
      const isPrio = typeof this.prioritize === "function" ? this.prioritize : null;
      for (const k of this.wanted.keys()) {
        if (isPrio && isPrio(k)) prio.push(k);
        else rest.push(k);
      }
      // Prefer visible rows first, then newest messages (tail of chat) over older off-screen ones.
      rest.reverse();
      keys = prio.length >= limit ? prio : prio.concat(rest);
    }
    let made = 0;
    for (let i = 0; i < keys.length && made < limit; i++) {
      const k = keys[i];
      const w = this.wanted.get(k);
      this.wanted.delete(k);
      if (!w || this.views.has(k)) continue;
      this.views.set(k, { entity: this.create(w.props, cx), props: w.props, block: w.block });
      made++;
    }
    if (made) this.version++;
    return made;
  }
}
