import { afterEach, beforeEach, spyOn } from "bun:test";
import * as policy from "../../src/lib/destination-policy";

/** Resolve synthetic hostnames used with a captured fetch; real destinations retain normal admission. */
export function useFixtureInferenceDns(capturedHosts: readonly string[] = []): void {
  const resolve = policy.resolvePublicAddresses;
  let restore: () => void;
  beforeEach(() => {
    const spy = spyOn(policy, "resolvePublicAddresses").mockImplementation((input, options) => {
      const hostname = new URL(input).hostname;
      if (!hostname.endsWith(".example") && !capturedHosts.includes(hostname)) return resolve(input, options);
      return Promise.resolve({ hostname, addresses: [{ address: "203.0.113.8", family: 4 }], privateNetwork: false });
    });
    restore = () => spy.mockRestore();
  });
  afterEach(() => restore());
}

/** Read the logical HTTP URL when a captured test send dials the fixture IP. */
export function capturedInferenceUrl(input: RequestInfo | URL, init?: RequestInit): URL {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "203.0.113.8") {
    const host = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get("host");
    if (!host) throw new Error("Missing Host on pinned fixture request");
    url.host = host;
  }
  return url;
}
