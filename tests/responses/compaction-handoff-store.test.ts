import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig } from "../../src/config";
import { resetThoughtSignatureReplayForTests } from "../../src/responses/thought-signature-replay";
import { contextPrincipalIdOf, resolveDataPlaneAdmissionSecret, resolveFilteredReplayPrincipal } from "../../src/server/auth-cors";
import { handoffPrincipal } from "../../src/server/responses/compaction-handoff-principal";
import { repoRoot } from "../helpers/repo-root";
import { runPassiveReadSync } from "../../src/lib/passive-read";
import {
  handoffKey,
  readHandoff,
  rememberHandoffSource,
  saveHandoffText,
} from "../../src/server/responses/compaction-handoff-store";

const source = { accountId: "account-1", model: "model-1", providerName: "provider-1" };
const other = { accountId: "account-2", model: "model-2", providerName: "provider-2" };
const principal = "caller-fixture";
const encrypted = "opaque-compaction-fixture";
const key = handoffKey(principal, encrypted);
const text = "Summary goes here.\nPreserve line breaks.";
const day = 24 * 60 * 60 * 1000;

describe("private compaction handoffs", () => {
  let home: string;
  let path: string;
  let previous: string | undefined;

  beforeEach(() => {
    resetThoughtSignatureReplayForTests();
    previous = process.env.OPENCODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-handoff-"));
    process.env.OPENCODEX_HOME = home;
    path = join(home, "compaction-handoffs.sqlite");
  });

  afterEach(() => {
    resetThoughtSignatureReplayForTests();
    if (previous === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });

  function admittedConfig() {
    const config = getDefaultConfig();
    config.apiKeys = ["first", "second"].map(id => ({
      id, name: id, key: "test-" + id, createdAt: "2025-01-01T00:00:00Z",
    }));
    return config;
  }

  test("fresh process finds the same authenticated handoff without reusing a process identity", () => {
    const config = admittedConfig();
    const admission = resolveDataPlaneAdmissionSecret("test-first", config)!;
    const req = new Request("http://localhost/v1/responses");
    const caller = handoffPrincipal(req, config, { admission })!;
    expect(caller).toMatch(/^[a-f0-9]{64}$/);
    const durable = handoffKey(caller, encrypted);
    rememberHandoffSource(durable, source);
    saveHandoffText(durable, text);
    const result = Bun.spawnSync({
      cmd: [process.execPath, "-e", `
        import { resolveDataPlaneAdmissionSecret } from "./src/server/auth-cors";
        import { handoffPrincipal } from "./src/server/responses/compaction-handoff-principal";
        import { handoffKey, readHandoff } from "./src/server/responses/compaction-handoff-store";
        const config = { apiKeys: ${JSON.stringify(config.apiKeys)} };
        const req = new Request("http://localhost/v1/responses");
        const admission = resolveDataPlaneAdmissionSecret("test-first", config, "bearer");
        const owner = handoffPrincipal(req, config, { admission });
        const checkpoint = readHandoff(handoffKey(owner, ${JSON.stringify(encrypted)}));
        console.log(JSON.stringify({ processId: admission.contextPrincipalId, checkpoint }));
      `],
      cwd: repoRoot(),
      env: { ...process.env, OPENCODEX_HOME: home },
    });
    expect(result.exitCode).toBe(0);
    const resumed = JSON.parse(result.stdout.toString());
    expect(resumed.processId).not.toBe(contextPrincipalIdOf(admission));
    expect(resumed.checkpoint).toEqual({ source, text });
    const bytes = readFileSync(path);
    for (const sensitive of [caller, "test-first", contextPrincipalIdOf(admission)!]) {
      expect(bytes.includes(sensitive)).toBe(false);
    }
  });

  test("only the captured caller survives HTTP combo and WS header replacement", () => {
    const config = admittedConfig();
    const admission = { kind: "loopback", source: "loopback" } as const;
    const headers = { authorization: "Bearer test-second" };
    const req = new Request("http://localhost/v1/responses", { headers: { ...headers, "x-opencodex-api-key": "test-first" } });
    const child = new Request(req.url, { headers });
    const replayPrincipal = resolveFilteredReplayPrincipal(req, config, admission, child.headers)!;
    const owner = handoffPrincipal(req, config, { admission });
    expect(owner).toBeDefined();
    expect(handoffPrincipal(child, config, { admission })).not.toBe(owner);
    expect(handoffPrincipal(child, config, { admission, replayPrincipal })).toBe(owner);
    expect(handoffPrincipal(child, config, { admission, replayPrincipal, inboundTransport: "websocket" })).toBe(owner);
    expect(handoffPrincipal(child, config, { admission, replayPrincipal: { clientPrincipalId: undefined },
      inboundTransport: "websocket" })).toBeUndefined();
    const named = resolveDataPlaneAdmissionSecret("test-second", config)!;
    expect(handoffPrincipal(child, config, { admission: named, replayPrincipal })).toBeUndefined();
    expect(handoffPrincipal(new Request(req.url), config, { admission })).toBe("local:loopback");
    expect(handoffPrincipal(child, config, {})).toBeUndefined();
    config.apiKeys!.shift();
    expect(handoffPrincipal(child, config, { admission, replayPrincipal })).toBeUndefined();
    const removed = new Request(req.url, { headers: { "x-opencodex-api-key": "test-first" } });
    expect(handoffPrincipal(removed, config, { admission })).toBeUndefined();
  });

  test("key replacement, expiry and environment rotation revoke durable handoff scope", () => {
    const config = admittedConfig();
    const req = new Request("http://localhost/v1/responses");
    const key = config.apiKeys![0]!;
    const original = resolveDataPlaneAdmissionSecret(key.key, config)!;
    const parent = handoffPrincipal(req, config, { admission: original });
    key.pendingRotation = { id: "r", key: "test-pending", createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const pending = resolveDataPlaneAdmissionSecret(key.pendingRotation.key, config)!;
    const rotated = handoffPrincipal(req, config, { admission: pending });
    expect(rotated).toBeDefined();
    expect(rotated).not.toBe(parent);
    key.pendingRotation.expiresAt = new Date(Date.now() - 1).toISOString();
    expect(handoffPrincipal(req, config, { admission: pending })).toBeUndefined();
    key.key = key.pendingRotation.key;
    delete key.pendingRotation;
    expect(handoffPrincipal(req, config, { admission: pending })).toBe(rotated);
    expect(handoffPrincipal(req, config, { admission: original })).toBeUndefined();
    const previous = process.env.OPENCODEX_API_AUTH_TOKEN;
    try {
      process.env.OPENCODEX_API_AUTH_TOKEN = key.key;
      const admission = resolveDataPlaneAdmissionSecret(key.key, config)!;
      expect(handoffPrincipal(req, config, { admission: pending })).toBeUndefined();
      const environment = handoffPrincipal(req, config, { admission });
      expect(environment).toBeDefined();
      expect(environment).not.toBe(rotated);
      process.env.OPENCODEX_API_AUTH_TOKEN = "test-different";
      expect(handoffPrincipal(req, config, { admission })).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN;
      else process.env.OPENCODEX_API_AUTH_TOKEN = previous;
    }
  });

  test("keys isolate caller and exact checkpoint, with no storage created on miss", () => {
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(handoffKey("a", "bc")).not.toBe(handoffKey("ab", "c"));
    expect(readHandoff(key)).toBeUndefined();
    saveHandoffText(key, text);
    rememberHandoffSource("../untrusted", source);
    rememberHandoffSource(handoffKey("", encrypted), source);
    rememberHandoffSource(handoffKey(principal, "  "), source);
    rememberHandoffSource(key, { ...source, accountId: "" });
    runPassiveReadSync(() => rememberHandoffSource(key, source));
    expect(existsSync(path)).toBe(false);
    rememberHandoffSource(key, source);
    expect(readHandoff(handoffKey("other", encrypted))).toBeUndefined();
    expect(readHandoff(handoffKey(principal, encrypted + " "))).toBeUndefined();
    expect(readHandoff(key)).toEqual({ source });
  });

  test("first issuer and first summary survive reopen and duplicate writes without saving raw request data", () => {
    const extras = { ...source, credential: "unrelated-fixture" };
    rememberHandoffSource(key, extras);
    saveHandoffText(key, text);
    rememberHandoffSource(key, other);
    saveHandoffText(key, "stale completion");
    expect(readHandoff(key)).toEqual({ source, text });
    const bytes = readFileSync(path);
    for (const field of [encrypted, principal, extras.credential]) expect(bytes.includes(field)).toBe(false);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    process.env.OPENCODEX_HOME = join(home, "separate");
    expect(readHandoff(key)).toBeUndefined();
    expect(existsSync(process.env.OPENCODEX_HOME)).toBe(false);
  });

  test("read refreshes 30-day idle TTL, expiry prevents late completion from resurrecting a checkpoint", () => {
    rememberHandoffSource(key, source);
    saveHandoffText(key, text);
    using db = new Database(path);
    const age = db.query("UPDATE handoffs SET lastUsed = ?");
    age.run(Date.now() - 29 * day);
    const before = Date.now();
    expect(readHandoff(key)).toEqual({ source, text });
    const row = db.query("SELECT lastUsed FROM handoffs").get() as { lastUsed: number };
    expect(row.lastUsed).toBeGreaterThanOrEqual(before);
    age.run(Date.now() - 30 * day);
    saveHandoffText(key, "late completion");
    expect(readHandoff(key)).toBeUndefined();
    rememberHandoffSource(key, other);
    expect(readHandoff(key)).toEqual({ source: other });
  });

  test("eviction keeps 512 most recently used items and expiry sweeps bounded batches", () => {
    rememberHandoffSource(key, source);
    using db = new Database(path);
    db.query(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < 511)
      INSERT INTO handoffs(key, accountId, model, providerName, lastUsed)
      SELECT printf('%064x', i), 'a', 'b', 'c', ? + i FROM ids`).run(Date.now() - day);
    const count = () => (db.query("SELECT count(*) AS n FROM handoffs").get() as { n: number }).n;
    expect(count()).toBe(512);
    rememberHandoffSource(handoffKey(principal, "new checkpoint"), other);
    expect(count()).toBe(512);
    expect(readHandoff("1".padStart(64, "0"))).toBeUndefined();
    expect(readHandoff(key)).toEqual({ source });
    db.query("UPDATE handoffs SET lastUsed = ?").run(Date.now() - 31 * day);
    expect(readHandoff(key)).toBeUndefined();
    expect(count()).toBe(512 - 1 - 32);
  });

  test("invalid or oversized values are rejected at write and read", () => {
    rememberHandoffSource(key, { ...source, model: "x".repeat(513) });
    expect(readHandoff(key)).toBeUndefined();
    rememberHandoffSource(key, source);
    for (const bad of ["  ", "\0", "é".repeat(65537)]) saveHandoffText(key, bad);
    expect(readHandoff(key)).toEqual({ source });
    using db = new Database(path);
    db.exec("UPDATE handoffs SET text = CAST(zeroblob(131073) AS TEXT)");
    expect(readHandoff(key)).toBeUndefined();
    db.exec("UPDATE handoffs SET text = NULL, providerName = ''");
    expect(readHandoff(key)).toBeUndefined();
  });

  test("busy store degrades to a miss without changing the issuer or summary", () => {
    rememberHandoffSource(key, source);
    using db = new Database(path);
    db.exec("BEGIN IMMEDIATE");
    expect(readHandoff(key)).toBeUndefined();
    saveHandoffText(key, text);
    db.exec("ROLLBACK");
    expect(readHandoff(key)).toEqual({ source });
  });

  test("unexpected database schema prevents reads and updates", () => {
    rememberHandoffSource(key, source);
    using db = new Database(path);
    db.exec("CREATE TABLE unrelated(id INTEGER)");
    expect(readHandoff(key)).toBeUndefined();
    saveHandoffText(key, text);
    expect(db.query("SELECT text FROM handoffs").get()).toEqual({ text: null });
  });

  test("corrupt database is left intact", () => {
    writeFileSync(path, "invalid", { mode: 0o600 });
    rememberHandoffSource(key, source);
    expect(readHandoff(key)).toBeUndefined();
    expect(readFileSync(path, "utf8")).toBe("invalid");
  });

  test.skipIf(process.platform === "win32")("rejects public files, links, and unsafe journal paths", () => {
    const victim = join(home, "unrelated");
    writeFileSync(victim, "fixture", { mode: 0o600 });
    symlinkSync(victim, path + "-journal");
    rememberHandoffSource(key, source);
    expect(existsSync(path)).toBe(false);
    rmSync(path + "-journal");
    rememberHandoffSource(key, source);
    chmodSync(path, 0o644);
    expect(readHandoff(key)).toBeUndefined();
    chmodSync(path, 0o600);
    linkSync(path, path + ".copy");
    expect(readHandoff(key)).toBeUndefined();
    rmSync(path);
    symlinkSync(path + ".copy", path);
    expect(readHandoff(key)).toBeUndefined();
    expect(readFileSync(victim, "utf8")).toBe("fixture");
  });
});
