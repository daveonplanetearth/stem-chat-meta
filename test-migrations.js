// Offline tests for database migrations: fresh databases, upgrading a database made before
// migrations existed, the backup copy, and what happens when a migration fails. Run: npm test
// Uses a temporary folder for the database files and removes it afterwards.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS, migrate, schemaVersion } from "./migrations.js";
import { openStore } from "./store.js";

const LATEST = MIGRATIONS.at(-1).version;
const folder = fs.mkdtempSync(path.join(os.tmpdir(), "florist-migrations-"));
const now = new Date("2026-11-18T10:00:00Z");

const tables = (db) =>
  db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all().map((t) => t.name);
const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);

// The tables as the very first demo created them, before any later columns or migrations.
function makeOldDatabase(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE customers (wa_id TEXT PRIMARY KEY, name TEXT, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL);
    CREATE TABLE messages (id TEXT PRIMARY KEY, wa_id TEXT NOT NULL, direction TEXT NOT NULL CHECK (direction IN ('in', 'out')), type TEXT NOT NULL, body TEXT, created_at TEXT NOT NULL);
    CREATE TABLE conversation_state (wa_id TEXT PRIMARY KEY, awaiting TEXT, last_greeting_at TEXT);
    CREATE TABLE enquiries (id INTEGER PRIMARY KEY AUTOINCREMENT, wa_id TEXT NOT NULL, type TEXT NOT NULL, details TEXT, status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered')), created_at TEXT NOT NULL, answered_at TEXT, last_nudged_at TEXT, window_warned_at TEXT);
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO customers VALUES ('447700900001', 'Emma', '2026-10-20T09:00:00.000Z', '2026-10-20T09:00:00.000Z');
    INSERT INTO messages VALUES ('m1', '447700900001', 'in', 'text', 'Hello', '2026-10-20T09:00:00.000Z');
    INSERT INTO kv VALUES ('whatsapp_enabled', 'false');
  `);
  return db;
}

// Keep the test output readable: migrating a file logs what it did.
const log = console.log;
const quiet = (fn) => {
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
  }
};

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

try {
  test("a new database gets every table and the latest version, with no backup", () => {
    const db = new DatabaseSync(":memory:");
    const result = migrate(db, { now });
    assert.equal(schemaVersion(db), LATEST);
    assert.deepEqual(result.applied, MIGRATIONS.map((m) => m.version));
    assert.equal(result.backupPath, null);
    for (const table of ["customers", "messages", "conversation_state", "enquiries", "relay_messages", "kv"]) {
      assert.ok(tables(db).includes(table), `missing ${table}`);
    }
  });

  test("a database made before migrations is upgraded and keeps its data", () => {
    const file = path.join(folder, "old.db");
    const db = makeOldDatabase(file);
    const result = quiet(() => migrate(db, { dbPath: file, now }));
    assert.equal(result.from, 0);
    assert.equal(schemaVersion(db), LATEST);
    assert.ok(tables(db).includes("relay_messages"));
    assert.ok(columns(db, "messages").includes("sender"));
    assert.ok(columns(db, "conversation_state").includes("handover_reason"));
    assert.ok(columns(db, "enquiries").includes("arrived_while_open"));
    assert.equal(db.prepare("SELECT body FROM messages WHERE id = 'm1'").get().body, "Hello");
    assert.equal(db.prepare("SELECT value FROM kv WHERE key = 'whatsapp_enabled'").get().value, "false");
    db.close();
  });

  test("a copy is saved before upgrading an existing file, and it holds the old database", () => {
    const file = path.join(folder, "backup.db");
    const db = makeOldDatabase(file);
    const { backupPath } = quiet(() => migrate(db, { dbPath: file, now }));
    db.close();
    assert.equal(backupPath, path.join(folder, "backup.db.v0.2026-11-18T10-00-00-000Z.bak"));
    const copy = new DatabaseSync(backupPath, { readOnly: true });
    assert.equal(schemaVersion(copy), 0);
    assert.ok(!columns(copy, "messages").includes("sender"));
    assert.equal(copy.prepare("SELECT COUNT(*) AS n FROM messages").get().n, 1);
    copy.close();
  });

  test("running again changes nothing and makes no second copy", () => {
    const file = path.join(folder, "again.db");
    const db = makeOldDatabase(file);
    quiet(() => migrate(db, { dbPath: file, now }));
    const before = fs.readdirSync(folder).length;
    const second = migrate(db, { dbPath: file, now });
    assert.deepEqual(second.applied, []);
    assert.equal(second.backupPath, null);
    assert.equal(fs.readdirSync(folder).length, before);
    db.close();
  });

  test("migrations run in order, once each, and only the new ones", () => {
    const ran = [];
    const list = [1, 2, 3].map((version) => ({ version, name: `step ${version}`, up: () => ran.push(version) }));
    const db = new DatabaseSync(":memory:");
    migrate(db, { migrations: list.slice(0, 2) });
    migrate(db, { migrations: list });
    assert.deepEqual(ran, [1, 2, 3]);
    assert.equal(schemaVersion(db), 3);
  });

  test("a failing migration is undone, keeps the old version and stops with a clear error", () => {
    const db = new DatabaseSync(":memory:");
    const list = [
      { version: 1, name: "ok", up: (d) => d.exec("CREATE TABLE a (x TEXT)") },
      {
        version: 2,
        name: "breaks halfway",
        up: (d) => {
          d.exec("CREATE TABLE b (x TEXT)");
          d.exec("INSERT INTO missing_table VALUES (1)");
        },
      },
    ];
    assert.throws(() => migrate(db, { migrations: list }), /Migration 2 \(breaks halfway\) failed and was undone/);
    assert.equal(schemaVersion(db), 1);
    assert.deepEqual(tables(db), ["a"]);
  });

  test("a database newer than the code is refused", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`PRAGMA user_version = ${LATEST + 1}`);
    assert.throws(() => migrate(db), /only knows up to version/);
  });

  test("the store opens through migrations", () => {
    const file = path.join(folder, "store.db");
    const store = quiet(() => openStore(file));
    store.saveMessage({ id: "s1", waId: "447700900002", direction: "in", type: "text", body: "Hi" });
    store.close();
    const db = new DatabaseSync(file, { readOnly: true });
    assert.equal(schemaVersion(db), LATEST);
    db.close();
  });
} finally {
  fs.rmSync(folder, { recursive: true, force: true });
}

console.log(`\n${passed} tests passed`);
