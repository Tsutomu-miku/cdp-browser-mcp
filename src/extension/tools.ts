import type { CallToolRequest } from "@modelcontextprotocol/sdk/types.js";
import type { Audit } from "./audit.js";
import type { ExtensionActivity } from "./activity.js";
import { Backend, runOfficial, invalidated } from "./backend.js";
import { ExtensionControl, headerOptions } from "./control.js";
import { catalog, core } from "./catalog.js";

const interactive = new Set([
  "click",
  "drag",
  "fill",
  "fill_form",
  "type_text",
  "hover",
  "press_key",
  "evaluate_script",
  "navigate_page",
]);

const success = (text: string) => ({
  content: [{ type: "text" as const, text }],
  isError: false,
});

/** Claims, resolved page sessions and header ownership belong to one backend generation. */
export class ExtensionTools {
  private owners = new Map<number, string>();
  private configured = new Map<number, string>();
  private busy = new Set<number>();
  private listed = new Set<string>();
  private recovered = false;
  private readonly backend: Backend;
  constructor(
    endpoint: string,
    token: string,
    readonly audit: Audit,
    failed: (error: Error) => void,
    readonly activity?: ExtensionActivity,
    private readonly control?: ExtensionControl,
    reset?: () => Promise<string>,
  ) {
    this.backend = new Backend(
      endpoint,
      token,
      async () => {
        this.owners.clear();
        this.busy = new Set();
        this.configured.clear();
        this.listed.clear();
        this.recovered = true;
        this.activity?.reset();
        if (!reset) throw Error("Extension reset transport unavailable");
        const fresh = await reset();
        await this.audit.write("backend.reset");
        return fresh;
      },
      failed,
    );
  }

  disconnected() {
    this.backend.disconnected();
  }
  list() {
    return this.backend.execute("tools/list", async (client) =>
      catalog(await client.listTools()),
    );
  }

  private async clear(pageId: number) {
    const sessionId = this.configured.get(pageId);
    if (!sessionId) return;
    try {
      await this.control!.send({ kind: "headers", sessionId });
    } catch (error) {
      if (this.configured.get(pageId) === sessionId)
        this.backend.disconnected();
      throw Error(`Could not confirm header cleanup. ${invalidated}`, {
        cause: error,
      });
    }
    if (this.configured.get(pageId) === sessionId)
      this.configured.delete(pageId);
  }

  private async releasePage(owner: string, pageId: number) {
    const lifetime = this.backend.signal;
    await this.clear(pageId);
    if (lifetime.aborted) return;
    this.owners.delete(pageId);
    this.activity?.forget(pageId);
    await this.audit.write("page.released", { client: owner, pageId });
  }

  private async perform(
    owner: string,
    request: CallToolRequest["params"],
    signal: AbortSignal,
    label: string,
  ) {
    const { name, arguments: args = {} } = request;
    if (name === "list_pages") {
      return this.backend.execute(
        name,
        async (client, lifetime) => {
          const result = await runOfficial(client, request, signal);
          lifetime.throwIfAborted();
          if (!result.isError) {
            if (this.recovered && !this.listed.has(owner))
              result.content.push({
                type: "text",
                text: "Backend reconnected. Previous page IDs, claims and header rules expired. Verify the selected page and reapply any required headers.",
              });
            this.listed.add(owner);
          }
          return result;
        },
        signal,
      );
    }
    const set = name === "extension_set_headers";
    const clear = name === "extension_clear_headers";
    const release = name === "extension_release_page";
    if (!core.has(name) && !set && !clear && !release)
      throw Error(`Tool is not available in extension mode: ${name}`);
    if (this.recovered && !this.listed.has(owner)) throw Error(invalidated);
    const pageId = args.pageId;
    if (
      typeof pageId !== "number" ||
      !Number.isSafeInteger(pageId) ||
      pageId < 1
    )
      throw Error("Use list_pages, then pass an explicit pageId");
    const current = this.owners.get(pageId);
    if (current && current !== owner)
      throw Error(
        "Page is claimed by another MCP client; release it or end that client's session",
      );
    if ((clear || release) && !current)
      throw Error("Page is not claimed by this MCP client");
    const options = set ? headerOptions.parse(args) : undefined;
    const busy = this.busy;
    if (busy.has(pageId))
      throw Error("Wait for pending operations on this page");
    busy.add(pageId);
    this.owners.set(pageId, owner);
    try {
      if (release) {
        await this.releasePage(owner, pageId);
        return success("Page released; daily tab remains open.");
      }
      if (clear) {
        await this.clear(pageId);
        return success("Page headers cleared.");
      }
      return await this.backend.execute(
        name,
        async (client, lifetime) => {
          if (busy !== this.busy) throw Error(invalidated);
          if (options) {
            if (!this.activity || !this.control)
              throw Error(
                "Update and reload the Chrome extension to use page headers",
              );
            const sessionId = await this.activity.session(
              client,
              pageId,
              lifetime,
            );
            signal.throwIfAborted();
            if (!sessionId)
              throw Error(
                "Could not resolve approved page session. Call list_pages again",
              );
            const { headers, domains } = options;
            this.configured.set(pageId, sessionId);
            await this.control.send({
              kind: "headers",
              sessionId,
              rule: { label, domains, headers },
            });
            return success(
              "Page headers enabled for future matching requests.",
            );
          }
          const stop = interactive.has(name)
            ? await this.activity?.start(
                client,
                pageId,
                label,
                signal,
                lifetime,
              )
            : undefined;
          try {
            lifetime.throwIfAborted();
            return await runOfficial(client, request, signal);
          } finally {
            stop?.();
          }
        },
        signal,
      );
    } finally {
      busy.delete(pageId);
    }
  }
  async call(
    owner: string,
    request: CallToolRequest["params"],
    signal: AbortSignal,
    label = "MCP",
  ) {
    const { name: tool, arguments: args = {} } = request;
    const { pageId } = args;
    const generation = this.backend.signal;
    await this.audit.write("tool.started", {
      client: owner,
      tool,
      pageId: typeof pageId === "number" ? pageId : undefined,
    });
    let outcome = "failed; do not replay mutations";
    try {
      signal.throwIfAborted();
      if (tool !== "list_pages") generation.throwIfAborted();
      const result = await this.perform(owner, request, signal, label);
      outcome = result.isError ? "error" : "ok";
      return result;
    } finally {
      await this.audit.write("tool.finished", { client: owner, tool, outcome });
    }
  }

  async release(owner: string) {
    this.listed.delete(owner);
    await Promise.all(
      [...this.owners]
        .filter(([, current]) => current === owner)
        .map(([pageId]) => this.releasePage(owner, pageId)),
    );
    await this.audit.write("client.disconnected", { client: owner });
  }
  close() {
    return this.backend.close();
  }
}
