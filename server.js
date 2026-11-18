// Florist WhatsApp demo: Week 5. No dependencies: Node 22.13+ only.
// - GET  /webhook  answers Meta's verification check
// - POST /webhook  receives messages from customers and the florist, replies, relays and saves everything
// - GET  /shop     the Fleurs front page with a "Chat with us" WhatsApp button
// - GET  /admin    the mock Admin Console (password: ADMIN_PASSWORD), including the inbox at /admin/inbox
// - GET  /health   for hosting platforms to check the service is up
// The webhook is handled in webhook.js. The decisions are made in conversation.js (customers),
// florist.js (the florist) and scheduler.js (timed alerts).

import http from "node:http";
import path from "node:path";
import { handleAdmin } from "./admin.js";
import { importDemoShop } from "./demo-import.js";
import { isOpenNow } from "./hours.js";
import { runScheduledChecks } from "./scheduler.js";
import { openShop } from "./shop-context.js";
import { shopPage } from "./shop-page.js";
import { openDatabase } from "./store.js";
import { parseTokenKeys } from "./tokens.js";
import { handleWebhook } from "./webhook.js";

const {
  PORT = "3000",
  VERIFY_TOKEN,
  APP_SECRET,
  TOKEN_KEYS = "",
  GRAPH_VERSION = "v23.0",
  DB_PATH = "data/florist.db",
  MESSAGE_RETENTION_DAYS = "30",
  GREETING_GAP_HOURS = "12",
  TEST_MODE = "false",
  FLOW_MODE = "draft",
  TEMPLATE_LANGUAGE = "en_GB",
  NUDGE_AFTER_MINUTES = "120",
  CHECK_EVERY_MINUTES = "5",
  ADMIN_PASSWORD = "",
  SETTINGS_PATH = "settings.json",
  PUBLIC_URL = "",
} = process.env;

for (const [name, value] of Object.entries({ VERIFY_TOKEN, APP_SECRET })) {
  if (!value) {
    console.error(`Missing ${name} in .env`);
    process.exit(1);
  }
}

const DAY = 24 * 60 * 60 * 1000;

let keys = null;
try {
  keys = TOKEN_KEYS ? parseTokenKeys(TOKEN_KEYS) : null;
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

// Shops, settings and WhatsApp connections live in the database. On first start, the demo's
// settings.json and .env WhatsApp values are moved there (see demo-import.js).
const database = openDatabase(DB_PATH);
let shopId;
try {
  const result = importDemoShop({
    database,
    settingsPath: path.resolve(SETTINGS_PATH),
    bundledSettingsPath: new URL("./settings.json", import.meta.url),
    env: process.env,
    keys,
  });
  shopId = result.shopId;
  for (const what of result.imported) console.log(`Moved ${what} into the database`);
  if (result.ignored.length > 0) {
    console.warn(`No longer read from .env (the database has them now), so you can remove: ${result.ignored.join(", ")}`);
  }
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

// Each shop's store, settings, number, token and sender, built from the database when first needed.
const config = {
  graphVersion: GRAPH_VERSION,
  flowMode: FLOW_MODE,
  templateLanguage: TEMPLATE_LANGUAGE,
  greetingGapHours: Number(GREETING_GAP_HOURS),
  allowReset: TEST_MODE === "true",
  nudgeAfterMinutes: Number(NUDGE_AFTER_MINUTES),
  publicUrl: PUBLIC_URL || null,
};
const shops = new Map();
function shop(id) {
  if (!shops.has(id)) shops.set(id, openShop({ database, shopId: id, keys, config }));
  return shops.get(id);
}

if (!keys && database.listShops().some((s) => database.activeConnection(s.id)?.token_encrypted)) {
  console.error("Set TOKEN_KEYS in .env: the shops' WhatsApp tokens are stored encrypted with it");
  process.exit(1);
}

// The Admin Console, inbox and /shop page show the first shop until shops sign in for themselves (M2).
const demo = shop(shopId);

// Delete old messages on start-up and once a day.
function cleanUpOldMessages() {
  for (const { id } of database.listShops()) {
    const removed = shop(id).store.deleteMessagesOlderThan(Number(MESSAGE_RETENTION_DAYS));
    if (removed > 0) console.log(`Shop ${id}: deleted ${removed} messages older than ${MESSAGE_RETENTION_DAYS} days`);
  }
}
cleanUpOldMessages();
setInterval(cleanUpOldMessages, DAY).unref();

// Digest, nudges and window warnings for every connected shop, every few minutes.
async function runChecks() {
  for (const { id } of database.listShops()) {
    const s = shop(id);
    if (!s.connected || !s.isEnabled()) continue;
    try {
      for (const reply of runScheduledChecks({ store: s.store, settings: s.getSettings(), options: s.options })) {
        await s.sendOutgoing(reply);
      }
    } catch (err) {
      console.error(`Scheduled checks failed for shop ${id}:`, err);
    }
  }
}
setInterval(runChecks, Number(CHECK_EVERY_MINUTES) * 60 * 1000).unref();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === "GET" && url.pathname === "/") {
    return send(res, 200, "Florist WhatsApp demo is running. The demo shop is at /shop");
  }

  if (req.method === "GET" && url.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: true, enabled: demo.isEnabled() }));
  }

  if (req.method === "GET" && url.pathname === "/shop") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(shopPage(demo.getSettings(), demo.shopNumber));
  }

  try {
    const handled = await handleAdmin({ req, res, url, readBody, ctx: adminContext });
    if (handled) return;
  } catch (err) {
    console.error("Admin Console error:", err);
    return send(res, 500, "Something went wrong");
  }

  if (await handleWebhook({ req, res, url, readBody, ctx: webhookContext })) return;

  return send(res, 404, "Not found");
});

