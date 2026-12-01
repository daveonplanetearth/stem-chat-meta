// Storage for shops, their WhatsApp connections, and each shop's customers, messages,
// conversation state, enquiries and florist relay links, using Node's built-in SQLite.
// One file on disk (data/florist.db by default).
// openDatabase() gives the shop-level functions; database.forShop(id) gives the store the rest
// of the app uses, where every query is limited to that one shop.
// Swap for Postgres later without changing the rest of the code: keep the same function names.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrate } from "./migrations.js";
import { createPostStore } from "./posts-store.js";

const DAY = 24 * 60 * 60 * 1000;

// How the shop settings object (the shape settings.json had) maps to shop_settings columns.
// The shop name lives on the shop itself; anything not listed here is kept in the `extra` column.
const SETTINGS_FIELDS = [
  { key: "openingHours", column: "opening_hours", json: true },
  { key: "closedDays", column: "closed_days", json: true },
  { key: "greeting", column: "greeting" },
  { key: "neverSay", column: "never_say" },
  { key: "quietHoursAfterReply", column: "quiet_hours_after_reply", fallback: 24 },
  { key: "collectionAddress", column: "collection_address" },
  { key: "usualReplyTime", column: "usual_reply_time" },
  { key: "floristAlertPhone", column: "florist_alert_phone" },
];

function settingsToRow(settings) {
  const extra = { ...settings };
  delete extra.shopName;
  const values = SETTINGS_FIELDS.map(({ key, json, fallback = null }) => {
    const value = settings[key] ?? fallback;
    delete extra[key];
    return json && value !== null ? JSON.stringify(value) : value;
  });
  return { values, extra: JSON.stringify(extra) };
}

const normaliseEmail = (email) => String(email ?? "").trim().toLowerCase();

function rowToSettings(row) {
  const settings = { shopName: row.shop_name };
  for (const { key, column, json } of SETTINGS_FIELDS) {
    if (row[column] !== null) settings[key] = json ? JSON.parse(row[column]) : row[column];
  }
  return { ...settings, ...JSON.parse(row.extra ?? "{}") };
}

