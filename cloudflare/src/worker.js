import { connect } from "cloudflare:sockets";
import { handleRequest, isAllowedOrigin, tokenMatches } from "./handler.js";

const encoder = new TextEncoder();
const MAX_CONNECT_HEADER_BYTES = 16 * 1024;

function findHeaderEnd(bytes) {
  for (let index = 0; index <= bytes.length - 4; index += 1) {
    if (bytes[index] === 13 && bytes[index + 1] === 10 &&
        bytes[index + 2] === 13 && bytes[index + 3] === 10) {
      return index;
    }
  }
  return -1;
}

async function readConnectHeader(reader) {
  let buffer = new Uint8Array(0);
  while (buffer.length <= MAX_CONNECT_HEADER_BYTES) {
    const { done, value } = await reader.read();
    if (done) return null;

    const combined = new Uint8Array(buffer.length + value.length);
    combined.set(buffer);
    combined.set(value, buffer.length);
    buffer = combined;

    const end = findHeaderEnd(buffer);
    if (end >= 0 && end + 4 <= MAX_CONNECT_HEADER_BYTES) {
      return {
        text: new TextDecoder().decode(buffer.subarray(0, end)),
        remaining: buffer.subarray(end + 4),
      };
    }
  }
  return null;
}

function parseConnectRequest(header) {
  const lines = header.split("\r\n");
  const requestLine = lines.shift();
  const match = requestLine?.match(/^CONNECT\s+(\S+)\s+HTTP\/1\.[01]$/i);
  if (!match) return null;

  const authority = match[1];
  const authorityMatch = authority.match(/^\[([^\]]+)\]:(\d{1,5})$/) ??
    authority.match(/^([^:[\]\s]+):(\d{1,5})$/);
  if (!authorityMatch || authorityMatch[2] !== "443") return null;

  let target;
  try {
    target = new URL(`https://${authority}`);
  } catch {
    return null;
  }
  if (target.pathname !== "/" || target.username || target.password || target.search || target.hash) {
    return null;
  }

  let proxyAuthorization = "";
  for (const line of lines) {
    const separator = line.indexOf(":");
    if (separator < 1) return null;
    if (line.slice(0, separator).trim().toLowerCase() === "proxy-authorization") {
      if (proxyAuthorization) return null;
      proxyAuthorization = line.slice(separator + 1).trim();
    }
  }
  return { target, proxyAuthorization };
}

function authorizedProxyHeader(value, token) {
  const separator = value.indexOf(" ");
  if (separator < 1 || value.slice(0, separator).toLowerCase() !== "basic") return false;
  let decoded;
  try {
    decoded = atob(value.slice(separator + 1));
  } catch {
    return false;
  }
  const colon = decoded.indexOf(":");
  return colon > 0 && decoded.slice(0, colon) === "acme" &&
    tokenMatches(decoded.slice(colon + 1), token);
}

async function rejectConnect(socket, reader, status, phrase, authenticate = false) {
  const challenge = authenticate ? "Proxy-Authenticate: Basic realm=\"acme-relay\"\r\n" : "";
  const response = encoder.encode(
    `HTTP/1.1 ${status} ${phrase}\r\n${challenge}Content-Length: 0\r\nConnection: close\r\n\r\n`,
  );
  try {
    const writer = socket.writable.getWriter();
    await writer.write(response);
    await writer.close();
  } catch {
    await socket.close().catch(() => {});
  }
  await reader.cancel().catch(() => {});
  reader.releaseLock();
}

async function pump(source, destination, firstChunk) {
  try {
    if (firstChunk?.length) await destination.write(firstChunk);
    while (true) {
      const { done, value } = await source.read();
      if (done) break;
      await destination.write(value);
    }
    await destination.close();
  } catch {
    await destination.abort().catch(() => {});
  } finally {
    source.releaseLock();
    destination.releaseLock();
  }
}

async function connectProxy(socket, env) {
  const clientReader = socket.readable.getReader();
  let header;
  try {
    header = await readConnectHeader(clientReader);
  } catch {
    await socket.close().catch(() => {});
    clientReader.releaseLock();
    return;
  }
  if (!header) {
    await rejectConnect(socket, clientReader, 400, "Bad Request");
    return;
  }

  const request = parseConnectRequest(header.text);
  if (!request) {
    await rejectConnect(socket, clientReader, 400, "Bad Request");
    return;
  }
  if (!env.RELAY_TOKEN) {
    await rejectConnect(socket, clientReader, 503, "Service Unavailable");
    return;
  }
  if (!authorizedProxyHeader(request.proxyAuthorization, env.RELAY_TOKEN)) {
    await rejectConnect(socket, clientReader, 407, "Proxy Authentication Required", true);
    return;
  }
  if (!isAllowedOrigin(request.target.origin, env)) {
    await rejectConnect(socket, clientReader, 403, "Forbidden");
    return;
  }

  let upstream;
  try {
    upstream = connect(
      { hostname: request.target.hostname, port: 443 },
      { secureTransport: "off", allowHalfOpen: true },
    );
    await upstream.opened;
  } catch {
    if (upstream) await upstream.close().catch(() => {});
    await rejectConnect(socket, clientReader, 502, "Bad Gateway");
    return;
  }

  const clientWriter = socket.writable.getWriter();
  try {
    await clientWriter.write(encoder.encode("HTTP/1.1 200 Connection Established\r\n\r\n"));
  } catch {
    await clientWriter.abort().catch(() => {});
    await clientWriter.releaseLock();
    await clientReader.cancel().catch(() => {});
    clientReader.releaseLock();
    await upstream.close().catch(() => {});
    await socket.close().catch(() => {});
    return;
  }

  const upstreamReader = upstream.readable.getReader();
  const upstreamWriter = upstream.writable.getWriter();
  await Promise.allSettled([
    pump(clientReader, upstreamWriter, header.remaining),
    pump(upstreamReader, clientWriter),
  ]);

  await upstream.close().catch(() => {});
  await socket.close().catch(() => {});
}

export default {
  fetch(request, env, ctx) {
    return handleRequest(request, env, undefined, ctx);
  },
  connect(socket, env) {
    return connectProxy(socket, env);
  },
};
