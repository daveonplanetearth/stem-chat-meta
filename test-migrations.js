// Offline tests for database migrations: fresh databases, upgrading a database made before
// migrations existed, the backup copy, and what happens when a migration fails. Run: npm test
// Uses a temporary folder for the database files and removes it afterwards.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS, migrate, schemaVersion } from "./migrations.js";
import { openDatabase } from "./store.js";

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

  test("demo data becomes shop 1, keeping every row, enquiry number and message order", () => {
    const file = path.join(folder, "shops.db");
    const db = makeOldDatabase(file);
    db.exec(`
      INSERT INTO messages VALUES ('m2', '447700900001', 'out', 'text', 'Hi Emma', '2026-10-20T09:00:00.000Z');
      INSERT INTO enquiries (id, wa_id, type, created_at) VALUES (7, '447700900001', 'wedding', '2026-10-20T09:00:00.000Z');
    `);
    quiet(() => migrate(db, { dbPath: file, now }));
    const shops = db.prepare("SELECT id, name, status, approved_at FROM shops").all();
    assert.equal(shops.length, 1);
    assert.deepEqual([shops[0].id, shops[0].status], [1, "live"]);
    assert.ok(shops[0].approved_at);
    for (const table of ["customers", "messages", "enquiries", "kv"]) {
      assert.ok(columns(db, table).includes("shop_id"), `${table} has no shop_id`);
      const rows = db.prepare(`SELECT shop_id FROM ${table}`).all();
      assert.ok(rows.length > 0 && rows.every((r) => r.shop_id === 1), `${table} rows not all in shop 1`);
    }
    // Same-time messages keep their order, so the conversation still reads the right way round.
    assert.deepEqual(db.prepare("SELECT id FROM messages ORDER BY created_at, rowid").all().map((m) => m.id), ["m1", "m2"]);
    assert.equal(db.prepare("SELECT id FROM enquiries").get().id, 7);
    db.exec(`INSERT INTO enquiries (shop_id, wa_id, type, created_at) VALUES (1, 'x', 'general', '2026-11-18')`);
    assert.equal(db.prepare("SELECT MAX(id) AS id FROM enquiries").get().id, 8);
    db.close();
  });

  test("a new database starts with no shops", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM shops").get().n, 0);
  });

  test("rows must belong to a real shop, and message IDs are unique per shop", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const insert = db.prepare(
      `INSERT INTO messages (shop_id, id, wa_id, direction, type, created_at) VALUES (?, 'same', '1', 'in', 'text', 'now')`
    );
    assert.throws(() => insert.run(99), /FOREIGN KEY/);
    db.exec(`INSERT INTO shops (id, name, created_at) VALUES (1, 'A', 'now'), (2, 'B', 'now')`);
    insert.run(1);
    insert.run(2);
    assert.throws(() => insert.run(1), /UNIQUE/);
  });

  test("a number can only be actively connected to one shop", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    db.exec(`INSERT INTO shops (id, name, created_at) VALUES (1, 'A', 'now'), (2, 'B', 'now')`);
    const connect = db.prepare(
      `INSERT INTO whatsapp_connections (shop_id, waba_id, phone_number_id, connected_at) VALUES (?, ?, ?, 'now')`
    );
    connect.run(1, "waba.1", "pn.1");
    assert.throws(() => connect.run(2, "waba.2", "pn.1"), /UNIQUE/);
    assert.throws(() => connect.run(2, "waba.1", "pn.2"), /UNIQUE/);
    assert.throws(() => connect.run(1, "waba.3", "pn.3"), /UNIQUE/);
    db.exec(`UPDATE whatsapp_connections SET status = 'disconnected' WHERE shop_id = 1`);
    connect.run(2, "waba.1", "pn.1");
  });

  test("a database that ran the first versions of migrations 3 and 4 gets their later columns", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db, { migrations: MIGRATIONS.filter((m) => m.version <= 2) });
    // Migrations 3 and 4 as they first ran, without the columns added to them afterwards.
    db.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, shop_id INTEGER, email TEXT NOT NULL UNIQUE, name TEXT,
        role TEXT NOT NULL, totp_secret_encrypted TEXT, totp_key_id TEXT, totp_enabled_at TEXT, created_at TEXT NOT NULL, last_sign_in_at TEXT);
      CREATE TABLE connect_attempts (id_hash TEXT PRIMARY KEY, shop_id INTEGER NOT NULL, user_id INTEGER, status TEXT NOT NULL DEFAULT 'started',
        created_at TEXT NOT NULL, used_at TEXT, finished_at TEXT, waba_id TEXT, session_event TEXT, token_encrypted TEXT, key_id TEXT, error TEXT);
      CREATE TABLE sessions (id_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL, second_factor_at TEXT, acting_shop_id INTEGER);
      PRAGMA user_version = 4;
    `);
    migrate(db);
    assert.equal(schemaVersion(db), LATEST);
    assert.ok(columns(db, "users").includes("totp_last_step"));
    for (const column of ["previous_status", "code_encrypted", "code_key_id"]) {
      assert.ok(columns(db, "connect_attempts").includes(column), column);
    }
  });

  test("migration 17: a shop's saved enquiry types get the built-in three at the end, with names it gave them", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db, { migrations: MIGRATIONS.filter((m) => m.version <= 16) });
    const at = "2026-11-30T09:00:00.000Z";
    const shop = db.prepare(`INSERT INTO shops (name, created_at) VALUES ('Shop', ?)`);
    const settings = db.prepare(`INSERT INTO shop_settings (shop_id, extra, updated_at) VALUES (?, ?, ?)`);
    const own = [{ id: "corporate", menuTitle: "Corporate" }];
    for (const extra of [
      { enquiryTypes: own, menuOptions: { florist: { title: "Message Sally" }, hours: { description: "Times" } } },
      { greeting: "Hi" },
      { enquiryTypes: [...own, { id: "hours", action: "hours" }] },
    ]) settings.run(Number(shop.run(at).lastInsertRowid), JSON.stringify(extra), at);
    migrate(db);
    const [first, second, third] = db.prepare(`SELECT extra FROM shop_settings ORDER BY shop_id`).all().map((r) => JSON.parse(r.extra));
    assert.deepEqual(first, { enquiryTypes: [...own, { id: "delivery", action: "delivery" }, { id: "hours", action: "hours", menuDescription: "Times" }, { id: "florist", action: "florist", menuTitle: "Message Sally" }] });
    assert.deepEqual(second, { greeting: "Hi" }, "Stem Chat's types, which include them, are left alone");
    assert.deepEqual(third.enquiryTypes.map((t) => t.id), ["corporate", "hours"], "already done: unchanged");
  });

  test("migration 18: built-in types drop words the same as Stem Chat's, old opening hours replies too; a shop's own are kept", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db, { migrations: MIGRATIONS.filter((m) => m.version <= 17) });
    const at = "2026-11-30T09:00:00.000Z";
    db.prepare(`INSERT INTO shops (name, created_at) VALUES ('Shop', ?)`).run(at);
    const oldReply = "Our opening hours:\n{hours}\n\nWe're open now.\n\nYou'll find us at {address}.";
    const types = [
      { id: "wedding", menuTitle: "Weddings" },
      { id: "hours", action: "hours", menuTitle: "Opening hours", menuDescription: "Our times", reply: oldReply, replyClosed: "Shut!" },
      { id: "florist", action: "florist", keywords: ["real person", "human", "someone", "speak to", "talk to", "call me", "ring me"] },
    ];
    db.prepare(`INSERT INTO shop_settings (shop_id, extra, updated_at) VALUES (1, ?, ?)`).run(JSON.stringify({ enquiryTypes: types }), at);
    migrate(db);
    const saved = JSON.parse(db.prepare(`SELECT extra FROM shop_settings`).get().extra).enquiryTypes;
    assert.deepEqual(saved, [
      { id: "wedding", menuTitle: "Weddings" },
      { id: "hours", action: "hours", menuDescription: "Our times", replyClosed: "Shut!" },
      { id: "florist", action: "florist" },
    ]);
  });

  test("migration 19: delivery areas are removed, and chats waiting for a postcode aren't any more", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db, { migrations: MIGRATIONS.filter((m) => m.version <= 18) });
    const at = "2026-11-30T09:00:00.000Z";
    db.prepare(`INSERT INTO shops (name, created_at) VALUES ('Shop', ?)`).run(at);
    db.prepare(`INSERT INTO shop_settings (shop_id, delivery_zones, extra, updated_at) VALUES (1, ?, ?, ?)`)
      .run(JSON.stringify([{ name: "Horsham", outcodes: ["RH12"], charge: 5 }]), JSON.stringify({ greeting: "Hi", deliveryZones: [] }), at);
    const state = db.prepare(`INSERT INTO conversation_state (shop_id, wa_id, awaiting) VALUES (1, ?, ?)`);
    state.run("447700900001", "postcode");
    state.run("447700900002", "questions:7");
    migrate(db);
    assert.ok(!columns(db, "shop_settings").includes("delivery_zones"));
    assert.deepEqual(JSON.parse(db.prepare(`SELECT extra FROM shop_settings`).get().extra), { greeting: "Hi" });
    assert.deepEqual(db.prepare(`SELECT awaiting FROM conversation_state ORDER BY wa_id`).all().map((r) => r.awaiting), [null, "questions:7"]);
  });

  test("migration 20: the town is removed", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db, { migrations: MIGRATIONS.filter((m) => m.version <= 19) });
    const at = "2026-11-30T09:00:00.000Z";
    db.prepare(`INSERT INTO shops (name, created_at) VALUES ('Shop', ?)`).run(at);
    db.prepare(`INSERT INTO shop_settings (shop_id, town, collection_address, extra, updated_at) VALUES (1, 'Horsham', '1 West St', ?, ?)`).run(JSON.stringify({ town: "Crawley", greeting: "Hi" }), at);
    migrate(db);
    assert.ok(!columns(db, "shop_settings").includes("town"));
    assert.deepEqual({ ...db.prepare(`SELECT collection_address a, extra FROM shop_settings`).get() }, { a: "1 West St", extra: JSON.stringify({ greeting: "Hi" }) });
  });

  test("migration 21: messages can hold a kept photo, and existing messages are untouched", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db, { migrations: MIGRATIONS.filter((m) => m.version <= 20) });
    db.prepare(`INSERT INTO shops (name, created_at) VALUES ('Shop', ?)`).run("2026-12-01T09:00:00.000Z");
    db.prepare(`INSERT INTO messages (shop_id, id, wa_id, direction, type, body, created_at) VALUES (1, 'm1', 'ig-1', 'in', 'image', NULL, ?)`).run("2026-12-01T09:00:00.000Z");
    migrate(db);
    assert.ok(columns(db, "messages").includes("photo") && columns(db, "messages").includes("photo_type"));
    assert.deepEqual({ ...db.prepare(`SELECT type, media_id, photo FROM messages`).get() }, { type: "image", media_id: null, photo: null });
  });

  test("the store opens through migrations", () => {
    const file = path.join(folder, "store.db");
    const database = quiet(() => openDatabase(file));
    const store = database.forShop(database.createShop({ name: "Petal & Stem" }));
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
