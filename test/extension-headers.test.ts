import { test } from "node:test";
import assert from "node:assert/strict";
import { headerOptions } from "../src/extension/control.js";
import { TabHeaders, routeHeaders, headerLabel } from "../extension/headers.js";

const request = {
  pageId: 1,
  domains: ["DEV.example", "*.test.example"],
  headers: { "X-Preview": "blue" },
};
const rule = {
  ...headerOptions.parse(request),
  label: "Codex",
  policy: {
    allSites: true,
    paused: false,
    blocked: ["https://private.test.example"],
  },
};

test("custom page headers require explicit domain rules and reject sensitive, malformed and ambiguous fields", () => {
  for (const domains of [
    [],
    ["*"],
    ["*.example.*"],
    ["https://example.org"],
    ["example.org:80"],
    ["invalid..org"],
  ]) {
    assert.throws(() => headerOptions.parse({ ...request, domains }));
  }
  for (const name of [
    "cookie",
    "aUThorization",
    "Proxy-Authorization",
    "HOST",
    "Connection",
    "Content-Length",
    "Transfer-Encoding",
    "Upgrade",
    "SEC-ch-ua",
    "ProXy-test",
    "Invalid Key",
    "TE",
    "Trailer",
  ]) {
    assert.throws(
      () => headerOptions.parse({ ...request, headers: { [name]: "danger" } }),
      name,
    );
  }
  for (const headers of [
    {},
    { "x-test": "hi\r\nx-bad: 1" },
    { "X-test": "1", "x-Test": "2" },
  ])
    assert.throws(() => headerOptions.parse({ ...request, headers }));
});

test("redirects strip injected or spoofed lane keys before matching the new destination", () => {
  for (const [host, enabled] of [
    ["dev.example", true],
    ["other.dev.example", false],
    ["nested.one.test.example", true],
    ["test.example", false],
    ["nottest.example", false],
    ["private.test.example", false],
    ["test.example.attacker.test", false],
  ] as const) {
    const result = routeHeaders(
      {
        url: "https://" + host + "/path",
        headers: { "X-PREVIEW": "previous", Accept: "text/plain" },
      },
      rule,
    );
    assert.deepEqual(
      result,
      [
        { name: "Accept", value: "text/plain" },
        ...(enabled ? [{ name: "x-preview", value: "blue" }] : []),
      ],
      host,
    );
  }
  assert.equal(
    headerLabel({
      ...rule,
      headers: { "api-key": "secret", "x-a": "1", "x-b": "2", "x-c": "3" },
    }),
    "Codex | x-a:1 x-b:2 +1",
  );
});

function fixture() {
  const calls: any[] = [];
  const activity: any[] = [];
  const api = {
    tabs: { get: async () => ({ url: "https://dev.example" }) },
    storage: { local: { get: async () => ({ access: rule.policy }) } },
    debugger: {
      sendCommand: async (source: any, method: string, params: any) => {
        calls.push({ source, method, params });
      },
      detach: async (source: any) => {
        calls.push({ source, method: "detach" });
      },
    },
  };
  const headers = new TabHeaders(api, {
    headers: (tabId: number, label?: string) => activity.push([tabId, label]),
  });
  return { headers, api, calls, activity };
}

test("revocation disables all active subscriptions, and a late pause is continued without overrides", async () => {
  const { headers, calls, activity } = fixture();
  for (const id of [1, 2, 3]) await headers.set(id, rule, () => true);
  await headers.changed(1, { url: "https://private.test.example" });
  await headers.clear(2);
  await headers.reset();
  assert.deepEqual(
    calls
      .filter((c) => c.method === "Fetch.disable")
      .map((c) => c.source.tabId),
    [1, 2, 3],
  );
  assert.deepEqual(activity.slice(-3), [
    [1, undefined],
    [2, undefined],
    [3, undefined],
  ]);
  await headers.paused({ tabId: 2 }, { requestId: "late" });
  assert.deepEqual(calls.at(-1), {
    source: { tabId: 2 },
    method: "Fetch.continueRequest",
    params: { requestId: "late" },
  });
});

test("continue failures disable interception, and a failed disable detaches just that tab", async () => {
  const { headers, api, calls } = fixture();
  await headers.set(1, rule, () => true);
  const send = api.debugger.sendCommand;
  api.debugger.sendCommand = async (...args: Parameters<typeof send>) => {
    await send(...args);
    throw Error(args[1] + " failed");
  };
  await assert.rejects(
    headers.paused(
      { tabId: 1 },
      {
        requestId: "req",
        request: { url: "https://dev.example/", headers: {} },
      },
    ),
    /Fetch.disable failed/,
  );
  assert.deepEqual(
    calls.map((c) => c.method),
    ["Fetch.enable", "Fetch.continueRequest", "Fetch.disable", "detach"],
  );
  assert.equal(headers.rules.size, 0);
});

test("a renderer that never answers continue cannot leave Fetch enabled", async () => {
  const { headers, api, calls } = fixture();
  const send = api.debugger.sendCommand;
  api.debugger.sendCommand = async (...args: Parameters<typeof send>) => {
    await send(...args);
    if (args[1] === "Fetch.continueRequest") await new Promise(() => {});
  };
  await headers.set(1, rule, () => true);
  await assert.rejects(
    headers.paused(
      { tabId: 1 },
      {
        requestId: "hung",
        request: { url: "https://dev.example/", headers: {} },
      },
    ),
    /Fetch.continueRequest timed out/,
  );
  assert.equal(calls.at(-1).method, "Fetch.disable");
  assert.equal(headers.rules.size, 0);
});

test("Fetch cleanup succeeds if Chrome already detached that exact debugger", async () => {
  const { headers, api, calls } = fixture();
  await headers.set(1, rule, () => true);
  api.debugger.sendCommand = async () => {
    throw Error("Debugger is not attached to the tab with id: 1.");
  };
  await headers.reset();
  assert.equal(headers.rules.size, 0);
  assert.ok(!calls.some((c) => c.method === "detach"));
});
