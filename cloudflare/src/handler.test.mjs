import assert from "node:assert/strict";
import test from "node:test";

import { directoryCache, handleRequest } from "./handler.js";

const directory = {
  newNonce: "https://ca.example/nonce",
  newAccount: "https://ca.example/account",
  newOrder: "https://ca.example/order",
};
const env = { EXTRA_CA_ORIGINS: "" };

test("root CA paths and providers list use the short address", async (t) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify(directory), {
      headers: { "Content-Type": "application/json" },
    });
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const providers = await handleRequest(
    new Request("https://acme.example/providers"),
    env,
  );
  assert.equal(providers.status, 200);
  assert.deepEqual((await providers.json()).providers, {
    le: "/le",
    "le-staging": "/le-staging",
    zerossl: "/zerossl",
    google: "/google",
    litessl: "/litessl",
    actalis: "/actalis",
  });

  const response = await handleRequest(
    new Request("https://acme.example/litessl"),
    env,
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), directory);
});

test("unknown root paths do not become CA directories", async () => {
  const response = await handleRequest(
    new Request("https://acme.example/not-a-ca"),
    env,
  );
  assert.equal(response.status, 404);
});

test("directory requests within the cache window do not reach the CA", async (t) => {
  const originalFetch = globalThis.fetch;
  let upstreamCalls = 0;
  t.after(() => {
    globalThis.fetch = originalFetch;
    directoryCache.delete("google");
  });
  globalThis.fetch = async () => {
    upstreamCalls += 1;
    return new Response(JSON.stringify(directory), {
      headers: { "Content-Type": "application/json" },
    });
  };

  const first = await handleRequest(
    new Request("https://acme.example/google"),
    env,
  );
  assert.equal(first.status, 200);
  const second = await handleRequest(
    new Request("https://acme.example/google"),
    env,
  );
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), directory);
  assert.equal(upstreamCalls, 1);
});

test("stale directories are served while a background refresh runs", async (t) => {
  const originalFetch = globalThis.fetch;
  let upstreamCalls = 0;
  const waitUntilTasks = [];
  const ctx = { waitUntil: (task) => waitUntilTasks.push(task) };
  t.after(() => {
    globalThis.fetch = originalFetch;
    directoryCache.delete("google");
  });
  globalThis.fetch = async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    upstreamCalls += 1;
    return new Response(
      JSON.stringify({ ...directory, newNonce: `https://ca.example/nonce-${upstreamCalls}` }),
      { headers: { "Content-Type": "application/json" } },
    );
  };

  await handleRequest(new Request("https://acme.example/google"), env, undefined, ctx);
  assert.equal(upstreamCalls, 1);
  directoryCache.get("google").fetchedAt = Date.now() - 10 * 60 * 1000;

  const stale = await handleRequest(
    new Request("https://acme.example/google"),
    env,
    undefined,
    ctx,
  );
  assert.equal(stale.status, 200);
  assert.deepEqual(await stale.json(), {
    ...directory,
    newNonce: "https://ca.example/nonce-1",
  });
  assert.equal(upstreamCalls, 1);

  assert.equal(waitUntilTasks.length, 1);
  await waitUntilTasks[0];
  assert.equal(upstreamCalls, 2);

  const refreshed = await handleRequest(
    new Request("https://acme.example/google"),
    env,
    undefined,
    ctx,
  );
  assert.deepEqual(await refreshed.json(), {
    ...directory,
    newNonce: "https://ca.example/nonce-2",
  });
});