const webhookContext = {
  verifyToken: VERIFY_TOKEN,
  appSecret: APP_SECRET,
  // Finds the shop from the phone number ID on each event.
  shopFor(phoneNumberId) {
    const connection = database.connectionForNumber(phoneNumberId);
    return connection ? shop(connection.shop_id) : null;
  },
};

const adminContext = {
  store: demo.store,
  password: ADMIN_PASSWORD,
  secret: APP_SECRET,
  floristId: demo.floristId,
  shopNumber: demo.shopNumber ? `+${demo.shopNumber}` : "",
  forms: demo.flowIds.wedding || demo.flowIds.funeral ? `WhatsApp forms (${FLOW_MODE})` : "Questions in the chat",
  templates: Boolean(demo.templateNames.floristAlert || demo.templateNames.customerFollowUp),
  getSettings: demo.getSettings,
  saveSettings: demo.saveSettings,
  isEnabled: demo.isEnabled,
  setEnabled: demo.setEnabled,
  // For the inbox
  followUpTemplate: demo.templateNames.customerFollowUp ?? null,
  templateLanguage: TEMPLATE_LANGUAGE,
  sendToCustomer: (waId, reply) => demo.sendOutgoing({ ...reply, to: waId }),
  uploadMedia: demo.uploadMedia,
  fetchMedia: demo.fetchMedia,
};

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "text/plain" });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

server.listen(Number(PORT), () => {
  console.log(`Listening on http://localhost:${PORT}`);
  console.log(`Demo shop page: http://localhost:${PORT}/shop`);
  console.log(
    ADMIN_PASSWORD
      ? `Admin Console: http://localhost:${PORT}/admin  ·  Inbox: http://localhost:${PORT}/admin/inbox`
      : "Admin Console: set ADMIN_PASSWORD in .env to use it"
  );
  for (const { id, name } of database.listShops()) {
    const s = shop(id);
    console.log(
      `Shop ${id} (${name}): ` +
        (s.connected ? `WhatsApp +${s.shopNumber || s.phoneNumberId}` : "no WhatsApp number connected") +
        `, automation ${s.isEnabled() ? "on" : "off"}, ${isOpenNow(s.getSettings()) ? "open" : "closed"} now, ` +
        `florist relay ${s.floristId ? "on" : "off"}, ` +
        `forms: ${s.flowIds.wedding || s.flowIds.funeral ? `Flows (${FLOW_MODE})` : "chat questions"}`
    );
  }
  if (config.allowReset) console.log(`Test mode: send "reset" on WhatsApp to clear your conversation state`);
  runChecks();
});
