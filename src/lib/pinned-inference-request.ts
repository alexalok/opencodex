import { clearableDeadline } from "./abort";
import { isIP } from "node:net";
import { providerAllowsPrivateNetwork, resolvePublicAddresses } from "./destination-policy";
import { effectiveProxyFor, processNoProxyExempts, type ProxyCapableRequestInit } from "./proxy-env";
import { getProviderRegistryEntry } from "../providers/registry";
import type { OcxProviderConfig } from "../types";

/** Prepare a direct Bun request with a single DNS decision for admission and connection. */
export async function pinInferenceRequest(
  input: string | URL | Request,
  init: RequestInit,
  providerName: string,
  provider: Pick<OcxProviderConfig, "allowPrivateNetwork">,
  loopbackRewrite = false,
): Promise<{ input: string | Request; init: RequestInit }> {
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
  const peer = result.addresses.find(answer => answer.family === 4) ?? result.addresses[0];
  if (!peer || !isIP(peer.address)) throw new Error("Missing validated inference address");
  if (loopbackRewrite && !(peer.address === "::1" || (isIP(peer.address) === 4 && peer.address.startsWith("127.")))) {
    throw new Error("Local plugin rewrite resolved outside loopback");
  }
  const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
  if (!headers.has("host")) headers.set("host", url.host);
  url.hostname = peer.family === 6 ? "[" + peer.address + "]" : peer.address;
  const transportInit = init as RequestInit & { tls?: Record<string, unknown> };
  const tls = url.protocol === "https:" && !isIP(result.hostname)
    ? { tls: { ...transportInit.tls, serverName: result.hostname } } : {};
  const pinnedInit = { ...init, ...tls, headers, proxy: false as const, redirect: "manual" as const, keepalive: false };
  return {
    input: input instanceof Request ? new Request(url, input) : url.href,
    init: pinnedInit,
  };
}

/** The chosen proxy owns DNS on proxied routes. Direct custom HTTP destinations use the vetted peer. */
export function needsDirectInferencePin(url: URL, init: RequestInit | undefined, name: string): boolean {
  const explicitProxy = (init as ProxyCapableRequestInit | undefined)?.proxy;
  if (typeof explicitProxy === "string") return false;
  if (explicitProxy !== false && effectiveProxyFor(url) && !processNoProxyExempts(url)) return false;
  const canonical = getProviderRegistryEntry(name)?.baseUrl;
  if (canonical && URL.canParse(canonical) && new URL(canonical).origin === url.origin) return false;
  // IP literals have no second DNS decision. The config validator already classifies them.
  return (url.protocol === "http:" || url.protocol === "https:") && !isIP(url.hostname.replace(/^\[|\]$/g, ""));
}
