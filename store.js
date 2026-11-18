// Storage for customers, messages, conversation state, enquiries and florist relay links,
// using Node's built-in SQLite. One file on disk (data/florist.db by default).
// Swap for Postgres later without changing the rest of the code: keep the same function names.

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const DAY = 24 * 60 * 60 * 1000;

export function openStore(dbPath = "data/florist.db") {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);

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

  // Upgrade databases created by earlier versions.
  const stateColumns = db.prepare(`PRAGMA table_info(conversation_state)`).all().map((c) => c.name);
  for (const column of ["handover_until", "handover_reason"]) {
    if (!stateColumns.includes(column)) {
      db.exec(`ALTER TABLE conversation_state ADD COLUMN ${column} TEXT`);
    }
  }
  // Whether the shop was open when each enquiry arrived (1 or 0), recorded at the time,
  // so changing opening hours later doesn't rewrite the summary.
  const enquiryColumns = db.prepare(`PRAGMA table_info(enquiries)`).all().map((c) => c.name);
  if (!enquiryColumns.includes("arrived_while_open")) {
    db.exec(`ALTER TABLE enquiries ADD COLUMN arrived_while_open INTEGER`);
  }
  // Who sent each message (customer, assistant, team, florist, system) and any photo's media ID, for the inbox.
  const messageColumns = db.prepare(`PRAGMA table_info(messages)`).all().map((c) => c.name);
  for (const column of ["sender", "media_id"]) {
    if (!messageColumns.includes(column)) {
      db.exec(`ALTER TABLE messages ADD COLUMN ${column} TEXT`);
    }
  }

  // Update one field of a customer's conversation state, creating the row if needed.
  const setField = (column) =>
    db.prepare(`
      INSERT INTO conversation_state (wa_id, ${column}) VALUES (?, ?)
      ON CONFLICT (wa_id) DO UPDATE SET ${column} = excluded.${column}
    `);

  const statements = {
    upsertCustomer: db.prepare(`
      INSERT INTO customers (wa_id, name, first_seen, last_seen) VALUES (?, ?, ?, ?)
      ON CONFLICT (wa_id) DO UPDATE SET name = COALESCE(excluded.name, customers.name), last_seen = excluded.last_seen
    `),
    getCustomer: db.prepare(`SELECT wa_id, name FROM customers WHERE wa_id = ?`),
    saveMessage: db.prepare(`
      INSERT OR IGNORE INTO messages (id, wa_id, direction, type, body, created_at, sender, media_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `),
    conversationMessages: db.prepare(`
      SELECT id, direction, type, body, created_at, sender, media_id FROM messages
      WHERE wa_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
    `),
    latestEnquiry: db.prepare(`SELECT * FROM enquiries WHERE wa_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`),
    conversationList: db.prepare(`
      SELECT * FROM (
        SELECT c.wa_id, c.name,
          (SELECT MAX(created_at) FROM messages m WHERE m.wa_id = c.wa_id) AS last_at,
          (SELECT MAX(created_at) FROM messages m WHERE m.wa_id = c.wa_id AND m.direction = 'in') AS last_in,
          (SELECT body FROM messages m WHERE m.wa_id = c.wa_id ORDER BY created_at DESC, rowid DESC LIMIT 1) AS last_body,
          (SELECT body FROM messages m WHERE m.wa_id = c.wa_id AND m.direction = 'in' ORDER BY created_at DESC, rowid DESC LIMIT 1) AS last_in_body,
          (SELECT type FROM messages m WHERE m.wa_id = c.wa_id AND m.direction = 'in' ORDER BY created_at DESC, rowid DESC LIMIT 1) AS last_in_type,
          (SELECT type FROM messages m WHERE m.wa_id = c.wa_id ORDER BY created_at DESC, rowid DESC LIMIT 1) AS last_type,
          (SELECT COALESCE(sender, CASE direction WHEN 'in' THEN 'customer' ELSE 'assistant' END)
             FROM messages m WHERE m.wa_id = c.wa_id ORDER BY created_at DESC, rowid DESC LIMIT 1) AS last_sender,
          (SELECT MIN(created_at) FROM enquiries e WHERE e.wa_id = c.wa_id AND e.status = 'open') AS waiting_since,
          (SELECT type FROM enquiries e WHERE e.wa_id = c.wa_id ORDER BY created_at DESC, id DESC LIMIT 1) AS latest_type,
          s.handover_until, s.handover_reason
        FROM customers c LEFT JOIN conversation_state s ON s.wa_id = c.wa_id
        WHERE c.wa_id != ?
      ) WHERE last_at >= ?
      ORDER BY (waiting_since IS NULL), last_at DESC
      LIMIT ?
    `),
    lastInboundAt: db.prepare(`SELECT MAX(created_at) AS at FROM messages WHERE wa_id = ? AND direction = 'in'`),
    getState: db.prepare(`
      SELECT awaiting, last_greeting_at, handover_until, handover_reason
      FROM conversation_state WHERE wa_id = ?
    `),
    setAwaiting: setField("awaiting"),
    setGreeted: setField("last_greeting_at"),
    setHandoverUntil: setField("handover_until"),
    setHandoverReason: setField("handover_reason"),
    resetConversation: db.prepare(`DELETE FROM conversation_state WHERE wa_id = ?`),
    recentMessages: db.prepare(`
      SELECT m.created_at, m.direction, m.type, m.body, m.wa_id, c.name
      FROM messages m LEFT JOIN customers c ON c.wa_id = m.wa_id
      ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?
    `),
    deleteOldMessages: db.prepare(`DELETE FROM messages WHERE created_at < ?`),

    createEnquiry: db.prepare(
      `INSERT INTO enquiries (wa_id, type, details, created_at, arrived_while_open) VALUES (?, ?, ?, ?, ?)`
    ),
    getEnquiry: db.prepare(`SELECT * FROM enquiries WHERE id = ?`),
    latestOpenEnquiry: db.prepare(`
      SELECT * FROM enquiries WHERE wa_id = ? AND status = 'open' AND created_at >= ?
      ORDER BY created_at DESC, id DESC LIMIT 1
    `),
    openEnquiries: db.prepare(`
      SELECT e.*, c.name FROM enquiries e LEFT JOIN customers c ON c.wa_id = e.wa_id
      WHERE e.status = 'open' ORDER BY e.created_at, e.id
    `),
    markAnswered: db.prepare(`
      UPDATE enquiries SET status = 'answered', answered_at = ? WHERE wa_id = ? AND status = 'open'
    `),
    markNudged: db.prepare(`UPDATE enquiries SET last_nudged_at = ? WHERE id = ?`),
    markWindowWarned: db.prepare(`UPDATE enquiries SET window_warned_at = ? WHERE id = ?`),
    updateDetails: db.prepare(`UPDATE enquiries SET details = ? WHERE id = ?`),

    saveRelay: db.prepare(`
      INSERT OR REPLACE INTO relay_messages (alert_id, wa_id, enquiry_id, created_at) VALUES (?, ?, ?, ?)
    `),
    findRelay: db.prepare(`SELECT * FROM relay_messages WHERE alert_id = ?`),

    enquiriesSince: db.prepare(`
      SELECT e.*, c.name FROM enquiries e LEFT JOIN customers c ON c.wa_id = e.wa_id
      WHERE e.created_at >= ? ORDER BY e.created_at DESC, e.id DESC
    `),
    countInboundSince: db.prepare(`
      SELECT COUNT(*) AS n FROM messages WHERE direction = 'in' AND created_at >= ? AND wa_id != ?
    `),
    customersSince: db.prepare(`
      SELECT COUNT(DISTINCT wa_id) AS n FROM messages WHERE direction = 'in' AND created_at >= ? AND wa_id != ?
    `),

    getKv: db.prepare(`SELECT value FROM kv WHERE key = ?`),
    setKv: db.prepare(`INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`),
  };

  const emptyState = { awaiting: null, last_greeting_at: null, handover_until: null, handover_reason: null };

  function toEnquiry(row) {
    if (!row) return null;
    return { ...row, details: row.details ? JSON.parse(row.details) : {} };
  }

  return {
    upsertCustomer(waId, name, at = new Date()) {
      const iso = at.toISOString();
      statements.upsertCustomer.run(waId, name ?? null, iso, iso);
    },

    customerName(waId) {
      return statements.getCustomer.get(waId)?.name ?? null;
    },

    // Returns false if this message ID was already saved (e.g. Meta resent a webhook).
    // sender: "customer", "assistant", "team", "florist" or "system". mediaId: a photo's WhatsApp media ID.
    saveMessage({ id, waId, direction, type, body, at = new Date(), sender = null, mediaId = null }) {
      const who = sender ?? (direction === "in" ? "customer" : "assistant");
      const result = statements.saveMessage.run(id, waId, direction, type, body ?? null, at.toISOString(), who, mediaId);
      return Number(result.changes) > 0;
    },

    // --- Inbox ---

    // One row per customer who has messaged within `since`: those waiting for a reply first.
    conversationList({ since, excludeWaId = "", limit = 100 }) {
      return statements.conversationList.all(excludeWaId, since.toISOString(), limit);
    },

    // A customer's most recent messages, oldest first.
    conversationMessages(waId, limit = 200) {
      return statements.conversationMessages.all(waId, limit).reverse();
    },

    latestEnquiryFor(waId) {
      return toEnquiry(statements.latestEnquiry.get(waId));
    },

    // When this person last messaged the shop (for the 24-hour window), or null.
    lastInboundAt(waId) {
      const at = statements.lastInboundAt.get(waId)?.at;
      return at ? new Date(at) : null;
    },

    getState(waId) {
      return { ...emptyState, ...(statements.getState.get(waId) ?? {}) };
    },

    // What we're waiting for from this customer, e.g. "postcode", or null.
    setAwaiting(waId, awaiting) {
      statements.setAwaiting.run(waId, awaiting ?? null);
    },

    markGreeted(waId, at = new Date()) {
      statements.setGreeted.run(waId, at.toISOString());
    },

    // Hand the conversation to the team: automatic replies pause until `until`.
    setHandover(waId, reason, until) {
      statements.setHandoverReason.run(waId, reason);
      statements.setHandoverUntil.run(waId, until.toISOString());
    },

    clearHandover(waId) {
      statements.setHandoverUntil.run(waId, null);
      statements.setHandoverReason.run(waId, null);
    },

    // Test mode: forget everything about this customer's conversation state.
    resetConversation(waId) {
      statements.resetConversation.run(waId);
    },

    recentMessages(limit = 20) {
      return statements.recentMessages.all(limit);
    },

    // Delete messages older than `days`. Returns how many were removed.
    deleteMessagesOlderThan(days, now = new Date()) {
      const cutoff = new Date(now.getTime() - days * DAY).toISOString();
      return Number(statements.deleteOldMessages.run(cutoff).changes);
    },

    // --- Enquiries ---

    // whileOpen: was the shop open when it arrived? (true, false, or null if unknown)
    createEnquiry({ waId, type, details = {}, at = new Date(), whileOpen = null }) {
      const open = whileOpen === null || whileOpen === undefined ? null : whileOpen ? 1 : 0;
      const result = statements.createEnquiry.run(waId, type, JSON.stringify(details), at.toISOString(), open);
      return Number(result.lastInsertRowid);
    },

    getEnquiry(id) {
      return toEnquiry(statements.getEnquiry.get(id));
    },

    // The customer's open enquiry from the last 24 hours, or a new one of `type`.
    getOrCreateOpenEnquiry(waId, type, at = new Date(), whileOpen = null) {
      const since = new Date(at.getTime() - DAY).toISOString();
      const existing = toEnquiry(statements.latestOpenEnquiry.get(waId, since));
      if (existing) return { enquiry: existing, created: false };
      const id = this.createEnquiry({ waId, type, at, whileOpen });
      return { enquiry: this.getEnquiry(id), created: true };
    },

    updateEnquiryDetails(id, details) {
      statements.updateDetails.run(JSON.stringify(details), id);
    },

    openEnquiries() {
      return statements.openEnquiries.all().map(toEnquiry);
    },

    // The florist has replied: all of this customer's open enquiries are answered.
    markAnswered(waId, at = new Date()) {
      statements.markAnswered.run(at.toISOString(), waId);
    },

    markNudged(id, at = new Date()) {
      statements.markNudged.run(at.toISOString(), id);
    },

    markWindowWarned(id, at = new Date()) {
      statements.markWindowWarned.run(at.toISOString(), id);
    },

    // --- Florist relay ---

    saveRelay(alertId, waId, enquiryId, at = new Date()) {
      statements.saveRelay.run(alertId, waId, enquiryId ?? null, at.toISOString());
    },

    findRelay(alertId) {
      return statements.findRelay.get(alertId) ?? null;
    },

    // --- Admin Console summary ---

    enquiriesSince(since) {
      return statements.enquiriesSince.all(since.toISOString()).map(toEnquiry);
    },

    // Messages received from customers since a date (the florist's own messages are excluded).
    countInboundSince(since, excludeWaId = "") {
      return Number(statements.countInboundSince.get(since.toISOString(), excludeWaId).n);
    },

    customersSince(since, excludeWaId = "") {
      return Number(statements.customersSince.get(since.toISOString(), excludeWaId).n);
    },

    // Removes everything stored about one customer (the inbox's "Delete conversation").
    deleteCustomer(waId) {
      for (const table of ["messages", "enquiries", "relay_messages", "conversation_state", "customers"]) {
        db.prepare(`DELETE FROM ${table} WHERE wa_id = ?`).run(waId);
      }
    },

    // Removes everything stored about customers whose number starts with `prefix`
    // (used to clear the made-up demo data). Returns how many customers were removed.
    deleteCustomersWithPrefix(prefix) {
      if (!/^\d{6,}$/.test(prefix)) throw new Error("Prefix must be at least 6 digits");
      const like = `${prefix}%`;
      const count = Number(db.prepare(`SELECT COUNT(*) AS n FROM customers WHERE wa_id LIKE ?`).get(like).n);
      for (const table of ["messages", "enquiries", "relay_messages", "conversation_state", "customers"]) {
        db.prepare(`DELETE FROM ${table} WHERE wa_id LIKE ?`).run(like);
      }
      return count;
    },

    // --- Small remembered values ---

    getKv(key) {
      return statements.getKv.get(key)?.value ?? null;
    },

    setKv(key, value) {
      statements.setKv.run(key, value === null || value === undefined ? null : String(value));
    },

    close() {
      db.close();
    },
  };
}
