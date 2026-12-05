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
