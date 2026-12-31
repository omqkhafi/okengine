/**
 * CIMD (draft-ietf-oauth-client-id-metadata-document) client resolution —
 * fetch the metadata document AT the `client_id` URL, validate it, and cache.
 *
 * This is a cache, not a DCR registry (locked decision 1): clients register
 * nowhere; the document at their own HTTPS origin is the registration. The
 * `client_id` host must differ from the AS issuer host so a client cannot
 * self-host its metadata on the authorization server.
 *
 * The URL comes from a browser, so the fetch goes to public addresses only.
 */

import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

import { OAuthError } from "./errors.ts";
import type { ClientCacheRow, CimdClientMetadata } from "./tables.ts";

/** Cache lifetime for fetched CIMD documents. */
export const CIMD_CACHE_TTL_MS = 5 * 60_000;
/** Documents kept in memory. */
const CIMD_CACHE_MAX = 200;
const CIMD_TIMEOUT_MS = 5_000;
const CIMD_MAX_BYTES = 64 * 1024;

/** Loopback, private, link-local and other addresses that are not the internet. */
const NOT_PUBLIC = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  NOT_PUBLIC.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 127],
  ["64:ff9b::", 96],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) {
  NOT_PUBLIC.addSubnet(network, prefix, "ipv6");
}

const REQUIRED_REDIRECT_SCHEMES = new Set(["https", "http"]);

/**
 * Validate a raw CIMD document against the URL it was fetched from.
 *
 * @param url - The `client_id` URL the document was served from
 * @param raw - Parsed JSON body
 */
export function parseCimdMetadata(url: string, raw: unknown): CimdClientMetadata {
  if (typeof raw !== "object" || raw === null) {
    throw new OAuthError("invalid_request", "client metadata document is not an object");
  }
  const doc = raw as Record<string, unknown>;
  const clientId = doc.client_id;
  if (typeof clientId !== "string" || clientId !== url) {
    throw new OAuthError("invalid_request", "metadata client_id must equal the document URL");
  }
  const redirectUris = doc.redirect_uris;
  if (
    !Array.isArray(redirectUris) ||
    redirectUris.length === 0 ||
    !redirectUris.every((u) => typeof u === "string" && isAcceptableRedirect(u))
  ) {
    throw new OAuthError(
      "invalid_request",
      "metadata redirect_uris must be absolute https/http URIs",
    );
  }
  return {
    client_id: clientId,
    ...(typeof doc.client_name === "string" ? { client_name: doc.client_name } : {}),
    redirect_uris: redirectUris as readonly string[],
    ...(Array.isArray(doc.grant_types)
      ? {
          grant_types: (doc.grant_types as unknown[]).filter(
            (g): g is string => typeof g === "string",
          ),
        }
      : {}),
    ...(Array.isArray(doc.response_types)
      ? {
          response_types: (doc.response_types as unknown[]).filter(
            (r): r is string => typeof r === "string",
          ),
        }
      : {}),
    ...(typeof doc.token_endpoint_auth_method === "string"
      ? { token_endpoint_auth_method: doc.token_endpoint_auth_method }
      : {}),
    ...(typeof doc.scope === "string" ? { scope: doc.scope } : {}),
    ...(typeof doc.jwks_uri === "string" ? { jwks_uri: doc.jwks_uri } : {}),
    ...(doc.jwks !== undefined ? { jwks: doc.jwks } : {}),
  };
}

/**
 * Check a `client_id` before anything is fetched: an https URL, not on the
 * authorization server's own host.
 *
 * @param clientId - As the browser sent it
 * @param issuer - Issuer origin
 */
export function assertClientId(clientId: string, issuer: string): void {
  let parsed: URL;
  try {
    parsed = new URL(clientId);
  } catch {
    throw new OAuthError("invalid_request", "client_id must be an https URL");
  }
  if (parsed.protocol !== "https:") {
    throw new OAuthError("invalid_request", "client_id must be an https URL");
  }
  if (bareHost(parsed.hostname) === bareHost(new URL(issuer).hostname)) {
    throw new OAuthError("invalid_request", "client_id must not be on the issuer's host");
  }
}

