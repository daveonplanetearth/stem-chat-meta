// Numbered changes to the database. Each runs once, in order, inside a transaction, and
// PRAGMA user_version records the last one applied. Before any change runs on an existing
// database file, a copy is saved next to it.
// To change the schema, add a new migration to the end of the list. Never edit, reorder or
// remove one that has already run on a real database.

import path from "node:path";

export const MIGRATIONS = [
  {
    version: 1,
    name: "Demo schema",
    // The single-shop demo's tables. Databases created before migrations existed already have
    // some of them, possibly without later columns, so this both creates and upgrades.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS customers (
          wa_id       TEXT PRIMARY KEY,
          name        TEXT,
          first_seen  TEXT NOT NULL,
          last_seen   TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS messages (
          id          TEXT PRIMARY KEY,
          wa_id       TEXT NOT NULL,
          direction   TEXT NOT NULL CHECK (direction IN ('in', 'out')),
          type        TEXT NOT NULL,
          body        TEXT,
          created_at  TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS messages_by_customer ON messages (wa_id, created_at);

        CREATE TABLE IF NOT EXISTS conversation_state (
          wa_id                 TEXT PRIMARY KEY,
          awaiting              TEXT,
          last_greeting_at      TEXT
        );

        -- One row per enquiry the florist should see: wedding, funeral, "talk to the florist" or a general message.
        CREATE TABLE IF NOT EXISTS enquiries (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          wa_id             TEXT NOT NULL,
          type              TEXT NOT NULL,
          details           TEXT,
          status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered')),
          created_at        TEXT NOT NULL,
          answered_at       TEXT,
          last_nudged_at    TEXT,
          window_warned_at  TEXT
        );
        CREATE INDEX IF NOT EXISTS enquiries_by_status ON enquiries (status, created_at);

        -- Links each alert sent to the florist to the customer it's about,
        -- so when the florist replies to an alert we know who to send it to.
        CREATE TABLE IF NOT EXISTS relay_messages (
          alert_id    TEXT PRIMARY KEY,
          wa_id       TEXT NOT NULL,
          enquiry_id  INTEGER,
          created_at  TEXT NOT NULL
        );

        -- Small settings the service remembers, e.g. when the last morning digest was sent.
        CREATE TABLE IF NOT EXISTS kv (
          key    TEXT PRIMARY KEY,
          value  TEXT
        );
      `);

      // Handover to a person: until when, and why.
      addColumns(db, "conversation_state", { handover_until: "TEXT", handover_reason: "TEXT" });
      // Whether the shop was open when each enquiry arrived (1 or 0), recorded at the time,
      // so changing opening hours later doesn't rewrite the summary.
      addColumns(db, "enquiries", { arrived_while_open: "INTEGER" });
      // Who sent each message (customer, assistant, team, florist, system) and any photo's media ID, for the inbox.
      addColumns(db, "messages", { sender: "TEXT", media_id: "TEXT" });
    },
  },
];

// Adds the columns a table doesn't have yet.
function addColumns(db, table, columns) {
  const existing = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  for (const [name, type] of Object.entries(columns)) {
    if (!existing.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
}

export function schemaVersion(db) {
  return db.prepare("PRAGMA user_version").get().user_version;
}

// Brings the database up to the latest version. Returns { from, to, applied, backupPath }.
// dbPath is the database file (or ":memory:"), used to name the backup copy.
export function migrate(db, { dbPath = ":memory:", migrations = MIGRATIONS, now = new Date() } = {}) {
  const from = schemaVersion(db);
  const latest = migrations.at(-1)?.version ?? 0;
  if (from > latest) {
    throw new Error(
      `The database is at version ${from}, but this code only knows up to version ${latest}. ` +
        "Run a newer version of the app, or restore the backup made before the upgrade."
    );
  }

  const pending = migrations.filter((m) => m.version > from);
  if (pending.length === 0) return { from, to: from, applied: [], backupPath: null };

  const backupPath = backUp(db, dbPath, from, now);

  for (const migration of pending) {
    db.exec("BEGIN IMMEDIATE");
    try {
      migration.up(db);
      db.exec(`PRAGMA user_version = ${Number(migration.version)}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw new Error(`Migration ${migration.version} (${migration.name}) failed and was undone: ${err.message}`, {
        cause: err,
      });
    }
    if (dbPath !== ":memory:") console.log(`Database migrated to version ${migration.version}: ${migration.name}`);
  }

  return { from, to: latest, applied: pending.map((m) => m.version), backupPath };
}

// Saves a copy of an existing database file before it's changed. Returns the copy's path,
// or null when there's nothing worth keeping (an in-memory or brand-new empty database).
function backUp(db, dbPath, version, now) {
  if (dbPath === ":memory:") return null;
  const tables = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'`).get().n;
  if (tables === 0) return null;

  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(path.dirname(dbPath), `${path.basename(dbPath)}.v${version}.${stamp}.bak`);
  db.prepare("VACUUM INTO ?").run(backupPath);
  console.log(`Saved a copy of the database before upgrading: ${backupPath}`);
  return backupPath;
}
