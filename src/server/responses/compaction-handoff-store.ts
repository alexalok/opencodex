import { Database } from "bun:sqlite";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "../../config/paths";
import { registerOwnedConfigPath } from "../../lib/config-ownership";
import { isPassiveRead } from "../../lib/passive-read";
import {
  assertPrivateSqliteEntryOrMissing,
  preparePrivateSqliteDatabase,
  SQLITE_SIDECAR_SUFFIXES,
} from "../../lib/private-sqlite-path";
import { assertNotRealHomeUnderTest } from "../../lib/test-home-guard";
import { hardenSecretDir, hardenSecretPath } from "../../lib/windows-secret-acl";

export type HandoffSource = { accountId: string; model: string; providerName: string };
export type HandoffRecord = { source: HandoffSource; text?: string };

const IDLE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 512;
const MAX_TEXT_BYTES = 128 * 1024;
const MAX_SOURCE_FIELD_BYTES = 512;
const MAX_DATABASE_BYTES = 96 * 1024 * 1024;
const FILE_NAME = "compaction-handoffs.sqlite";

// Only the digest crosses the storage boundary. Frame the principal so concatenated
// values cannot collide even if an identifier contains a delimiter.
export function handoffKey(principal: string, encryptedContent: string): string {
  if (!principal.trim() || !encryptedContent.trim()) return "";
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(principal)).update(encryptedContent).digest("hex");
}

function validSource(source: HandoffSource): boolean {
  return [source.accountId, source.model, source.providerName].every((field) =>
    typeof field === "string" && Buffer.byteLength(field) <= MAX_SOURCE_FIELD_BYTES &&
    field.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(field));
}

export function isValidHandoffText(text: string): boolean {
  return typeof text === "string" && Buffer.byteLength(text) <= MAX_TEXT_BYTES &&
    text.trim().length > 0 && !text.includes("\0");
}

function storagePath(create: boolean): string | undefined {
  const home = getConfigDir();
  assertNotRealHomeUnderTest(home);
  if (create) mkdirSync(home, { recursive: true, mode: 0o700 });
  const dir = lstatSync(home);
  if (!dir.isDirectory() || dir.isSymbolicLink()) return;
  if (process.platform !== "win32" && (dir.uid !== process.getuid!() || (dir.mode & 0o022))) return;
  const path = join(home, FILE_NAME);
  if (!create && !assertPrivateSqliteEntryOrMissing(path)) return;
  if (!hardenSecretDir(home, { required: true }).ok) return;
  for (const suffix of ["", ...SQLITE_SIDECAR_SUFFIXES]) {
    if (registerOwnedConfigPath(home, path + suffix) === "full") return;
  }
  if (create) preparePrivateSqliteDatabase(path);
  for (const suffix of ["", ...SQLITE_SIDECAR_SUFFIXES]) {
    const file = path + suffix;
    if (!assertPrivateSqliteEntryOrMissing(file)) {
      if (suffix) continue;
      return;
    }
    const stat = lstatSync(file);
    if (stat.size > MAX_DATABASE_BYTES || (process.platform !== "win32" && (stat.mode & 0o077))) return;
    if (!hardenSecretPath(file, { required: true }).ok) return;
  }
  return path;
}

function transaction<T>(
  key: string,
  create: boolean,
  run: (db: Database, now: number) => T,
): T | undefined {
  if (isPassiveRead() || !/^[0-9a-f]{64}$/.test(key)) return;
  try {
    const path = storagePath(create);
    if (!path) return;
    const db = new Database(path, { readwrite: true });
    try {
      db.exec("PRAGMA busy_timeout = 0; PRAGMA trusted_schema = OFF; PRAGMA secure_delete = ON");
      const { page_size } = db.query("PRAGMA page_size").get() as { page_size: number };
      db.exec(`PRAGMA max_page_count = ${Math.floor(MAX_DATABASE_BYTES / page_size)}`);
      return db.transaction(() => {
        const { user_version } = db.query("PRAGMA user_version").get() as { user_version: number };
        if (user_version === 0 && create && !db.query("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
          db.exec(`
            CREATE TABLE handoffs (
              key TEXT PRIMARY KEY, accountId TEXT NOT NULL, model TEXT NOT NULL,
              providerName TEXT NOT NULL, text TEXT, lastUsed INTEGER NOT NULL
            ) STRICT;
            CREATE INDEX handoffs_last_used ON handoffs(lastUsed);
            PRAGMA user_version = 1;
          `);
        } else if (user_version !== 1 || db.query(
          "SELECT 1 FROM sqlite_schema WHERE type IN ('view', 'trigger') OR tbl_name <> 'handoffs' LIMIT 1",
        ).get()) return;
        const now = Date.now();
        // Expire the requested key even if the sweep hasn't reached it yet.
        db.query("DELETE FROM handoffs WHERE key = ? AND (lastUsed <= ? OR lastUsed > ?)").run(key, now - IDLE_MS, now);
        db.query(`DELETE FROM handoffs WHERE rowid IN (
          SELECT rowid FROM handoffs WHERE lastUsed <= ? ORDER BY lastUsed LIMIT 32
        )`).run(now - IDLE_MS);
        return run(db, now);
      }).immediate();
    } finally {
      db.close();
    }
  } catch {
    // A busy, unsafe or unreadable store must never fail the user's request or log conversation data.
    return;
  }
}

export function rememberHandoffSource(key: string, source: HandoffSource): void {
  if (!validSource(source)) return;
  transaction(key, true, (db, now) => {
    // Replaying a checkpoint on a different account does not change who issued it.
    db.query(`INSERT INTO handoffs(key, accountId, model, providerName, lastUsed) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET lastUsed = excluded.lastUsed`)
      .run(key, source.accountId, source.model, source.providerName, now);
    db.query(`DELETE FROM handoffs WHERE rowid IN (
      SELECT rowid FROM handoffs ORDER BY lastUsed DESC, rowid DESC LIMIT 32 OFFSET ?
    )`).run(MAX_ENTRIES);
  });
}

export function saveHandoffText(key: string, text: string): void {
  if (!isValidHandoffText(text)) return;
  transaction(key, false, (db, now) => {
    db.query("UPDATE handoffs SET text = ?, lastUsed = ? WHERE key = ? AND text IS NULL").run(text, now, key);
  });
}

export function readHandoff(key: string): HandoffRecord | undefined {
  return transaction(key, false, (db, now) => {
    // Reject oversized values before constructing JS strings from a damaged store.
    const row = db.query(`SELECT accountId, model, providerName, text FROM handoffs WHERE key = ?
      AND max(length(CAST(accountId AS BLOB)), length(CAST(model AS BLOB)), length(CAST(providerName AS BLOB))) <= ?
      AND (text IS NULL OR length(CAST(text AS BLOB)) <= ?)`)
      .get(key, MAX_SOURCE_FIELD_BYTES, MAX_TEXT_BYTES) as (HandoffSource & { text: string | null }) | null;
    if (!row) return;
    const source = { accountId: row.accountId, model: row.model, providerName: row.providerName };
    if (!validSource(source) || (row.text !== null && !isValidHandoffText(row.text))) return;
    db.query("UPDATE handoffs SET lastUsed = ? WHERE key = ?").run(now, key);
    return row.text === null ? { source } : { source, text: row.text };
  });
}
