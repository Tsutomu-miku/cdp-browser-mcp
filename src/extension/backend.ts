import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  ErrorCode,
  McpError,
  type CallToolRequest,
  CallToolResultSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { upstreamTransport } from "../upstream.js";

type Request = CallToolRequest["params"];
export const invalidated =
  "Extension backend reset. Call list_pages again and inspect page state before continuing. Actions were not replayed.";

export function unhealthy(name: string, message: string) {
  return (
    /Network\.enable timed out|Extension control acknowledgement timed out|Target closed|Session closed|Not connected|Connection closed|transport (?:closed|disconnected)|ECONNRESET|EPIPE/i.test(
      message,
    ) ||
    (name === "list_pages" && /timed out|timeout/i.test(message))
  );
}

/** The official subprocess owns Puppeteer targets, including rejected page promises. */
export class Backend {
  private generation?: Client;
  private starting?: Promise<void>;
  private resetting?: Promise<void>;
  private stopped = false;
  private resetRequired = false;
  private lifetime = new AbortController();
  constructor(
    readonly endpoint: string,
    private token: string,
    private readonly reset: () => Promise<string>,
    private readonly failed: (error: Error) => void,
  ) {}

  get signal() {
    return this.lifetime.signal;
  }

  private async connect(client: Client, signal: AbortSignal) {
    const transport = await upstreamTransport(
      [
        "--wsEndpoint",
        this.endpoint,
        "--wsHeaders",
        JSON.stringify({ Authorization: `Bearer ${this.token}` }),
        "--pageIdRouting",
        "--no-usage-statistics",
        "--no-performance-crux",
      ],
      "inherit",
    );
    signal.throwIfAborted();
    await client.connect(transport, { signal });
  }

  disconnected(client = this.generation) {
    if (!client || this.generation !== client || this.stopped) return;
    void this.retire(client).catch((error) => {
      if (!this.stopped) this.failed(error);
    });
  }

  private async retire(client: Client) {
    if (client !== this.generation) return this.resetting;
    this.generation = undefined;
    this.starting = undefined;
    this.lifetime.abort(Error(invalidated));
    this.lifetime = new AbortController();
    // Invalidate claims and fence the old socket synchronously, before any new call.
    this.resetRequired = true;
    return this.resetConnection(client.close());
  }

  private resetConnection(closing?: Promise<void>) {
    this.resetting = Promise.all([this.reset(), closing])
      .then(([token]) => {
        this.token = token;
        this.resetRequired = false;
      })
      .finally(() => {
        this.resetting = undefined;
      });
    return this.resetting;
  }

  async execute<T>(
    name: string,
    operation: (client: Client, lifetime: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      if (this.resetRequired && !this.stopped)
        await (this.resetting ?? this.resetConnection());
      if (this.stopped) throw Error("Extension backend is stopping");
      signal?.throwIfAborted();
      if (!this.generation) {
        const client = new Client({
          name: "cdp-browser-mcp-extension",
          version: "0.5.1",
        });
        this.generation = client;
        client.onclose = () => this.disconnected(client);
        client.onerror = () => this.disconnected(client);
        this.starting = this.connect(client, this.signal);
      }
      const client = this.generation;
      const lifetime = this.signal;
      let connected = false;
      try {
        await this.starting;
        lifetime.throwIfAborted();
        signal?.throwIfAborted();
        connected = true;
        const result = await operation(client, lifetime);
        lifetime.throwIfAborted();
        return result;
      } catch (error) {
        if (this.stopped || signal?.aborted) throw error;
        const message = (error as Error).message;
        if (
          connected &&
          !lifetime.aborted &&
          !unhealthy(name, message) &&
          !(
            error instanceof McpError &&
            [ErrorCode.ConnectionClosed, ErrorCode.RequestTimeout].includes(
              error.code,
            )
          )
        )
          throw error;
        try {
          await this.retire(client);
        } catch (resetError) {
          throw Error(
            `${message} Cleanup failed: ${(resetError as Error).message}. ${invalidated}`,
            { cause: resetError },
          );
        }
        if (name !== "list_pages" || attempt !== 0)
          throw Error(`${message} ${invalidated}`, { cause: error });
      }
    }
  }

  async close() {
    this.stopped = true;
    this.lifetime.abort(Error("Extension backend is stopping"));
    await this.generation?.close();
    await this.resetting;
  }
}

export async function runOfficial(
  client: Client,
  request: Request,
  signal: AbortSignal,
) {
  const call = async (params: Request) => {
    const result = CallToolResultSchema.parse(
      await client.callTool(params, undefined, {
        timeout: params.name === "list_pages" ? 30000 : 90000,
        signal,
      }),
    );
    if (result.isError) {
      const message = result.content
        .filter((item) => item.type === "text")
        .map((item) => item.text)
        .join("\n");
      if (unhealthy(params.name, message)) throw Error(message);
    }
    return result;
  };
  if (request.name !== "type_text") return call(request);
  const { includeSnapshot, ...args } = request.arguments ?? {};
  const typed = await call({ ...request, arguments: args });
  if (includeSnapshot !== true || typed.isError) return typed;
  const snapshot = await call({
    name: "take_snapshot",
    arguments: { pageId: args.pageId },
  });
  return {
    ...typed,
    content: [
      ...typed.content,
      ...(snapshot.isError
        ? [
            {
              type: "text" as const,
              text: "Typing completed before the snapshot failed. Inspect the page before retrying.",
            },
          ]
        : []),
      ...snapshot.content,
    ],
    structuredContent: {
      ...typed.structuredContent,
      ...snapshot.structuredContent,
    },
    isError: snapshot.isError,
  };
}
