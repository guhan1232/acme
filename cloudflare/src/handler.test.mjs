import assert from "node:assert/strict";
import test from "node:test";

import { handleRequest } from "./handler.js";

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
