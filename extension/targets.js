import { detachDebugger } from "./debugger.js";
import { accessPolicy, permitted } from "./access.js";

// Chrome enumerates tabs that its debugger may still refuse to attach to.
// Per-target restrictions must not block otherwise accessible tabs.
const restrictedTargets = new Set([
  "Cannot attach to this target.",
  "Cannot access a chrome:// URL",
  "Cannot access a chrome-extension:// URL of different extension",
  "The extensions gallery cannot be scripted.",
  "The New Tab Page cannot be scripted.",
]);

/** Chrome debugger targets projected as CDP tab/page targets for Puppeteer. */
export class Targets {
  constructor(api, emit, headers) {
    this.api = api;
    this.headers = headers;
    this.emit = emit;
  }
  async state() {
    const { bridge = { targets: {}, discover: false, autoAttach: false } } =
      await this.api.storage.session.get("bridge");
    return bridge;
  }
  async save(state) {
    await this.api.storage.session.set({ bridge: state });
  }
  info(target, type = "page") {
    return {
      targetId: type === "tab" ? `tab:${target.id}` : target.id,
      type,
      title: target.title,
      url: target.url,
      attached: Boolean(target.pageSession),
      canAccessOpener: false,
    };
  }
  async onUpdated() {
    const state = await this.state();
    if (state.discover || state.autoAttach) await this.refresh();
  }
  async refresh() {
    const state = await this.state();
    const policy = await accessPolicy(this.api);
    const tabs = await this.api.tabs.query({});
    const debugTargets = await this.api.debugger.getTargets();
    const pages = new Map(
      debugTargets.filter((d) => d.type === "page").map((d) => [d.tabId, d]),
    );
    const visible = new Set();
    for (const tab of tabs) {
      if (tab.discarded || tab.incognito || !permitted(tab.url, policy))
        continue;
      const debug = pages.get(tab.id);
      if (!debug) continue; // A tab can be between documents, without a page target.
      const key = String(tab.id);
      visible.add(key);
      let existing = state.targets[key];
      if (existing && existing.id !== debug.id) {
        await this.remove(state, key, true);
        existing = undefined;
      }
      const target = state.targets[key] ?? {
        tabId: tab.id,
        id: debug.id,
      };
      const changed = target.url !== tab.url || target.title !== tab.title;
      target.url = tab.url;
      target.title = debug.title;
      state.targets[key] = target;
      if (state.discover && (!existing || changed)) {
        const method = existing
          ? "Target.targetInfoChanged"
          : "Target.targetCreated";
        for (const type of ["tab", "page"])
          this.emit({
            method,
            params: { targetInfo: this.info(target, type) },
          });
      }
    }
    for (const key of Object.keys(state.targets))
      if (!visible.has(key)) {
        const target = state.targets[key];
        const attached = debugTargets.some(
          (debug) => debug.tabId === target.tabId && debug.attached,
        );
        await this.remove(state, key, attached);
      }
    await this.save(state);
    if (state.autoAttach) await this.attachAll(state);
    return state;
  }
  async attachAll(state) {
    const failures = [];
    for (const target of Object.values(state.targets)) {
      const failure = await this.attach(target, state);
      if (failure && !restrictedTargets.has(failure.message)) {
        console.warn(
          "CDP Browser MCP: skipping unavailable tab",
          target.tabId,
          failure.message,
        );
        failures.push(failure);
      }
    }
    if (failures.length && !Object.keys(state.targets).length)
      throw new AggregateError(
        failures,
        "Chrome could not attach to any approved tab. Check debugger access and managed extension policies. Cause: " +
          failures[0].message,
      );
  }
  async attach(target, state) {
    if (target.pageSession) return;
    try {
      await this.api.debugger.attach({ tabId: target.tabId }, "1.3");
    } catch (error) {
      // This debugger attach concerns just this tab. Remove its discovery
      // record (including the emitted target) and continue with healthy tabs.
      await this.remove(state, String(target.tabId), false);
      await this.save(state);
      return error;
    }
    const epoch = crypto.randomUUID();
    target.tabSession = `tab:${epoch}`;
    target.pageSession = `page:${epoch}`;
    await this.save(state);
    this.emit({
      method: "Target.attachedToTarget",
      params: {
        sessionId: target.tabSession,
        targetInfo: this.info(target, "tab"),
        waitingForDebugger: false,
      },
    });
  }
  async detach(target, physical = true) {
    this.headers?.detached(target.tabId);
    if (physical && target.pageSession)
      await detachDebugger(this.api, target.tabId);
    if (target.pageSession)
      this.emit({
        method: "Target.detachedFromTarget",
        sessionId: target.tabSession,
        params: { sessionId: target.pageSession, targetId: target.id },
      });
    if (target.tabSession)
      this.emit({
        method: "Target.detachedFromTarget",
        params: { sessionId: target.tabSession, targetId: `tab:${target.id}` },
      });
    delete target.pageSession;
    delete target.tabSession;
  }
  async remove(state, key, detach) {
    const target = state.targets[key];
    await this.detach(target, detach);
    for (const type of ["page", "tab"])
      this.emit({
        method: "Target.targetDestroyed",
        params: { targetId: this.info(target, type).targetId },
      });
    delete state.targets[key];
  }
  async reset() {
    const state = await this.state();
    state.discover = false;
    state.autoAttach = false;
    const failures = [];
    for (const [key, target] of Object.entries(state.targets)) {
      try {
        await this.remove(state, key, true);
      } catch (error) {
        // Chrome may close a tab between reading our session map and detaching.
        try {
          const active = await this.api.debugger.getTargets();
          if (
            active.some((item) => item.tabId === target.tabId && item.attached)
          )
            throw error;
          await this.remove(state, key, false);
        } catch (cleanupError) {
          failures.push(cleanupError);
        }
      }
    }
    await this.save(state);
    if (failures.length)
      throw new AggregateError(
        failures,
        "Could not detach every Chrome debugger session",
        { cause: failures[0] },
      );
  }
}
