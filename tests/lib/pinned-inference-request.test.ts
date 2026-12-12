import { expect, test } from "bun:test";
import { dispatchPinnedInference, pinInferenceRequest } from "../../src/lib/pinned-inference-request";
import { useFixtureInferenceDns } from "../helpers/fixture-inference-dns";

useFixtureInferenceDns();

test("pinned gateway preserves the configured HTTP virtual host", async () => {
  const request = await pinInferenceRequest("https://gateway.example/v1", {
    headers: { Host: "tenant.example" },
  }, "gateway", {});
  expect(request.input).toBe("https://203.0.113.8/v1");
  expect(new Headers(request.init.headers).get("host")).toBe("tenant.example");
  expect(request.init).toMatchObject({ tls: { serverName: "gateway.example" } });
});

test("connection refusal falls back within the validated set without replaying ambiguous failures", async () => {
  const pinned = { logicalUrl: "http://localhost/", input: "http://127.0.0.1/", init: {}, alternatives: ["http://[::1]/"] };
  const calls: string[] = [];
  const response = await dispatchPinnedInference(pinned, async (input, _, afterDns, fallback) => {
    calls.push(String(input));
    expect(afterDns).toBe(true);
    if (!fallback) throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
    return new Response("ok");
  });
  expect(await response.text()).toBe("ok");
  expect(calls).toEqual([pinned.input, ...pinned.alternatives]);
  let attempts = 0;
  await expect(dispatchPinnedInference(pinned, async () => {
    attempts++;
    throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
  })).rejects.toThrow("reset");
  expect(attempts).toBe(1);
});

test.each(["ConnectionRefused", "ECONNREFUSED"])("wrapped %s tries the next vetted address", async code => {
  const pinned = { logicalUrl: "http://localhost/", input: "http://127.0.0.1/", init: {}, alternatives: ["http://[::1]/"] };
  const response = await dispatchPinnedInference(pinned, async input => {
    if (input === pinned.input) throw new TypeError("fetch failed", { cause: Object.assign(new Error(), { code }) });
    return new Response(String(input));
  });
  expect(await response.text()).toBe(pinned.alternatives[0]);
});
