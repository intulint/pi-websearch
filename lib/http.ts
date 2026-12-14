/**
 * Unified HTTP client — GET/POST via undici (respects HTTP_PROXY/HTTPS_PROXY).
 * Handles redirects, gzip/br/deflate decompression, timeouts, abort signals.
 */

import { gunzipSync, brotliDecompressSync, inflateSync } from "node:zlib";
import { fetch as undiciFetch, ProxyAgent, Agent } from "undici";
import type { RequestInit, Response, Dispatcher } from "undici";

// ============================================================================
// Proxy setup — undici reads HTTP_PROXY / HTTPS_PROXY via ProxyAgent
// ============================================================================

let _proxyAgent: Dispatcher | undefined;
let _proxyAgentKey: string | undefined;
let _directAgent: Dispatcher | undefined;

/**
 * Check if a URL should bypass the proxy and connect directly.
 * Respects NO_PROXY env var (comma-separated: hostnames, domain suffixes with
 * leading dot, CIDR subnets). DuckDuckGo always bypasses because it blocks
 * requests from the configured proxy IP (202 Challenge).
 */
function shouldBypassProxy(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }

  // DuckDuckGo always bypasses proxy (blocked by DDG)
  if (host === "duckduckgo.com" || host.endsWith(".duckduckgo.com")) {
    return true;
  }

  // Respect NO_PROXY
  const noProxy = process.env.NO_PROXY;
  if (!noProxy) return false;

  return noProxy.split(",").some((entry) => {
    const pattern = entry.trim();
    if (!pattern) return false;

    // CIDR subnet (e.g. 192.168.1.0/24)
    const cidrMatch = pattern.match(/^([\d.]+)\/(\d+)$/);
    if (cidrMatch) {
      return ipInCidr(host, cidrMatch[1], parseInt(cidrMatch[2], 10));
    }

    // Domain suffix (e.g. .local, .lan)
    if (pattern.startsWith(".")) {
      return host === pattern.slice(1) || host.endsWith(pattern);
    }

    // Exact match (hostname or IP)
    return host === pattern;
  });
}

/** Check if an IP address (v4) is within a CIDR subnet. */
function ipInCidr(ip: string, subnet: string, bits: number): boolean {
  const ipNum = ipv4ToNum(ip);
  const subnetNum = ipv4ToNum(subnet);
  if (ipNum === null || subnetNum === null) return false;
  const mask = ~((1 << (32 - bits)) - 1) >>> 0; // unsigned 32-bit
  return (ipNum & mask) === (subnetNum & mask);
}

function ipv4ToNum(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    const n = parseInt(part, 10);
    if (isNaN(n) || n < 0 || n > 255) return null;
    num = (num << 8) | n;
  }
  return num >>> 0;
}

/**
 * Get the dispatcher for a URL (direct agent for NO_PROXY bypass, else proxy agent).
 */
function getDispatcher(url?: string): Dispatcher | undefined {
  // If URL is specified and should bypass proxy, use direct connection
  if (url && shouldBypassProxy(url)) {
    if (!_directAgent) {
      _directAgent = new Agent({ connectTimeout: 30_000 });
    }
    return _directAgent;
  }

  const proxyUrl =
    process.env.HTTP_PROXY ||
    process.env.HTTPS_PROXY ||
    process.env.ALL_PROXY;

  // Recreate the dispatcher when the proxy configuration changes (or is
  // removed) — a cached agent would otherwise pin the first proxy forever.
  if (_proxyAgentKey !== proxyUrl) {
    _proxyAgent = proxyUrl
      ? new ProxyAgent({
          uri: proxyUrl,
          proxyTunnel: false,
          // Strict TLS by default. Opt out only when explicitly requested
          // (e.g. proxy doing TLS inspection with a self-signed CA):
          //   PI_WEBSearch_INSECURE_TLS=1
          ...(process.env.PI_WEBSearch_INSECURE_TLS === "1"
            ? { requestTls: { rejectUnauthorized: false } }
            : {}),
        })
      : new Agent({ connectTimeout: 30_000 });
    _proxyAgentKey = proxyUrl;
  }

  return _proxyAgent;
}

/**
 * Close cached undici agents (keep-alive sockets) — call on extension shutdown.
 */
export function closeAgents(): void {
  _proxyAgent?.close().catch(() => {});
  _directAgent?.close().catch(() => {});
  _proxyAgent = undefined;
  _directAgent = undefined;
  _proxyAgentKey = undefined;
}

// ============================================================================
// Types
// ============================================================================

export interface RequestOptions {
  timeoutMs?: number;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface FetchResponse {
  status: number;
  headers: Record<string, string | undefined>;
  body: string;
  decompressedBody: string;
}

// ============================================================================
// Constants
// ============================================================================

const MAX_REDIRECTS = 10;
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:162.0) Gecko/20100101 Firefox/162.0";

// ============================================================================
// Internal helpers
// ============================================================================

function decompressBody(body: Uint8Array, contentEncoding?: string): string {
  const text = new TextDecoder().decode(body);
  if (!contentEncoding) return text;
  try {
    switch (contentEncoding) {
      case "gzip":
        return gunzipSync(Buffer.from(body)).toString("utf-8");
      case "br":
        return brotliDecompressSync(Buffer.from(body)).toString("utf-8");
      case "deflate":
        return inflateSync(Buffer.from(body)).toString("utf-8");
      default:
        return text;
    }
  } catch {
    return text;
  }
}