/**
 * Resolve a `client_id` through the CIMD cache, refreshing when stale.
 *
 * @param cache - Cache map keyed by client id, bounded here
 * @param clientId - Checked by {@link assertClientId}
 * @param now - Epoch-ms
 * @param fetchDoc - Document loader; the default fetches public addresses only
 */
export async function resolveCimdClient(
  cache: Map<string, ClientCacheRow>,
  clientId: string,
  now: number,
  fetchDoc: (url: string) => Promise<unknown> = fetchClientDocument,
): Promise<ClientCacheRow> {
  const cached = cache.get(clientId);
  if (cached && cached.fetchedAt + CIMD_CACHE_TTL_MS > now) return cached;
  let raw: unknown;
  try {
    raw = await fetchDoc(clientId);
  } catch {
    throw new OAuthError("invalid_request", "failed to fetch client metadata document");
  }
  const metadata = parseCimdMetadata(clientId, raw);
  const row: ClientCacheRow = { clientId, metadata, fetchedAt: now };
  cache.delete(clientId);
  cache.set(clientId, row);
  if (cache.size > CIMD_CACHE_MAX) cache.delete(cache.keys().next().value!);
  return row;
}

/** What {@link fetchClientDocument} reaches the network through. */
export interface ClientDocumentNet {
  readonly lookup?: (host: string) => Promise<ReadonlyArray<{ address: string; family: number }>>;
  readonly fetch?: (url: string, init: BunFetchRequestInit) => Promise<Response>;
}

/**
 * Fetch a client metadata document from a public address: no redirects, 5 s,
 * 64 KB. The connection goes to the address that was checked, so a name cannot
 * answer differently the second time. Behind a forward proxy, pass `fetchDoc`.
 *
 * @param url - `client_id` URL
 * @param net - Test seam
 */
export async function fetchClientDocument(
  url: string,
  net: ClientDocumentNet = {},
): Promise<unknown> {
  const target = new URL(url);
  const host = bareHost(target.hostname);
  const signal = AbortSignal.timeout(CIMD_TIMEOUT_MS);
  const literal = isIP(host);
  const addresses =
    literal !== 0
      ? [{ address: host, family: literal }]
      : await Promise.race([
          (net.lookup ?? ((name) => dnsLookup(name, { all: true })))(host),
          new Promise<never>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
        ]);
  const first = addresses[0];
  if (
    first === undefined ||
    addresses.some((a) => NOT_PUBLIC.check(a.address, a.family === 6 ? "ipv6" : "ipv4"))
  ) {
    throw new Error(`cimd fetch refused: ${host} is not a public address`);
  }
  const pinned = new URL(target);
  pinned.hostname = first.family === 6 ? `[${first.address}]` : first.address;
  const response = await (net.fetch ?? fetch)(pinned.href, {
    headers: { accept: "application/json", host: target.host },
    ...(literal === 0 ? { tls: { serverName: host } } : {}),
    redirect: "manual",
    signal,
  });
  if (!response.ok) throw new Error(`cimd fetch failed: ${response.status}`);
  return JSON.parse(await readCapped(response)) as unknown;
}

async function readCapped(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const decoder = new TextDecoder();
  let size = 0;
  let body = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return body + decoder.decode();
    size += value.byteLength;
    if (size > CIMD_MAX_BYTES) {
      await reader.cancel();
      throw new Error("cimd fetch failed: the document is too large");
    }
    body += decoder.decode(value, { stream: true });
  }
}

/** A hostname without IPv6 brackets or a trailing dot. */
function bareHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

function isAcceptableRedirect(uri: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (!REQUIRED_REDIRECT_SCHEMES.has(parsed.protocol.replace(":", ""))) return false;
  // http is only acceptable on loopback (native/dev clients).
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) return false;
  return true;
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}
