import { clearableDeadline } from "./abort";
import { isIP } from "node:net";
import { providerAllowsPrivateNetwork, resolvePublicAddresses } from "./destination-policy";
import { effectiveProxyFor, noProxyMatches, normalizeProxyHostname, processNoProxyExempts, socks5ProxyFromEnv, type ProxyCapableRequestInit } from "./proxy-env";
import { getProviderRegistryEntry } from "../providers/registry";
import type { OcxProviderConfig } from "../types";

/** Prepare a direct Bun request with a single DNS decision for admission and connection. */
export async function pinInferenceRequest(
  input: string | URL | Request,
  init: RequestInit,
  providerName: string,
  provider: Pick<OcxProviderConfig, "allowPrivateNetwork">,
  loopbackRewrite = false,
): Promise<{ input: string | Request; init: RequestInit; alternatives: string[]; logicalUrl: string }> {
  const url = new URL(input instanceof Request ? input.url : input);
  const signal = init.signal ?? (input instanceof Request ? input.signal : undefined);
  signal?.throwIfAborted();
  const lookup = clearableDeadline(30_000, signal ?? undefined);
  const interrupted = Promise.withResolvers<never>();
  const onAbort = () => interrupted.reject(lookup.signal.reason);
  lookup.signal.addEventListener("abort", onAbort, { once: true });
  let result: Awaited<ReturnType<typeof resolvePublicAddresses>>;
  try {
    result = await Promise.race([resolvePublicAddresses(url.href, {
      context: "Provider inference destination",
      allowPrivateNetwork: loopbackRewrite || providerAllowsPrivateNetwork(providerName, provider),
    }), interrupted.promise]);
  } finally {
    lookup.signal.removeEventListener("abort", onAbort);
    lookup.clear();
  }
  signal?.throwIfAborted();
  const peers = [...result.addresses].sort((a, b) => a.family - b.family);
  if (!peers.length) throw new Error("Missing validated inference address");
  const destinations = peers.map(peer => {
    if (isIP(peer.address) !== peer.family) throw new Error("Invalid inference address");
    if (loopbackRewrite && !(peer.address === "::1" || (peer.family === 4 && peer.address.startsWith("127.")))) {
      throw new Error("Local plugin rewrite resolved outside loopback");
    }
    const destination = new URL(url);
    destination.hostname = peer.family === 6 ? "[" + peer.address + "]" : peer.address;
    return destination.href;
  });
  const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
  if (!headers.has("host")) headers.set("host", url.host);
  const transportInit = init as RequestInit & { tls?: Record<string, unknown> };
  const tls = url.protocol === "https:" && !isIP(result.hostname)
    ? { tls: { ...transportInit.tls, serverName: result.hostname } } : {};
  const pinnedInit = { ...init, ...tls, headers, proxy: false as const, redirect: "manual" as const, keepalive: false };
  return {
    input: input instanceof Request ? new Request(destinations[0], input) : destinations[0],
    alternatives: destinations.slice(1),
    logicalUrl: url.href,
    init: pinnedInit,
  };
}

/** The chosen proxy owns DNS on proxied routes. Direct custom HTTP destinations use the vetted peer. */
export function needsDirectInferencePin(url: URL, init: RequestInit | undefined, name: string): boolean {
  const explicitProxy = (init as ProxyCapableRequestInit | undefined)?.proxy;
  if (typeof explicitProxy === "string") return false;
  if (explicitProxy !== false) {
    // Match configuredOutboundFetch: inherited SOCKS handles subdomains of localhost.
    if (socks5ProxyFromEnv()) {
      if (normalizeProxyHostname(url.hostname) !== "localhost" && !noProxyMatches(url)) return false;
    } else if (effectiveProxyFor(url) && !processNoProxyExempts(url)) return false;
  }
  const canonical = getProviderRegistryEntry(name)?.baseUrl;
  if (canonical && URL.canParse(canonical) && new URL(canonical).origin === url.origin) return false;
  // IP literals have no second DNS decision. The config validator already classifies them.
  return (url.protocol === "http:" || url.protocol === "https:") && !isIP(url.hostname.replace(/^\[|\]$/g, ""));
}

/** Retry only a failed connection, before any HTTP bytes could reach the peer. */
export async function dispatchPinnedInference(
  pinned: Awaited<ReturnType<typeof pinInferenceRequest>>,
  send: (input: string | Request, init: RequestInit, afterDns: boolean, fallback: boolean) => Promise<Response>,
): Promise<Response> {
  const { input, init, alternatives } = pinned;
  let destination = input;
  for (let index = 0; ; index++) {
    try {
      const response = await send(destination, init, true, index > 0);
      // Region-aware fallback must see the authorized gateway, including any plugin rewrite.
      if (response.url === (destination instanceof Request ? destination.url : destination)) {
        Object.defineProperty(response, "url", { value: pinned.logicalUrl, configurable: true });
      }
      return response;
    } catch (error) {
      const next = alternatives[index];
      const code = (error as { code?: string } | null)?.code;
      if (!next || !code || !["ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH"].includes(code)
        || init.body instanceof ReadableStream || (input instanceof Request && input.body)) throw error;
      init.signal?.throwIfAborted();
      destination = input instanceof Request ? new Request(next, input) : next;
    }
  }
}
