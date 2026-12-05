import { expect, test } from "bun:test";
import { pinInferenceRequest } from "../../src/lib/pinned-inference-request";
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