async function executeRequest(
  method: "GET" | "POST",
  url: string,
  options: RequestOptions & { body?: string },
  redirectsLeft = MAX_REDIRECTS,
): Promise<{
  status: number;
  headers: Record<string, string | undefined>;
  rawBody: Uint8Array;
  contentEncoding: string | undefined;
}> {
  if (redirectsLeft <= 0) {
    throw new Error("Too many redirects");
  }

  const allHeaders: Record<string, string> = {
    "User-Agent": DEFAULT_USER_AGENT,
    "Accept": "text/html,application/json,*/*",
    "Accept-Encoding": "gzip, br, deflate",
    ...options.headers,
  };

  let fetchTimeout: AbortSignal | undefined;
  if (options.timeoutMs) {
    fetchTimeout = AbortSignal.timeout(options.timeoutMs);
  }

  // Combine caller abort signal and internal timeout — AbortSignal.any lets
  // both work simultaneously (previously a passed signal disabled the timeout).
  const signals = [options.signal, fetchTimeout].filter(Boolean) as AbortSignal[];
  const combinedSignal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];

  const init: RequestInit = {
    method,
    headers: allHeaders,
    redirect: "manual",
    signal: combinedSignal,
  };

  if (method === "POST" && options.body) {
    init.body = options.body;
  }

  // Direct requests use Node's built-in global fetch (bundled undici 7.x).
  // The standalone undici package (8.x, also bundled inside pi core) has a
  // different HTTP client fingerprint that DuckDuckGo challenges with 202.
  // undici (with ProxyAgent) is used only when a proxy is actually needed.
  const proxyUrlForRequest =
    process.env.HTTP_PROXY || process.env.HTTPS_PROXY || process.env.ALL_PROXY;
  const needsProxy = Boolean(proxyUrlForRequest) && !shouldBypassProxy(url);

  const response = needsProxy
    ? (await undiciFetch(url, {
        ...init,
        dispatcher: getDispatcher(url),
      }) as Response)
    : ((await globalThis.fetch(url, init as unknown as Parameters<typeof globalThis.fetch>[1])) as Response);

  // Handle redirect (3xx with location header)
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location");
    if (!location) {
      throw new Error(`Redirect ${response.status} without location header`);
    }
    // Resolve relative/absolute redirects against the current URL so that
    // relative Location headers (e.g. "/path") work correctly.
    const nextUrl = new URL(location, url).toString();
    const redirectMethod = method === "POST" ? "GET" : method;
    return executeRequest(redirectMethod, nextUrl, options, redirectsLeft - 1);
  }

  const arrayBuffer = await response.arrayBuffer();
  const rawBody = new Uint8Array(arrayBuffer);
  const contentEncoding = response.headers.get("content-encoding") ?? undefined;

  const headers: Record<string, string | undefined> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });

  return { status: response.status, headers, rawBody, contentEncoding };
}

// ============================================================================
// Public API
// ============================================================================

/**
 * GET request with redirect following and automatic decompression. Returns text body.
 */
export async function httpGet(
  url: string,
  options: RequestOptions = {},
): Promise<string> {
  const { status, rawBody, contentEncoding } = await executeRequest("GET", url, options);

  if (status < 200 || status >= 300) {
    const text = decompressBody(rawBody, contentEncoding).slice(0, 500);
    throw new Error(`HTTP ${status}: ${text}`);
  }

  return decompressBody(rawBody, contentEncoding);
}

/**
 * GET request returning full response metadata + decompressed body.
 */
export async function httpGetRaw(
  url: string,
  options: RequestOptions = {},
): Promise<FetchResponse> {
  const { status, headers, rawBody, contentEncoding } = await executeRequest("GET", url, options);

  if (status < 200 || status >= 300) {
    const text = decompressBody(rawBody, contentEncoding).slice(0, 500);
    throw new Error(`HTTP ${status}: ${text}`);
  }

  const decompressed = decompressBody(rawBody, contentEncoding);
  return {
    status,
    headers,
    body: new TextDecoder().decode(rawBody),
    decompressedBody: decompressed,
  };
}

/**
 * POST JSON request. Returns parsed JSON body.
 */
export async function httpPostJson(
  url: string,
  body: unknown,
  options: RequestOptions = {},
): Promise<unknown> {
  const payload = JSON.stringify(body);

  // NOTE: do NOT set Content-Length manually — undici computes it from the
  // body itself. A manual Content-Length combined with a string body breaks
  // when two undici copies mix inside the pi extension runtime (fetch from
  // the extension's undici, core request validation from pi's undici):
  // "invalid content-length header" (UND_ERR_INVALID_ARG).
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...options.headers,
  };

  const { status, rawBody } = await executeRequest("POST", url, {
    headers,
    body: payload,
    timeoutMs: options.timeoutMs ?? 60000,
    signal: options.signal,
  });

  if (status < 200 || status >= 300) {
    const text = new TextDecoder().decode(rawBody).slice(0, 500);
    throw new Error(`HTTP ${status}: ${text}`);
  }

  try {
    return JSON.parse(new TextDecoder().decode(rawBody));
  } catch (e) {
    throw new Error(`Invalid JSON response: ${(e as Error).message}`);
  }
}