export function openDatabase(dbPath = "data/florist.db") {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);

  // Create or upgrade the tables (see migrations.js).
  migrate(db, { dbPath });

  // Update one field of a customer's conversation state, creating the row if needed.
  const setField = (column) =>
    db.prepare(`
      INSERT INTO conversation_state (shop_id, wa_id, ${column}) VALUES (?, ?, ?)
      ON CONFLICT (shop_id, wa_id) DO UPDATE SET ${column} = excluded.${column}
    `);

  // Every statement takes the shop ID as its first parameter.
  const statements = {
    upsertCustomer: db.prepare(`
      INSERT INTO customers (shop_id, wa_id, name, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (shop_id, wa_id) DO UPDATE SET name = COALESCE(excluded.name, customers.name), last_seen = excluded.last_seen
    `),
    getCustomer: db.prepare(`SELECT wa_id, name, channel, username FROM customers WHERE shop_id = ? AND wa_id = ?`),
    setCustomerProfile: db.prepare(`
      UPDATE customers SET channel = ?, username = COALESCE(?, username), name = COALESCE(?, name) WHERE shop_id = ? AND wa_id = ?
    `),
    ensureCustomer: db.prepare(
      `INSERT OR IGNORE INTO customers (shop_id, wa_id, name, first_seen, last_seen) VALUES (?, ?, NULL, ?, ?)`
    ),
    nameCustomer: db.prepare(`
      INSERT INTO customers (shop_id, wa_id, name, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (shop_id, wa_id) DO UPDATE SET name = excluded.name
    `),
    updateMessageBody: db.prepare(`UPDATE messages SET body = ? WHERE shop_id = ? AND id = ?`),
    saveMessage: db.prepare(`
      INSERT OR IGNORE INTO messages (shop_id, id, wa_id, direction, type, body, created_at, sender, media_id, origin)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    conversationMessages: db.prepare(`
      SELECT id, direction, type, body, created_at, sender, media_id, origin FROM messages
      WHERE shop_id = ? AND wa_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
    `),
    latestEnquiry: db.prepare(
      `SELECT * FROM enquiries WHERE shop_id = ? AND wa_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`
    ),
    conversationList: db.prepare(`
      SELECT * FROM (
        SELECT c.wa_id, c.name, c.channel, c.username,
          (SELECT MAX(created_at) FROM messages m WHERE m.shop_id = c.shop_id AND m.wa_id = c.wa_id) AS last_at,
          (SELECT MAX(created_at) FROM messages m WHERE m.shop_id = c.shop_id AND m.wa_id = c.wa_id AND m.direction = 'in') AS last_in,
          (SELECT body FROM messages m WHERE m.shop_id = c.shop_id AND m.wa_id = c.wa_id ORDER BY created_at DESC, rowid DESC LIMIT 1) AS last_body,
          (SELECT body FROM messages m WHERE m.shop_id = c.shop_id AND m.wa_id = c.wa_id AND m.direction = 'in' ORDER BY created_at DESC, rowid DESC LIMIT 1) AS last_in_body,
          (SELECT type FROM messages m WHERE m.shop_id = c.shop_id AND m.wa_id = c.wa_id AND m.direction = 'in' ORDER BY created_at DESC, rowid DESC LIMIT 1) AS last_in_type,
          (SELECT type FROM messages m WHERE m.shop_id = c.shop_id AND m.wa_id = c.wa_id ORDER BY created_at DESC, rowid DESC LIMIT 1) AS last_type,
          (SELECT COALESCE(sender, CASE direction WHEN 'in' THEN 'customer' ELSE 'assistant' END)
             FROM messages m WHERE m.shop_id = c.shop_id AND m.wa_id = c.wa_id ORDER BY created_at DESC, rowid DESC LIMIT 1) AS last_sender,
          (SELECT MIN(created_at) FROM enquiries e WHERE e.shop_id = c.shop_id AND e.wa_id = c.wa_id AND e.status = 'open') AS waiting_since,
          (SELECT type FROM enquiries e WHERE e.shop_id = c.shop_id AND e.wa_id = c.wa_id ORDER BY created_at DESC, id DESC LIMIT 1) AS latest_type,
          (SELECT json_extract(details, '$.title') FROM enquiries e WHERE e.shop_id = c.shop_id AND e.wa_id = c.wa_id ORDER BY created_at DESC, id DESC LIMIT 1) AS latest_title,
          (SELECT MIN(created_at) FROM messages m WHERE m.shop_id = c.shop_id AND m.wa_id = c.wa_id) AS first_at,
          EXISTS (SELECT 1 FROM messages m WHERE m.shop_id = c.shop_id AND m.wa_id = c.wa_id AND m.sender IN ('team', 'florist')) AS team_replied,
          -- Customer messages since the shop last read the conversation or replied (imported past chats don't count).
          (SELECT COUNT(*) FROM messages m WHERE m.shop_id = c.shop_id AND m.wa_id = c.wa_id AND m.direction = 'in' AND m.origin IS NULL
             AND m.created_at > MAX(COALESCE(s.read_at, ''), COALESCE((SELECT MAX(created_at) FROM messages t
               WHERE t.shop_id = c.shop_id AND t.wa_id = c.wa_id AND t.sender IN ('team', 'florist')), ''))) AS unread,
          s.handover_until, s.handover_reason
        FROM customers c LEFT JOIN conversation_state s ON s.shop_id = c.shop_id AND s.wa_id = c.wa_id
        WHERE c.shop_id = ? AND c.wa_id != ?
      ) WHERE last_at >= ?
      ORDER BY (waiting_since IS NULL), last_at DESC
      LIMIT ?
    `),
    hasMessage: db.prepare(`SELECT 1 FROM messages WHERE shop_id = ? AND id = ?`),
    lastInboundAt: db.prepare(
      `SELECT MAX(created_at) AS at FROM messages WHERE shop_id = ? AND wa_id = ? AND direction = 'in'`
    ),
    getState: db.prepare(`
      SELECT awaiting, last_greeting_at, handover_until, handover_reason
      FROM conversation_state WHERE shop_id = ? AND wa_id = ?
    `),
    setAwaiting: setField("awaiting"),
    setGreeted: setField("last_greeting_at"),
    setReadAt: setField("read_at"),
    setHandoverUntil: setField("handover_until"),
    setHandoverReason: setField("handover_reason"),
    resetConversation: db.prepare(`DELETE FROM conversation_state WHERE shop_id = ? AND wa_id = ?`),
    recentMessages: db.prepare(`
      SELECT m.created_at, m.direction, m.type, m.body, m.wa_id, c.name
      FROM messages m LEFT JOIN customers c ON c.shop_id = m.shop_id AND c.wa_id = m.wa_id
      WHERE m.shop_id = ?
      ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?
    `),
    deleteOldMessages: db.prepare(`DELETE FROM messages WHERE shop_id = ? AND created_at < ?`),
    savePhoto: db.prepare(`UPDATE messages SET media_id = ?, photo = ?, photo_type = ? WHERE shop_id = ? AND id = ?`),
    getPhoto: db.prepare(`SELECT photo, photo_type FROM messages WHERE shop_id = ? AND media_id = ? AND photo IS NOT NULL`),

    createEnquiry: db.prepare(
      `INSERT INTO enquiries (shop_id, wa_id, type, details, created_at, arrived_while_open) VALUES (?, ?, ?, ?, ?, ?)`
    ),
    getEnquiry: db.prepare(`SELECT * FROM enquiries WHERE shop_id = ? AND id = ?`),
    latestOpenEnquiry: db.prepare(`
      SELECT * FROM enquiries WHERE shop_id = ? AND wa_id = ? AND status = 'open' AND created_at >= ?
      ORDER BY created_at DESC, id DESC LIMIT 1
    `),
    openEnquiries: db.prepare(`
      SELECT e.*, c.name FROM enquiries e LEFT JOIN customers c ON c.shop_id = e.shop_id AND c.wa_id = e.wa_id
      WHERE e.shop_id = ? AND e.status = 'open' ORDER BY e.created_at, e.id
    `),
    markAnswered: db.prepare(`
      UPDATE enquiries SET status = 'answered', answered_at = ? WHERE shop_id = ? AND wa_id = ? AND status = 'open'
    `),
    markNudged: db.prepare(`UPDATE enquiries SET last_nudged_at = ? WHERE shop_id = ? AND id = ?`),
    markWindowWarned: db.prepare(`UPDATE enquiries SET window_warned_at = ? WHERE shop_id = ? AND id = ?`),
    updateDetails: db.prepare(`UPDATE enquiries SET details = ? WHERE shop_id = ? AND id = ?`),

    saveRelay: db.prepare(`
      INSERT OR REPLACE INTO relay_messages (shop_id, alert_id, wa_id, enquiry_id, created_at) VALUES (?, ?, ?, ?, ?)
    `),
    findRelay: db.prepare(`SELECT * FROM relay_messages WHERE shop_id = ? AND alert_id = ?`),

    enquiriesSince: db.prepare(`
      SELECT e.*, c.name FROM enquiries e LEFT JOIN customers c ON c.shop_id = e.shop_id AND c.wa_id = e.wa_id
      WHERE e.shop_id = ? AND e.created_at >= ? ORDER BY e.created_at DESC, e.id DESC
    `),
    countInboundSince: db.prepare(`
      SELECT COUNT(*) AS n FROM messages WHERE shop_id = ? AND direction = 'in' AND created_at >= ? AND wa_id != ?
    `),
    customersSince: db.prepare(`
      SELECT COUNT(DISTINCT wa_id) AS n FROM messages WHERE shop_id = ? AND direction = 'in' AND created_at >= ? AND wa_id != ?
    `),

    getKv: db.prepare(`SELECT value FROM kv WHERE shop_id = ? AND key = ?`),
    setKv: db.prepare(`
      INSERT INTO kv (shop_id, key, value) VALUES (?, ?, ?)
      ON CONFLICT (shop_id, key) DO UPDATE SET value = excluded.value
    `),

    getSettings: db.prepare(`
      SELECT s.*, shops.name AS shop_name FROM shop_settings s JOIN shops ON shops.id = s.shop_id WHERE s.shop_id = ?
    `),
    saveSettings: db.prepare(`
      INSERT INTO shop_settings (shop_id, ${SETTINGS_FIELDS.map((f) => f.column).join(", ")}, extra, updated_at)
      VALUES (?, ${SETTINGS_FIELDS.map(() => "?").join(", ")}, ?, ?)
      ON CONFLICT (shop_id) DO UPDATE SET
        ${SETTINGS_FIELDS.map((f) => `${f.column} = excluded.${f.column}`).join(", ")},
        extra = excluded.extra, updated_at = excluded.updated_at
    `),
    renameShop: db.prepare(`UPDATE shops SET name = ? WHERE id = ?`),

    // --- Shops and connections ---
    createShop: db.prepare(`INSERT INTO shops (name, status, approved_at, timezone, created_at) VALUES (?, ?, ?, ?, ?)`),
    getShop: db.prepare(`SELECT * FROM shops WHERE id = ?`),
    listShops: db.prepare(`SELECT * FROM shops ORDER BY id`),
    saveConnection: db.prepare(`
      INSERT INTO whatsapp_connections
        (shop_id, waba_id, phone_number_id, display_number, verified_name, token_encrypted, key_id, connected_at, deadline_at,
         flow_ids, template_names)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    activeConnection: db.prepare(`SELECT * FROM whatsapp_connections WHERE shop_id = ? AND status = 'active'`),
    earlierConnection: db.prepare(
      `SELECT id FROM whatsapp_connections WHERE phone_number_id = ? AND status = 'disconnected' AND connected_at < ? LIMIT 1`
    ),
    saveInstagramConnection: db.prepare(`
      INSERT INTO instagram_connections
        (shop_id, ig_user_id, username, name, profile_picture_url, token_encrypted, key_id, token_expires_at, token_refreshed_at, connected_at,
         client_business_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    activeInstagram: db.prepare(`SELECT * FROM instagram_connections WHERE shop_id = ? AND status = 'active'`),
    instagramForAccount: db.prepare(`SELECT * FROM instagram_connections WHERE ig_user_id = ? AND status = 'active'`),
    activeInstagrams: db.prepare(`SELECT * FROM instagram_connections WHERE status = 'active' ORDER BY id`),
    setInstagramToken: db.prepare(`
      UPDATE instagram_connections SET token_encrypted = ?, key_id = ?, token_expires_at = ?, token_refreshed_at = ?
      WHERE shop_id = ? AND status = 'active'
    `),
    setInstagramProblem: db.prepare(`
      UPDATE instagram_connections SET health = ?, problem = ?, problem_at = ? WHERE shop_id = ? AND status = 'active'
    `),
    setInstagramPermissions: db.prepare(`UPDATE instagram_connections SET permissions = ? WHERE shop_id = ? AND status = 'active'`),
    touchInstagramWebhook: db.prepare(`UPDATE instagram_connections SET last_webhook_at = ? WHERE ig_user_id = ? AND status = 'active'`),
    disconnectInstagram: db.prepare(`
      UPDATE instagram_connections SET status = 'disconnected', disconnected_at = ?, token_encrypted = NULL, key_id = NULL
      WHERE shop_id = ? AND status = 'active'
    `),
    connectionForNumber: db.prepare(
      `SELECT * FROM whatsapp_connections WHERE phone_number_id = ? AND status = 'active'`
    ),
    disconnect: db.prepare(`
      UPDATE whatsapp_connections SET status = 'disconnected', disconnected_at = ?, token_encrypted = NULL, key_id = NULL
      WHERE shop_id = ? AND status = 'active'
    `),
    setShopStatus: db.prepare(`UPDATE shops SET status = ? WHERE id = ?`),

    // --- People, invitations, sign-in links and sessions ---
    createUser: db.prepare(`INSERT INTO users (shop_id, email, name, role, created_at) VALUES (?, ?, ?, ?, ?)`),
    getUser: db.prepare(`SELECT * FROM users WHERE id = ?`),
    userByEmail: db.prepare(`SELECT * FROM users WHERE email = ?`),
    usersForShop: db.prepare(`SELECT * FROM users WHERE shop_id = ? ORDER BY id`),
    setUserName: db.prepare(`UPDATE users SET name = ? WHERE id = ?`),
    setTotpSecret: db.prepare(`
      UPDATE users SET totp_secret_encrypted = ?, totp_key_id = ?, totp_enabled_at = NULL, totp_last_step = NULL WHERE id = ?
    `),
    enableTotp: db.prepare(`UPDATE users SET totp_enabled_at = ?, totp_last_step = ? WHERE id = ? AND totp_secret_encrypted IS NOT NULL`),
    setTotpLastStep: db.prepare(`UPDATE users SET totp_last_step = ? WHERE id = ?`),
    touchSignIn: db.prepare(`UPDATE users SET last_sign_in_at = ? WHERE id = ?`),

    createInvite: db.prepare(
      `INSERT INTO invites (shop_id, email, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`
    ),
    getInvite: db.prepare(`SELECT * FROM invites WHERE id = ?`),
    invitesForShop: db.prepare(`SELECT * FROM invites WHERE shop_id = ? ORDER BY id DESC`),
    revokeInvite: db.prepare(`UPDATE invites SET revoked_at = ? WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL`),
    acceptInvite: db.prepare(`UPDATE invites SET accepted_at = ? WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL`),
    extendInvite: db.prepare(`UPDATE invites SET expires_at = ? WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL`),

    saveLoginToken: db.prepare(`
      INSERT INTO login_tokens (token_hash, purpose, user_id, invite_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)
    `),
    findLoginToken: db.prepare(`SELECT * FROM login_tokens WHERE token_hash = ?`),
    useLoginToken: db.prepare(
      `UPDATE login_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`
    ),
    retireUserTokens: db.prepare(`UPDATE login_tokens SET used_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL`),
    retireInviteTokens: db.prepare(`UPDATE login_tokens SET used_at = ? WHERE invite_id = ? AND used_at IS NULL`),

    createSession: db.prepare(
      `INSERT INTO sessions (id_hash, user_id, created_at, expires_at, last_seen_at, review_link_id) VALUES (?, ?, ?, ?, ?, ?)`
    ),
    getSession: db.prepare(`SELECT * FROM sessions WHERE id_hash = ? AND expires_at > ?`),
    touchSession: db.prepare(`UPDATE sessions SET expires_at = ?, last_seen_at = ? WHERE id_hash = ?`),
    markSecondFactor: db.prepare(`UPDATE sessions SET second_factor_at = ? WHERE id_hash = ?`),
    setActingShop: db.prepare(`UPDATE sessions SET acting_shop_id = ? WHERE id_hash = ?`),
    deleteSession: db.prepare(`DELETE FROM sessions WHERE id_hash = ?`),
    deleteUserSessions: db.prepare(`DELETE FROM sessions WHERE user_id = ?`),
    deleteExpiredSessions: db.prepare(`DELETE FROM sessions WHERE expires_at <= ?`),
    deleteReviewLinkSessions: db.prepare(`DELETE FROM sessions WHERE review_link_id = ?`),

    createReviewLink: db.prepare(
      `INSERT INTO review_links (token_hash, user_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`
    ),
    getReviewLink: db.prepare(`SELECT * FROM review_links WHERE id = ?`),
    findReviewLink: db.prepare(`SELECT * FROM review_links WHERE token_hash = ?`),
    useReviewLink: db.prepare(
      `UPDATE review_links SET uses = uses + 1, last_used_at = ? WHERE id = ? AND revoked_at IS NULL AND expires_at > ?`
    ),
    revokeReviewLink: db.prepare(`UPDATE review_links SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`),
    listReviewLinks: db.prepare(`
      SELECT review_links.*, users.shop_id AS shop_id, shops.name AS shop_name
      FROM review_links JOIN users ON users.id = review_links.user_id LEFT JOIN shops ON shops.id = users.shop_id
      ORDER BY review_links.id DESC LIMIT ?`),

    recordAcceptance: db.prepare(
      `INSERT OR IGNORE INTO acceptances (user_id, terms_version, accepted_at) VALUES (?, ?, ?)`
    ),
    hasAccepted: db.prepare(`SELECT 1 AS yes FROM acceptances WHERE user_id = ? AND terms_version = ?`),

    // --- Connecting WhatsApp ---
    createAttempt: db.prepare(
      `INSERT INTO connect_attempts (id_hash, shop_id, user_id, previous_status, created_at) VALUES (?, ?, ?, ?, ?)`
    ),
    getAttempt: db.prepare(`SELECT * FROM connect_attempts WHERE id_hash = ?`),
    latestAttempt: db.prepare(`SELECT * FROM connect_attempts WHERE shop_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`),
    useAttempt: db.prepare(`
      UPDATE connect_attempts SET used_at = ?, status = ?, waba_id = ?, session_event = ?
      WHERE id_hash = ? AND status = 'started' AND used_at IS NULL AND created_at > ?
    `),
    finishAttempt: db.prepare(`
      UPDATE connect_attempts SET status = ?, finished_at = ?, error = ?, token_encrypted = NULL, key_id = NULL,
        code_encrypted = NULL, code_key_id = NULL WHERE id_hash = ?
    `),
    setAttemptToken: db.prepare(`UPDATE connect_attempts SET token_encrypted = ?, key_id = ? WHERE id_hash = ?`),
    setAttemptCode: db.prepare(`UPDATE connect_attempts SET code_encrypted = ?, code_key_id = ? WHERE id_hash = ?`),
    addSetupStep: db.prepare(`
      INSERT INTO setup_steps (attempt_id_hash, shop_id, position, step, next_run_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
    `),
    dueStep: db.prepare(`
      SELECT * FROM setup_steps WHERE status = 'pending' AND next_run_at IS NOT NULL AND next_run_at <= ?
      ORDER BY next_run_at, position LIMIT 1
    `),
    claimStep: db.prepare(`UPDATE setup_steps SET status = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'pending'`),
    getStep: db.prepare(`SELECT * FROM setup_steps WHERE id = ?`),
    completeStep: db.prepare(`
      UPDATE setup_steps SET status = 'done', meta_request_id = ?, result = ?, error = NULL, next_run_at = NULL, updated_at = ? WHERE id = ?
    `),
    startNextStep: db.prepare(`
      UPDATE setup_steps SET next_run_at = ? WHERE attempt_id_hash = ? AND position = ? AND status = 'pending'
    `),
    retryStep: db.prepare(`
      UPDATE setup_steps SET status = 'pending', next_run_at = ?, error = ?, meta_request_id = ?, updated_at = ? WHERE id = ?
    `),
    failStep: db.prepare(`
      UPDATE setup_steps SET status = 'failed', next_run_at = NULL, error = ?, meta_request_id = ?, updated_at = ? WHERE id = ?
    `),
    stepsForAttempt: db.prepare(`SELECT * FROM setup_steps WHERE attempt_id_hash = ? ORDER BY position`),
    recoverRunningSteps: db.prepare(`UPDATE setup_steps SET status = 'pending', next_run_at = ?, updated_at = ? WHERE status = 'running'`),
    connectionForWaba: db.prepare(`SELECT * FROM whatsapp_connections WHERE waba_id = ? AND status = 'active'`),
    setConnectionDeadline: db.prepare(`UPDATE whatsapp_connections SET deadline_at = ? WHERE shop_id = ? AND status = 'active'`),
    setConnectionProblem: db.prepare(`
      UPDATE whatsapp_connections SET health = ?, problem = ?, problem_at = ?, status_before_problem = ?
      WHERE shop_id = ? AND status = 'active'
    `),
    setTemplateStatus: db.prepare(`UPDATE whatsapp_connections SET template_status = ? WHERE shop_id = ? AND status = 'active'`),
    setConnectionSetup: db.prepare(`
      UPDATE whatsapp_connections SET flow_ids = ?, template_names = ? WHERE shop_id = ? AND status = 'active'
    `),

    audit: db.prepare(`INSERT INTO audit_log (at, user_id, shop_id, action, detail) VALUES (?, ?, ?, ?, ?)`),
    auditLog: db.prepare(`SELECT * FROM audit_log ORDER BY id DESC LIMIT ?`),
    shopEvent: db.prepare(`INSERT INTO shop_events (shop_id, event, at) VALUES (?, ?, ?)`),
    shopEvents: db.prepare(`SELECT event, at FROM shop_events WHERE shop_id = ? ORDER BY at, id`),
  };

  const emptyState = { awaiting: null, last_greeting_at: null, handover_until: null, handover_reason: null };

  function toEnquiry(row) {
    if (!row) return null;
    return { ...row, details: row.details ? JSON.parse(row.details) : {} };
  }

  function toConnection(row) {
    if (!row) return null;
    return {
      ...row,
      flowIds: JSON.parse(row.flow_ids ?? "{}"),
      templateNames: JSON.parse(row.template_names ?? "{}"),
      templateStatus: JSON.parse(row.template_status ?? "{}"),
    };
  }

  // Posts with comment keywords (posts-store.js).
  const postStore = createPostStore(db);

  // The store for one shop. Every function only sees and changes that shop's rows.
  function forShop(shopId) {
    if (!statements.getShop.get(shopId)) throw new Error(`No shop with id ${shopId}`);

    return {
      shopId,
      posts: postStore.forShop(shopId),

      upsertCustomer(waId, name, at = new Date()) {
        const iso = at.toISOString();
        statements.upsertCustomer.run(shopId, waId, name ?? null, iso, iso);
      },

      // Whether a message with this ID is saved (instagram-check).
      hasMessage(id) {
        return Boolean(statements.hasMessage.get(shopId, String(id)));
      },

      updateMessageBody(id, body) {
        statements.updateMessageBody.run(body, shopId, id);
      },

      customerName(waId) {
        return statements.getCustomer.get(shopId, waId)?.name ?? null;
      },

      // { name, channel, username } for a known customer, or null.
      customerProfile(waId) {
        const row = statements.getCustomer.get(shopId, waId);
        return row ? { name: row.name ?? null, channel: row.channel ?? "whatsapp", username: row.username ?? null } : null;
      },

      // An Instagram customer's channel, handle and display name (the customer must exist).
      setCustomerProfile(waId, { channel = "whatsapp", username = null, name = null } = {}) {
        statements.setCustomerProfile.run(channel, username, name, shopId, waId);
      },

      // Makes sure the customer exists (for imported history), without changing anything about them.
      ensureCustomer(waId, at = new Date()) {
        statements.ensureCustomer.run(shopId, waId, at.toISOString(), at.toISOString());
      },

      // Sets a customer's name from the shop's contacts, without changing when they were last seen.
      nameCustomer(waId, name, at = new Date()) {
        statements.nameCustomer.run(shopId, waId, name, at.toISOString(), at.toISOString());
      },

      // Returns false if this message ID was already saved (e.g. Meta resent a webhook).
      // sender: "customer", "assistant", "team", "florist" or "system". mediaId: a photo's WhatsApp media ID.
      // origin: null through Stem Chat, "app" from the WhatsApp Business app, "history" when imported.
      saveMessage({ id, waId, direction, type, body, at = new Date(), sender = null, mediaId = null, origin = null }) {
        const who = sender ?? (direction === "in" ? "customer" : "assistant");
        const result = statements.saveMessage.run(
          shopId, id, waId, direction, type, body ?? null, at.toISOString(), who, mediaId, origin
        );
        return Number(result.changes) > 0;
      },

      // A copy of a customer's Instagram photo, kept with its message (instagram.js keepPhoto).
      // Returns false if there's no such message.
      savePhoto(messageId, { bytes, mimeType }) {
        const mediaId = `igphoto-${crypto.createHash("sha256").update(`${shopId}:${messageId}`).digest("hex").slice(0, 32)}`;
        return Number(statements.savePhoto.run(mediaId, bytes, mimeType, shopId, messageId).changes) > 0;
      },

      // A kept photo by the name the inbox shows it by: { bytes, mimeType }, or null.
      photo(mediaId) {
        if (!String(mediaId).startsWith("igphoto-")) return null;
        const row = statements.getPhoto.get(shopId, String(mediaId));
        return row ? { bytes: Buffer.from(row.photo), mimeType: row.photo_type } : null;
      },

      // --- Inbox ---

      // One row per customer who has messaged within `since`: those waiting for a reply first.
      conversationList({ since, excludeWaId = "", limit = 100 }) {
        return statements.conversationList.all(shopId, excludeWaId, since.toISOString(), limit);
      },

      // A customer's most recent messages, oldest first.
      conversationMessages(waId, limit = 200) {
        return statements.conversationMessages.all(shopId, waId, limit).reverse();
      },

      latestEnquiryFor(waId) {
        return toEnquiry(statements.latestEnquiry.get(shopId, waId));
      },

      // When this person last messaged the shop (for the 24-hour window), or null.
      lastInboundAt(waId) {
        const at = statements.lastInboundAt.get(shopId, waId)?.at;
        return at ? new Date(at) : null;
      },

      getState(waId) {
        return { ...emptyState, ...(statements.getState.get(shopId, waId) ?? {}) };
      },

      // What we're waiting for from this customer, e.g. "postcode", or null.
      setAwaiting(waId, awaiting) {
        statements.setAwaiting.run(shopId, waId, awaiting ?? null);
      },

      // Someone from the shop has the conversation open in the inbox: its messages so far are read.
      markRead(waId, at = new Date()) {
        statements.setReadAt.run(shopId, waId, at.toISOString());
      },

      markGreeted(waId, at = new Date()) {
        statements.setGreeted.run(shopId, waId, at.toISOString());
      },

      // Hand the conversation to the team: automatic replies pause until `until`.
      setHandover(waId, reason, until) {
        statements.setHandoverReason.run(shopId, waId, reason);
        statements.setHandoverUntil.run(shopId, waId, until.toISOString());
      },

      clearHandover(waId) {
        statements.setHandoverUntil.run(shopId, waId, null);
        statements.setHandoverReason.run(shopId, waId, null);
      },

      // Test mode: forget everything about this customer's conversation state.
      resetConversation(waId) {
        statements.resetConversation.run(shopId, waId);
      },

      recentMessages(limit = 20) {
        return statements.recentMessages.all(shopId, limit);
      },

      // Delete messages older than `days`. Returns how many were removed.
      deleteMessagesOlderThan(days, now = new Date()) {
        const cutoff = new Date(now.getTime() - days * DAY).toISOString();
        return Number(statements.deleteOldMessages.run(shopId, cutoff).changes);
      },

      // --- Enquiries ---

      // whileOpen: was the shop open when it arrived? (true, false, or null if unknown)
      createEnquiry({ waId, type, details = {}, at = new Date(), whileOpen = null }) {
        const open = whileOpen === null || whileOpen === undefined ? null : whileOpen ? 1 : 0;
        const result = statements.createEnquiry.run(shopId, waId, type, JSON.stringify(details), at.toISOString(), open);
        return Number(result.lastInsertRowid);
      },

      getEnquiry(id) {
        return toEnquiry(statements.getEnquiry.get(shopId, id));
      },

      // The customer's open enquiry from the last 24 hours, or a new one of `type`.
      getOrCreateOpenEnquiry(waId, type, at = new Date(), whileOpen = null) {
        const since = new Date(at.getTime() - DAY).toISOString();
        const existing = toEnquiry(statements.latestOpenEnquiry.get(shopId, waId, since));
        if (existing) return { enquiry: existing, created: false };
        const id = this.createEnquiry({ waId, type, at, whileOpen });
        return { enquiry: this.getEnquiry(id), created: true };
      },

      updateEnquiryDetails(id, details) {
        statements.updateDetails.run(JSON.stringify(details), shopId, id);
      },

      openEnquiries() {
        return statements.openEnquiries.all(shopId).map(toEnquiry);
      },

      // The florist has replied: all of this customer's open enquiries are answered.
      markAnswered(waId, at = new Date()) {
        statements.markAnswered.run(at.toISOString(), shopId, waId);
      },

      markNudged(id, at = new Date()) {
        statements.markNudged.run(at.toISOString(), shopId, id);
      },

      markWindowWarned(id, at = new Date()) {
        statements.markWindowWarned.run(at.toISOString(), shopId, id);
      },

      // --- Florist relay ---

      saveRelay(alertId, waId, enquiryId, at = new Date()) {
        statements.saveRelay.run(shopId, alertId, waId, enquiryId ?? null, at.toISOString());
      },

      findRelay(alertId) {
        return statements.findRelay.get(shopId, alertId) ?? null;
      },

      // --- Admin Console summary ---

      enquiriesSince(since) {
        return statements.enquiriesSince.all(shopId, since.toISOString()).map(toEnquiry);
      },

      // Messages received from customers since a date (the florist's own messages are excluded).
      countInboundSince(since, excludeWaId = "") {
        return Number(statements.countInboundSince.get(shopId, since.toISOString(), excludeWaId).n);
      },

      customersSince(since, excludeWaId = "") {
        return Number(statements.customersSince.get(shopId, since.toISOString(), excludeWaId).n);
      },

      // Removes everything stored about one customer (the inbox's "Delete conversation").
      deleteCustomer(waId) {
        for (const table of ["messages", "enquiries", "relay_messages", "conversation_state", "customers"]) {
          db.prepare(`DELETE FROM ${table} WHERE shop_id = ? AND wa_id = ?`).run(shopId, waId);
        }
      },

      // Removes everything stored about customers whose number starts with `prefix`
      // (used to clear the made-up demo data). Returns how many customers were removed.
      deleteCustomersWithPrefix(prefix) {
        if (!/^\d{6,}$/.test(prefix)) throw new Error("Prefix must be at least 6 digits");
        const like = `${prefix}%`;
        const count = Number(
          db.prepare(`SELECT COUNT(*) AS n FROM customers WHERE shop_id = ? AND wa_id LIKE ?`).get(shopId, like).n
        );
        for (const table of ["messages", "enquiries", "relay_messages", "conversation_state", "customers"]) {
          db.prepare(`DELETE FROM ${table} WHERE shop_id = ? AND wa_id LIKE ?`).run(shopId, like);
        }
        return count;
      },

      // --- Shop settings ---

      // The shop's settings in the shape settings.json had (shopName, openingHours, ...), or null if none yet.
      getSettings() {
        const row = statements.getSettings.get(shopId);
        return row ? rowToSettings(row) : null;
      },

      // Saves the whole settings object; shopName renames the shop.
      saveSettings(settings, at = new Date()) {
        const { values, extra } = settingsToRow(settings);
        db.exec("BEGIN");
        try {
          statements.saveSettings.run(shopId, ...values, extra, at.toISOString());
          if (settings.shopName) statements.renameShop.run(settings.shopName, shopId);
          db.exec("COMMIT");
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      },

      // --- Small remembered values ---

      getKv(key) {
        return statements.getKv.get(shopId, key)?.value ?? null;
      },

      setKv(key, value) {
        statements.setKv.run(shopId, key, value === null || value === undefined ? null : String(value));
      },

      close() {
        db.close();
      },
    };
  }

  return {
    forShop,
    posts: postStore,

    // Runs fn inside one transaction: all of its changes are kept, or none are.
    transaction(fn) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },

    // --- Shops ---

    // status: invited, signed_up, details_done, connecting, connected, live or disconnected.
    createShop({ name, status = "invited", approvedAt = null, timezone = "Europe/London", at = new Date() }) {
      const result = statements.createShop.run(name, status, approvedAt?.toISOString() ?? null, timezone, at.toISOString());
      return Number(result.lastInsertRowid);
    },

    getShop(id) {
      return statements.getShop.get(id) ?? null;
    },

    listShops() {
      return statements.listShops.all();
    },

    // The first shop, created if there are none yet. Until webhooks are routed by shop,
    // the server, demo data and message viewer all run as this one shop.
    firstShopId(name = "Demo shop", at = new Date()) {
      const [first] = this.listShops();
      return first ? first.id : this.createShop({ name, status: "live", approvedAt: at, at });
    },

    // --- WhatsApp connections ---

    // tokenEncrypted and keyId come from encryptToken (tokens.js); the store never sees the token itself.
    // Throws if the shop already has an active connection, or the number is active for another shop.
    // flowIds: { wedding, funeral }; templateNames: { floristAlert, customerFollowUp }.
    saveConnection({
      shopId, wabaId, phoneNumberId, displayNumber = null, verifiedName = null, tokenEncrypted, keyId,
      at = new Date(), deadlineAt = null, flowIds = {}, templateNames = {},
    }) {
      const result = statements.saveConnection.run(
        shopId, wabaId, phoneNumberId, displayNumber, verifiedName, tokenEncrypted, keyId,
        at.toISOString(), deadlineAt?.toISOString() ?? null, JSON.stringify(flowIds), JSON.stringify(templateNames)
      );
      return Number(result.lastInsertRowid);
    },

    // Was this number connected to Stem Chat before (and since disconnected)? Then Meta has already
    // sent its contacts and past chats once.
    wasConnectedBefore(phoneNumberId, before) {
      return Boolean(statements.earlierConnection.get(phoneNumberId, before));
    },

    // The shop's active connection, with flowIds and templateNames read back as objects, or null.
    activeConnection(shopId) {
      return toConnection(statements.activeConnection.get(shopId));
    },

    // Which shop an incoming webhook is for, from the phone number ID Meta sends.
    connectionForNumber(phoneNumberId) {
      return toConnection(statements.connectionForNumber.get(phoneNumberId));
    },

    // Marks the shop's connection disconnected and deletes its token.
    disconnect(shopId, at = new Date()) {
      return Number(statements.disconnect.run(at.toISOString(), shopId).changes) > 0;
    },

    // --- Instagram connections (instagram.js, instagram-connect.js) ---

    // Throws if the shop already has an active Instagram account, or the account is active for another shop.
    saveInstagramConnection({
      shopId, igUserId, username = null, name = null, profilePictureUrl = null, tokenEncrypted, keyId,
      tokenExpiresAt = null, clientBusinessId = null, at = new Date(),
    }) {
      const result = statements.saveInstagramConnection.run(
        shopId, String(igUserId), username, name, profilePictureUrl, tokenEncrypted, keyId,
        tokenExpiresAt?.toISOString() ?? null, at.toISOString(), at.toISOString(), clientBusinessId
      );
      return Number(result.lastInsertRowid);
    },

    activeInstagram(shopId) {
      return statements.activeInstagram.get(shopId) ?? null;
    },

    // Which shop an Instagram webhook is for, from the account ID Meta sends.
    instagramForAccount(igUserId) {
      return statements.instagramForAccount.get(String(igUserId)) ?? null;
    },

    activeInstagrams() {
      return statements.activeInstagrams.all();
    },

    setInstagramToken(shopId, { tokenEncrypted, keyId, expiresAt = null, at = new Date() }) {
      statements.setInstagramToken.run(tokenEncrypted, keyId, expiresAt?.toISOString() ?? null, at.toISOString(), shopId);
    },

    // health "red" stops sending until the account is reconnected; problem says why.
    setInstagramProblem(shopId, { health = "red", problem = null, at = new Date() } = {}) {
      statements.setInstagramProblem.run(health, problem, problem ? at.toISOString() : null, shopId);
    },

    // What the shop's Instagram token was granted (from Meta's debug_token): a list of permission names.
    setInstagramPermissions(shopId, permissions) {
      statements.setInstagramPermissions.run(permissions ? permissions.join(",") : null, shopId);
    },

    touchInstagramWebhook(igUserId, at = new Date()) {
      statements.touchInstagramWebhook.run(at.toISOString(), String(igUserId));
    },

    disconnectInstagram(shopId, at = new Date()) {
      return Number(statements.disconnectInstagram.run(at.toISOString(), shopId).changes) > 0;
    },

    setShopStatus(shopId, status) {
      statements.setShopStatus.run(status, shopId);
    },

    // --- People ---

    // role: owner, staff or super_admin (who has no shop). Emails are matched in lower case.
    createUser({ shopId = null, email, name = null, role, at = new Date() }) {
      const result = statements.createUser.run(shopId, normaliseEmail(email), name, role, at.toISOString());
      return Number(result.lastInsertRowid);
    },

    getUser(id) {
      return statements.getUser.get(id) ?? null;
    },

    userByEmail(email) {
      return statements.userByEmail.get(normaliseEmail(email)) ?? null;
    },

    usersForShop(shopId) {
      return statements.usersForShop.all(shopId);
    },

    setUserName(userId, name) {
      statements.setUserName.run(name, userId);
    },

    // Stores a new authenticator secret (from encryptToken in tokens.js), not yet switched on.
    // Passing nothing removes it.
    setTotpSecret(userId, { secretEncrypted = null, keyId = null } = {}) {
      statements.setTotpSecret.run(secretEncrypted, keyId, userId);
    },

    // Switches the authenticator on, once the person has typed a code from it. step: the code's step.
    enableTotp(userId, step, at = new Date()) {
      statements.enableTotp.run(at.toISOString(), step, userId);
    },

    // The step of the last code used, so it can't be used again.
    setTotpLastStep(userId, step) {
      statements.setTotpLastStep.run(step, userId);
    },

    touchSignIn(userId, at = new Date()) {
      statements.touchSignIn.run(at.toISOString(), userId);
    },

    // --- Invitations ---

    createInvite({ shopId, email, createdBy = null, expiresAt, at = new Date() }) {
      const result = statements.createInvite.run(
        shopId, normaliseEmail(email), createdBy, at.toISOString(), expiresAt.toISOString()
      );
      return Number(result.lastInsertRowid);
    },

    getInvite(id) {
      return statements.getInvite.get(id) ?? null;
    },

    invitesForShop(shopId) {
      return statements.invitesForShop.all(shopId);
    },

    // Revoking also cancels the invitation's links. Returns false if it was already used or revoked.
    revokeInvite(id, at = new Date()) {
      const changed = Number(statements.revokeInvite.run(at.toISOString(), id).changes) > 0;
      if (changed) statements.retireInviteTokens.run(at.toISOString(), id);
      return changed;
    },

    acceptInvite(id, at = new Date()) {
      return Number(statements.acceptInvite.run(at.toISOString(), id).changes) > 0;
    },

    // Gives an unused invitation a new expiry (when David resends it). Returns false if it's used or revoked.
    extendInvite(id, expiresAt) {
      return Number(statements.extendInvite.run(expiresAt.toISOString(), id).changes) > 0;
    },

    // --- Emailed links (only hashes are stored; see auth.js) ---

    // A new sign-in link replaces the person's older ones; a new invitation link replaces the invitation's.
    saveLoginToken({ tokenHash, purpose, userId = null, inviteId = null, expiresAt, at = new Date() }) {
      const iso = at.toISOString();
      if (purpose === "sign_in") statements.retireUserTokens.run(iso, userId, "sign_in");
      if (purpose === "invite") statements.retireInviteTokens.run(iso, inviteId);
      statements.saveLoginToken.run(tokenHash, purpose, userId, inviteId, iso, expiresAt.toISOString());
    },

    // The link, if it's unused and hasn't expired, without using it up (to show a page first).
    peekLoginToken(tokenHash, at = new Date()) {
      const token = statements.findLoginToken.get(tokenHash);
      return token && !token.used_at && token.expires_at > at.toISOString() ? token : null;
    },

    // Marks the link used and returns it, or null if it's unknown, used or expired. Works once, even if
    // two requests arrive together.
    useLoginToken(tokenHash, at = new Date()) {
      const used = Number(statements.useLoginToken.run(at.toISOString(), tokenHash, at.toISOString()).changes) > 0;
      return used ? statements.findLoginToken.get(tokenHash) : null;
    },

    // --- Sessions (only hashes of session IDs are stored; see auth.js) ---

    // reviewLinkId: the reviewer link the session came from (see auth.js), or null.
    createSession({ idHash, userId, expiresAt, reviewLinkId = null, at = new Date() }) {
      statements.createSession.run(idHash, userId, at.toISOString(), expiresAt.toISOString(), at.toISOString(), reviewLinkId);
    },

    // The session, if it exists and hasn't expired, with its user as `user`.
    getSession(idHash, at = new Date()) {
      const session = statements.getSession.get(idHash, at.toISOString());
      if (!session) return null;
      return { ...session, user: statements.getUser.get(session.user_id) };
    },

    touchSession(idHash, expiresAt, at = new Date()) {
      statements.touchSession.run(expiresAt.toISOString(), at.toISOString(), idHash);
    },

    markSecondFactor(idHash, at = new Date()) {
      statements.markSecondFactor.run(at.toISOString(), idHash);
    },

    setActingShop(idHash, shopId) {
      statements.setActingShop.run(shopId, idHash);
    },

    deleteSession(idHash) {
      statements.deleteSession.run(idHash);
    },

    // "Sign out everywhere", and when someone's access is removed.
    deleteUserSessions(userId) {
      return Number(statements.deleteUserSessions.run(userId).changes);
    },

    deleteExpiredSessions(at = new Date()) {
      return Number(statements.deleteExpiredSessions.run(at.toISOString()).changes);
    },

    // --- Reviewer links for Meta's App Review (only hashes of the links are stored; see auth.js) ---

    createReviewLink({ tokenHash, userId, createdBy = null, expiresAt, at = new Date() }) {
      return Number(statements.createReviewLink.run(tokenHash, userId, createdBy, at.toISOString(), expiresAt.toISOString()).lastInsertRowid);
    },

    getReviewLink(id) {
      return statements.getReviewLink.get(id) ?? null;
    },

    findReviewLink(tokenHash) {
      return statements.findReviewLink.get(tokenHash) ?? null;
    },

    // Counts a use. False if the link is revoked or has expired.
    useReviewLink(id, at = new Date()) {
      return Number(statements.useReviewLink.run(at.toISOString(), id, at.toISOString()).changes) > 0;
    },

    // Revokes the link and ends the sessions it started. False if it was already revoked.
    revokeReviewLink(id, at = new Date()) {
      const revoked = Number(statements.revokeReviewLink.run(at.toISOString(), id).changes) > 0;
      statements.deleteReviewLinkSessions.run(id);
      return revoked;
    },

    // The newest links, with their shop's ID and name.
    listReviewLinks(limit = 20) {
      return statements.listReviewLinks.all(limit);
    },

    // --- Connecting WhatsApp: attempts and the set-up job's steps (see setup-job.js) ---

    // idHash: hash of the one-time attempt ID given to the Connect page.
    createAttempt({ idHash, shopId, userId = null, previousStatus = null, at = new Date() }) {
      statements.createAttempt.run(idHash, shopId, userId, previousStatus, at.toISOString());
    },

    getAttempt(idHash) {
      return statements.getAttempt.get(idHash) ?? null;
    },

    latestAttempt(shopId) {
      return statements.latestAttempt.get(shopId) ?? null;
    },

    // Uses the attempt once, if it's unused and younger than maxAgeMinutes. status: "running" when
    // Meta's pop-up finished, or "cancelled" / "failed". Returns the attempt, or null.
    useAttempt(idHash, { status, wabaId = null, sessionEvent = null, at = new Date(), maxAgeMinutes = 30 }) {
      const cutoff = new Date(at.getTime() - maxAgeMinutes * 60 * 1000).toISOString();
      const used = Number(statements.useAttempt.run(at.toISOString(), status, wabaId, sessionEvent, idHash, cutoff).changes) > 0;
      return used ? statements.getAttempt.get(idHash) : null;
    },

    // Ends the attempt (finished, cancelled or failed) and drops any code or token still held on it.
    finishAttempt(idHash, status, { error = null, at = new Date() } = {}) {
      statements.finishAttempt.run(status, at.toISOString(), error, idHash);
    },

    setAttemptToken(idHash, { tokenEncrypted, keyId }) {
      statements.setAttemptToken.run(tokenEncrypted, keyId, idHash);
    },

    // Meta's one-time code, encrypted; null clears it once it's been swapped for the token.
    setAttemptCode(idHash, { codeEncrypted = null, keyId = null } = {}) {
      statements.setAttemptCode.run(codeEncrypted, keyId, idHash);
    },

    // Queues the job's steps in order; only the first is ready to run.
    addSetupSteps(idHash, shopId, steps, at = new Date()) {
      steps.forEach((step, position) =>
        statements.addSetupStep.run(idHash, shopId, position, step, position === 0 ? at.toISOString() : null, at.toISOString())
      );
    },

    dueStep(at = new Date()) {
      return statements.dueStep.get(at.toISOString()) ?? null;
    },

    // Marks the step running and returns it, or null if something else already took it.
    claimStep(id, at = new Date()) {
      return Number(statements.claimStep.run(at.toISOString(), id).changes) > 0 ? statements.getStep.get(id) : null;
    },

    // Marks the step done and makes the next one ready.
    completeStep(step, { requestId = null, result = null, at = new Date() } = {}) {
      statements.completeStep.run(requestId, result === null ? null : JSON.stringify(result), at.toISOString(), step.id);
      statements.startNextStep.run(at.toISOString(), step.attempt_id_hash, step.position + 1);
    },

    // Makes the step after this one ready, e.g. after a step that's allowed to fail (the syncs).
    startStepAfter(step, at = new Date()) {
      statements.startNextStep.run(at.toISOString(), step.attempt_id_hash, step.position + 1);
    },

    retryStep(step, { retryAt, error, requestId = null, at = new Date() }) {
      statements.retryStep.run(retryAt.toISOString(), error, requestId, at.toISOString(), step.id);
    },

    failStep(step, { error, requestId = null, at = new Date() }) {
      statements.failStep.run(error, requestId, at.toISOString(), step.id);
    },

    // The steps for an attempt, in order, with each result read back as an object.
    stepsForAttempt(idHash) {
      return statements.stepsForAttempt.all(idHash).map((s) => ({ ...s, result: s.result ? JSON.parse(s.result) : null }));
    },

    // After a restart, steps that were mid-run are run again (each step is safe to repeat).
    recoverRunningSteps(at = new Date()) {
      return Number(statements.recoverRunningSteps.run(at.toISOString(), at.toISOString()).changes);
    },

    connectionForWaba(wabaId) {
      return toConnection(statements.connectionForWaba.get(wabaId));
    },

    setConnectionDeadline(shopId, deadlineAt) {
      statements.setConnectionDeadline.run(deadlineAt?.toISOString() ?? null, shopId);
    },

    // Meta disconnected the number (problem: its reason) or it's back (problem: null, health green).
    setConnectionProblem(shopId, { health, problem = null, statusBefore = null, at = new Date() }) {
      statements.setConnectionProblem.run(health, problem, problem ? at.toISOString() : null, statusBefore, shopId);
    },

    // statuses: { templateName: { status, reason, at } }.
    setTemplateStatus(shopId, statuses) {
      statements.setTemplateStatus.run(JSON.stringify(statuses), shopId);
    },

    setConnectionSetup(shopId, { flowIds = {}, templateNames = {} }) {
      statements.setConnectionSetup.run(JSON.stringify(flowIds), JSON.stringify(templateNames), shopId);
    },

    // --- Terms, audit log and shop events ---

    recordAcceptance(userId, termsVersion, at = new Date()) {
      statements.recordAcceptance.run(userId, termsVersion, at.toISOString());
    },

    hasAccepted(userId, termsVersion) {
      return Boolean(statements.hasAccepted.get(userId, termsVersion));
    },

    // detail: IDs and short codes only, never message text, names or phone numbers.
    audit({ userId = null, shopId = null, action, detail = null, at = new Date() }) {
      statements.audit.run(at.toISOString(), userId, shopId, action, detail);
    },

    auditLog(limit = 100) {
      return statements.auditLog.all(limit);
    },

    // event: e.g. invite_accepted, connect_started, connect_finished, first_test_message, first_auto_reply, went_live.
    shopEvent(shopId, event, at = new Date()) {
      statements.shopEvent.run(shopId, event, at.toISOString());
    },

    shopEvents(shopId) {
      return statements.shopEvents.all(shopId);
    },

    close() {
      db.close();
    },
  };
}
