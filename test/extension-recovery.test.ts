import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WebSocketServer } from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ExtensionTools } from "../src/extension/tools.js";
import { RelayClient } from "../src/extension/client.js";
import { Audit } from "../src/extension/audit.js";

const discovery = { name: "list_pages", arguments: {} };
const click = { name: "click", arguments: { pageId: 1, uid: "first" } };
const signal = new AbortController().signal;

async function fixture(t: TestContext, results: (string | Error)[]) {
  const directory = await mkdtemp(join(tmpdir(), "recovery-"));
  const resets: number[] = [];
  const calls: string[] = [];
  const clients = new Set<Client>();
  t.mock.method(Client.prototype, "connect", async function (this: Client) {
    clients.add(this);
  });
  t.mock.method(
    Client.prototype,
    "callTool",
    async ({ name }: { name: string }) => {
      calls.push(name);
      const result = results.shift();
      if (result instanceof Error) throw result;
      return {
        isError: !!result,
        content: [{ type: "text", text: result ?? "ok" }],
      };
    },
  );
  const tools = new ExtensionTools(
    "ws://127.0.0.1:1/cdp",
    "test",
    new Audit(directory),
    (error) => assert.fail(error),
    undefined,
    undefined,
    async () => {
      resets.push(clients.size);
      return "token" + resets.length;
    },
  );
  t.after(async () => {
    await tools.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { tools, resets, calls, clients };
}

test("a rejected Puppeteer page is replaced once, and only list_pages is retried", async (t) => {
  const f = await fixture(t, [
    "Network.enable timed out. Increase protocolTimeout",
  ]);
  const result = await f.tools.call("one", discovery, signal);
  assert.equal(result.isError, false);
  assert.deepEqual(f.calls, ["list_pages", "list_pages"]);
  assert.equal(f.clients.size, 2);
  assert.deepEqual(f.resets, [1]);
});

test("repeated discovery errors cannot form a retry loop", async (t) => {
  const f = await fixture(t, ["timed out", new Error("Not connected")]);
  await assert.rejects(
    f.tools.call("one", discovery, signal),
    /Not connected.*list_pages/,
  );
  assert.deepEqual(f.calls, ["list_pages", "list_pages"]);
  assert.equal(f.resets.length, 2);
});

test("a failed action is never replayed, claims expire, and old users must rediscover", async (t) => {
  const f = await fixture(t, ["Target closed"]);
  await assert.rejects(
    f.tools.call("one", click, signal),
    /list_pages.*inspect.*not replayed/,
  );
  await assert.rejects(f.tools.call("one", click, signal), /list_pages/);
  assert.deepEqual(f.calls, ["click"]);
  await f.tools.call("two", discovery, signal);
  await f.tools.call("two", click, signal);
  assert.deepEqual(f.calls, ["click", "list_pages", "click"]);
  assert.deepEqual(f.resets, [1]);
});

test("transport loss is reported and a normal page error does not invalidate unrelated claims", async (t) => {
  const f = await fixture(t, [
    new Error("Session closed"),
    "Element not found",
  ]);
  await assert.rejects(
    f.tools.call("one", click, signal),
    /Session closed.*list_pages/,
  );
  const result = await f.tools.call("one", discovery, signal);
  assert.equal(result.isError, true);
  assert.deepEqual(f.resets, [1]);
  assert.deepEqual(f.calls, ["click", "list_pages"]);
});

test("one relay peer can rediscover after failed setup and disconnection without replaying requests", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "relay-reconnect-"));
  const client = new RelayClient(directory);
  const servers: WebSocketServer[] = [];
  const observed: string[] = [];
  t.after(async () => {
    client.close();
    for (const server of servers) {
      for (const peer of server.clients) peer.terminate();
      await new Promise<void>((done) => server.close(() => done()));
    }
    await rm(directory, { recursive: true, force: true });
  });
  const listen = async (fail: boolean) => {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    servers.push(server);
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    await writeFile(
      join(directory, "relay.json"),
      JSON.stringify({
        pid: process.pid,
        token: "a".repeat(64),
        endpoint: `ws://127.0.0.1:${port}/mcp`,
      }),
      { mode: 0o600 },
    );
    server.on("connection", (peer) =>
      peer.on("message", (data) => {
        const { id, params } = JSON.parse(String(data));
        observed.push(params.name);
        if (fail) peer.terminate();
        else peer.send(JSON.stringify({ id, result: { content: [] } }));
      }),
    );
  };
  await assert.rejects(client.call("tools/list"), /relay unavailable/);
  await listen(true);
  await assert.rejects(client.call("tools/call", click), /disconnected/);
  await listen(false);
  await assert.rejects(client.call("tools/call", click), /list_pages/);
  await client.call("tools/call", discovery);
  assert.deepEqual(observed, ["click", "list_pages"]);
});
