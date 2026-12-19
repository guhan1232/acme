const PROVIDERS = Object.freeze({
  le: "https://acme-v02.api.letsencrypt.org/directory",
  "le-staging": "https://acme-staging-v02.api.letsencrypt.org/directory",
  zerossl: "https://acme.zerossl.com/v2/DV90",
  google: "https://dv.acme-v02.api.pki.goog/directory",
  litessl: "https://acme.litessl.com/acme/v2/directory",
  actalis: "https://acme-api.actalis.com/acme/directory",
});

const RESERVED_PATHS = new Set(["", "healthz", "providers", "directory", "relay"]);

const DEFAULT_CA = "le-staging";
const MAX_DIRECTORY_BYTES = 1024 * 1024;
const DIRECTORY_FRESH_MS = 5 * 60 * 1000;
const DIRECTORY_STALE_MS = 60 * 60 * 1000;

// In-isolate cache so directory requests do not block on slow CA upstreams.
export const directoryCache = new Map();
const directoryRefreshes = new Map();
const RELAY_TOKEN_HEADER = "x-acme-relay-token";
const TARGET_HEADER = "x-acme-target";
const METHOD_HEADER = "x-acme-original-method";

const RESPONSE_HEADERS = [
  "cache-control",
  "content-disposition",
  "content-language",
  "content-type",
  "date",
  "expires",
  "last-modified",
  "link",
  "location",
  "replay-nonce",
  "retry-after",
];

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  RELAY_TOKEN_HEADER,
  TARGET_HEADER,
  METHOD_HEADER,
]);

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function validHTTPSURL(value) {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      url.hostname !== "" &&
      url.username === "" &&
      url.password === "" &&
      url.hash === "";
  } catch {
    return false;
  }
}

function allowedOrigins(env) {
  const origins = new Set(
    Object.values(PROVIDERS).map((directory) => new URL(directory).origin),
  );

  for (const value of (env.EXTRA_CA_ORIGINS || "").split(",")) {
    const candidate = value.trim();
    if (!candidate) continue;
    try {
      const url = new URL(candidate);
      if (url.protocol === "https:" &&
          url.username === "" &&
          url.password === "" &&
          (url.pathname === "" || url.pathname === "/") &&
          url.search === "" &&
          url.hash === "") {
        origins.add(url.origin);
      }
    } catch {
      // Ignore malformed optional origins.
    }
  }
  return origins;
}

export function isAllowedOrigin(origin, env) {
  return allowedOrigins(env).has(origin);
}

async function fetchUpstreamDirectory(name) {
  const directoryURL = PROVIDERS[name];
  if (!directoryURL) return new Response("Not Found", { status: 404 });

  let upstream;
  try {
    upstream = await fetch(directoryURL, {
      headers: { Accept: "application/json" },
      redirect: "manual",
    });
  } catch {
    return jsonResponse({ error: "CA directory unavailable" }, 502);
  }

  if (upstream.status === 429 || upstream.status === 503) {
    const headers = new Headers({ "Cache-Control": "no-store" });
    const retryAfter = upstream.headers.get("Retry-After");
    if (retryAfter) headers.set("Retry-After", retryAfter);
    return new Response("CA directory temporarily unavailable", {
      status: upstream.status,
      headers,
    });
  }
  if (upstream.status !== 200) {
    return jsonResponse({ error: "unexpected CA directory response" }, 502);
  }

  let body;
  try {
    const text = await upstream.text();
    if (new TextEncoder().encode(text).byteLength > MAX_DIRECTORY_BYTES) {
      return jsonResponse({ error: "CA directory response is too large" }, 502);
    }
    body = JSON.parse(text);
  } catch {
    return jsonResponse({ error: "invalid CA directory response" }, 502);
  }

  for (const field of ["newNonce", "newAccount", "newOrder"]) {
    if (!validHTTPSURL(body[field])) {
      return jsonResponse({ error: "invalid ACME endpoint in directory" }, 502);
    }
  }

  directoryCache.set(name, { body, fetchedAt: Date.now() });
  return jsonResponse(body);
}

