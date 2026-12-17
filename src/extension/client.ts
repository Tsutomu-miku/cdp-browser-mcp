import { WebSocket } from "ws";
import { readRelay } from "./state.js";

/** One authenticated relay peer; connection loss releases its page claims. No replay. */
export class RelayClient {
  private peer?: WebSocket;
  private starting?: Promise<WebSocket>;
  private nextId = 0;
  private stopped = false;
  private rediscover = false;
  private pending = new Map<
    number,
    {
      resolve: (result: any) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  constructor(readonly directory: string) {}
  private connect() {
    if (this.starting) return this.starting;
    const opening = (async () => {
      if (this.stopped) throw Error("Extension MCP session ended");
      const { endpoint, token } = await readRelay(this.directory);
      // EOF can arrive while discovery is awaiting filesystem I/O.
      if (this.stopped) throw Error("Extension MCP session ended");
      const peer = new WebSocket(endpoint, {
        headers: { Authorization: `Bearer ${token}` },
        handshakeTimeout: 5000,
        maxPayload: 32 * 1024 * 1024,
      });
      this.peer = peer;
      const disconnected = (error: Error) => {
        if (this.peer !== peer) return;
        this.peer = undefined;
        this.starting = undefined;
        this.rediscover = true;
        this.reject(error);
      };
      peer.on("message", (bytes) => {
        if (this.peer !== peer) return;
        try {
          const message = JSON.parse(String(bytes));
          const pending = this.pending.get(message.id);
          if (!pending) return; // Late responses never cause a request replay.
          clearTimeout(pending.timer);
          this.pending.delete(message.id);
          if (message.error) pending.reject(Error(message.error.message));
          else pending.resolve(message.result);
        } catch (error) {
          peer.close(1002, "Invalid relay response");
          disconnected(error as Error);
        }
      });
      peer.on("error", disconnected);
      peer.once("close", () =>
        disconnected(
          Error(
            "Extension relay disconnected; action outcome may be unknown. Call list_pages again and inspect state before continuing; do not replay mutations blindly.",
          ),
        ),
      );
      await new Promise<void>((resolve, reject) => {
        peer.once("open", resolve);
        peer.once("error", reject);
      });
      return peer;
    })();
    this.starting = opening;
    void opening.catch(() => {
      if (this.starting === opening) this.starting = undefined;
    });
    return opening;
  }
  private reject(error: Error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
  async call(
    method: "tools/list" | "tools/call",
    params?: unknown,
    signal?: AbortSignal,
    label?: string,
  ) {
    const peer = await this.connect();
    signal?.throwIfAborted();
    if (this.stopped || peer.readyState !== WebSocket.OPEN)
      throw Error(
        "Extension relay is not connected; call list_pages after the extension reconnects",
      );
    const listing =
      method === "tools/call" &&
      (params as { name: string }).name === "list_pages";
    if (this.rediscover && method === "tools/call" && !listing)
      throw Error("Relay changed. Call list_pages before using page IDs.");
    const id = ++this.nextId;
    return await new Promise<any>((resolve, reject) => {
      const cleanup = () => {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      };
      const fail = (error: Error) => {
        cleanup();
        reject(error);
      };
      const cancel = () => {
        if (peer.readyState === WebSocket.OPEN)
          peer.send(JSON.stringify({ cancel: id }));
        fail(
          Error(
            "Extension request cancelled; operation outcome may be unknown",
          ),
        );
      };
      const timer = setTimeout(() => {
        if (peer.readyState === WebSocket.OPEN)
          peer.send(JSON.stringify({ cancel: id }));
        fail(
          Error("Extension request timed out; do not replay mutations blindly"),
        );
      }, 95000);
      this.pending.set(id, {
        resolve: (value) => {
          cleanup();
          if (listing && !value.isError) this.rediscover = false;
          resolve(value);
        },
        reject: fail,
        timer,
      });
      signal?.addEventListener("abort", cancel, { once: true });
      peer.send(JSON.stringify({ id, method, params, label }));
    });
  }
  close() {
    this.stopped = true;
    this.reject(Error("Extension MCP session ended"));
    this.peer?.terminate();
  }
}
