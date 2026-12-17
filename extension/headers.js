import { detachDebugger, sessionGone } from "./debugger.js";
import { accessPolicy, permitted } from "./access.js";

// All rules arrive from the validating native host. Interception is limited to
// this debugger target and currently approved destinations, including redirects.
export function routeHeaders(request, rule) {
  const custom = new Map(
    Object.entries(rule.headers).map(([name, value]) => [
      name.toLowerCase(),
      value,
    ]),
  );
  const pairs = Object.entries(request.headers).filter(
    ([key]) => !custom.has(key.toLowerCase()),
  );
  if (permitted(request.url, rule.policy)) {
    const { hostname } = new URL(request.url);
    if (
      rule.domains.some((domain) =>
        domain.startsWith("*.")
          ? hostname.endsWith(domain.slice(1))
          : hostname === domain,
      )
    )
      pairs.push(...custom);
  }
  return pairs.map(([name, value]) => ({ name, value }));
}

export function headerLabel({ label, headers }) {
  const fields = Object.entries(headers).filter(
    ([key]) =>
      !/auth|cookie|token|secret|pass|credential|key|session|signature|bearer|jwt/i.test(
        key,
      ),
  );
  const visible = fields.slice(0, 2).map(([key, value]) => `${key}:${value}`);
  if (fields.length > 2) visible.push(`+${fields.length - 2}`);
  return `${label} | ${visible.join(" ") || "headers active"}`;
}

/** Only live debugger subscriptions. Never persist header values across sessions. */
export class TabHeaders {
  constructor(api, activity) {
    this.api = api;
    this.activity = activity;
    this.rules = new Map();
  }

  // A renderer may stop answering. Bound each interception command independently
  // so we can disable Fetch or release the debugger before the host ACK budget.
  async command(source, method, params) {
    let timer;
    try {
      return await Promise.race([
        this.api.debugger.sendCommand(source, method, params),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error(method + " timed out")), 1500);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async set(tabId, rule, current) {
    const [tab, policy] = await Promise.all([
      this.api.tabs.get(tabId),
      accessPolicy(this.api),
    ]);
    if (
      !current() ||
      tab.incognito ||
      tab.discarded ||
      !permitted(tab.url, policy)
    )
      throw Error("Tab is no longer approved");
    const previous = this.rules.get(tabId);
    const pending = { ...rule, policy };
    this.rules.set(tabId, pending);
    try {
      if (!previous)
        await this.command({ tabId }, "Fetch.enable", {
          patterns: [
            { urlPattern: "http://*", requestStage: "Request" },
            { urlPattern: "https://*", requestStage: "Request" },
          ],
        });
      if (this.rules.get(tabId) !== pending || !current())
        throw Error("Header setup revoked");
      this.activity.headers(tabId, headerLabel(rule));
    } catch (error) {
      if (this.rules.get(tabId) === pending) await this.clear(tabId);
      throw error;
    }
  }

  async changed(tabId, change) {
    const rule = this.rules.get(tabId);
    if (
      rule &&
      (change.discarded ||
        (change.url !== undefined && !permitted(change.url, rule.policy)))
    )
      await this.clear(tabId);
  }

  detached(tabId) {
    if (this.rules.delete(tabId)) this.activity.headers(tabId, undefined);
  }

  async clear(tabId) {
    if (!this.rules.has(tabId)) return;
    this.detached(tabId);
    try {
      await this.command({ tabId }, "Fetch.disable");
    } catch (error) {
      // If interception cannot be stopped, drop this debugger, never the tab.
      if (!sessionGone(error, tabId)) {
        await detachDebugger(this.api, tabId);
        throw error;
      }
    }
  }

  async reset() {
    const results = await Promise.allSettled(
      [...this.rules.keys()].map((id) => this.clear(id)),
    );
    const failed = results.filter((r) => r.status === "rejected");
    if (failed.length)
      throw new AggregateError(
        failed.map((r) => r.reason),
        "Failed to disable tab headers",
      );
  }

  // Called directly by onEvent, including during reset. A paused request may
  // itself be blocking a queued navigation, so never wait for the routing queue.
  async paused(source, { requestId, request }) {
    const rule = this.rules.get(source.tabId);
    const params = { requestId };
    try {
      if (rule && !source.sessionId)
        params.headers = routeHeaders(request, rule);
      await this.command(source, "Fetch.continueRequest", params);
    } catch (error) {
      if (rule && this.rules.get(source.tabId) === rule)
        await this.clear(source.tabId);
      throw error;
    }
  }
}