function directoryResponse(name, ctx) {
  if (!PROVIDERS[name]) return new Response("Not Found", { status: 404 });

  const cached = directoryCache.get(name);
  if (cached) {
    const age = Date.now() - cached.fetchedAt;
    if (age < DIRECTORY_STALE_MS) {
      if (age >= DIRECTORY_FRESH_MS && !directoryRefreshes.has(name)) {
        const refresh = fetchUpstreamDirectory(name).finally(() => {
          directoryRefreshes.delete(name);
        });
        directoryRefreshes.set(name, refresh);
        if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(refresh);
      }
      return jsonResponse(cached.body);
    }
  }
  return fetchUpstreamDirectory(name);
}

export function tokenMatches(provided, expected) {
  if (!provided || !expected || provided.length !== expected.length) return false;
  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) {
    difference |= provided.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return difference === 0;
}

function relayTarget(request, env) {
  const rawTarget = request.headers.get(TARGET_HEADER);
  if (!validHTTPSURL(rawTarget)) return null;

  const target = new URL(rawTarget);
  if (!allowedOrigins(env).has(target.origin)) return null;
  return target;
}

async function relayResponse(request, env) {
  if (!env.RELAY_TOKEN) {
    return jsonResponse({ error: "relay is not configured" }, 503);
  }
  if (!tokenMatches(request.headers.get(RELAY_TOKEN_HEADER), env.RELAY_TOKEN)) {
    return jsonResponse({ error: "relay authentication required" }, 401);
  }

  const target = relayTarget(request, env);
  if (!target) return jsonResponse({ error: "relay target is not allowed" }, 403);

  const method = request.headers.get(METHOD_HEADER);
  if (!new Set(["GET", "HEAD", "POST"]).has(method)) {
    return jsonResponse({ error: "relay method is not allowed" }, 400);
  }

  const headers = new Headers(request.headers);
  for (const name of HOP_BY_HOP_HEADERS) headers.delete(name);

  let upstream;
  try {
    upstream = await fetch(target, {
      method,
      headers,
      body: method === "GET" || method === "HEAD" ? undefined : request.body,
      redirect: "manual",
    });
  } catch {
    return jsonResponse({ error: "CA request failed" }, 502);
  }

  const responseHeaders = new Headers({ "Cache-Control": "no-store" });
  for (const name of RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) responseHeaders.set(name, value);
  }
  return new Response(method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
}

export async function handleRequest(request, env, fallback, ctx) {
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/") {
    return new Response(
      `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>ACME 聚合网关</title>
  </head>
  <body>
    <main>
      <h1>ACME 聚合网关</h1>
      <p>服务正常。查看 <a href="/providers">/providers</a> 获取 CA 独立目录地址。</p>
    </main>
  </body>
</html>`,
      {
        headers: {
          "Cache-Control": "no-store",
          "Content-Type": "text/html; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
        },
      },
    );
  }

  if (request.method === "GET" && url.pathname === "/healthz") {
    return new Response(null, { status: 204 });
  }
  if (request.method === "GET" && url.pathname === "/providers") {
    const paths = Object.fromEntries(
      Object.keys(PROVIDERS).map((name) => [name, `/${name}`]),
    );
    return jsonResponse({ default_ca: DEFAULT_CA, providers: paths });
  }
  if (request.method === "GET" && url.pathname === "/directory") {
    return directoryResponse(DEFAULT_CA, ctx);
  }

  const providerMatch = url.pathname.match(/^\/acme\/([a-z0-9][a-z0-9-]{0,62})\/directory$/);
  if (request.method === "GET" && providerMatch) {
    return directoryResponse(providerMatch[1], ctx);
  }
  if (request.method === "GET" && !url.pathname.endsWith("/") &&
      url.pathname.split("/").length === 2) {
    const name = url.pathname.slice(1);
    if (!RESERVED_PATHS.has(name) && PROVIDERS[name]) {
      return directoryResponse(name, ctx);
    }
  }
  if (url.pathname === "/relay" && request.method === "POST") {
    return relayResponse(request, env);
  }

  if (fallback) return fallback();
  return jsonResponse({ error: "not found" }, 404);
}
