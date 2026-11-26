// Florist WhatsApp demo: Week 5. No dependencies: Node 22.13+ only.
// - GET  /webhook  answers Meta's verification check
// - POST /webhook  receives messages from customers and the florist, replies, relays and saves everything
// - GET  /shop     the Fleurs front page with a "Chat with us" WhatsApp button
// - GET  /admin    the Admin Console for the signed-in shop, including the inbox at /admin/inbox
// - GET  /login    sign in with an emailed link; /invite, /account and the super-admin's /super (account.js)
// - GET  /health   for hosting platforms to check the service is up
// The webhook is handled in webhook.js. The decisions are made in conversation.js (customers),
// florist.js (the florist) and scheduler.js (timed alerts).

import http from "node:http";
import path from "node:path";
import { handleAccount, requireAccount } from "./account.js";
import { handleAdmin } from "./admin.js";
import { createAuth } from "./auth.js";
import { handleConnect, stepLabel } from "./connect.js";
import { applyAccountUpdate, applyTemplateStatus } from "./coexistence.js";
import { renderConnectPage } from "./connect-page.js";
import { detailsComplete } from "./details.js";
import { importDemoShop } from "./demo-import.js";
import { emailSenderFromEnv } from "./email.js";
import { createMetaClient } from "./meta.js";
import { createSetupJob } from "./setup-job.js";
import { createFormsRetry, createShopSetup, formsProblem } from "./shop-setup.js";
import { setFeatures } from "./features.js";
import { isOpenNow } from "./hours.js";
import { createInstagramClient } from "./instagram.js";
import { checkInstagramTokens, handleInstagramConnect, messagesProblem, refreshInstagramTokens, resubscribeInstagram } from "./instagram-connect.js";
import { createInstagramLoginClient } from "./instagram-login.js";
import { createPollState, pollInstagram } from "./instagram-poll.js";
import { createCommentPollState, pollComments, retryMatches } from "./keywords.js";
import { createUsageMonitor } from "./meta-usage.js";
import { deleteOldPhotos, publishDue, servePhoto } from "./publishing.js";
import { runScheduledChecks } from "./scheduler.js";
import { openShop } from "./shop-context.js";
import { newShopSettings } from "./shop-defaults.js";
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
  MESSAGE_RETENTION_DAYS = "365",
  GREETING_GAP_HOURS = "12",
  TEST_MODE = "false",
  TEMPLATE_LANGUAGE = "en_GB",
  NUDGE_AFTER_MINUTES = "120",
  CHECK_EVERY_MINUTES = "5",
  SETTINGS_PATH = "settings.json",
  PUBLIC_URL = "",
  SUPER_ADMIN_EMAIL = "",
  META_APP_ID = "",
  META_CONFIG_ID = "",
  EMBEDDED_SIGNUP_EXTRAS = "",
  TERMS_VERSION = "",
  NODE_ENV = "",
  INSTAGRAM_CONFIG_ID = "",
  // How shops connect Instagram: "unified" (Unified Login, INSTAGRAM_CONFIG_ID) or "instagram"
  // (Instagram Login, INSTAGRAM_APP_ID and INSTAGRAM_APP_SECRET: instagram-login.js).
  INSTAGRAM_LOGIN = "unified",
  INSTAGRAM_APP_ID = "",
  INSTAGRAM_APP_SECRET = "",
  // Unified Login is newer than the version WhatsApp is pinned to, so Instagram has its own.
  INSTAGRAM_GRAPH_VERSION = "v27.0",
  // Until Meta's Instagram message webhooks are proven, new messages are also fetched this often (0: off).
  INSTAGRAM_POLL_SECONDS = "10",
  // Comments on posts with a keyword are checked this often, alongside the comments webhook (0: off).
  COMMENT_POLL_SECONDS = "30",
  // "false" hides WhatsApp in Stem Chat's pages, so it looks Instagram-only (features.js).
  FEATURE_WHATSAPP = "true",
} = process.env;

setFeatures({ whatsapp: FEATURE_WHATSAPP !== "false" });
if (FEATURE_WHATSAPP === "false") console.log("WhatsApp is hidden in Stem Chat's pages (FEATURE_WHATSAPP=false)");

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

// Sign-in emails go through Azure Communication Services (printed to the log in local development).
let sendEmail;
try {
  sendEmail = emailSenderFromEnv(process.env);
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

// Instagram direct messages: Unified Login (the same Meta app as WhatsApp) or, with INSTAGRAM_LOGIN=instagram,
// Instagram Login (instagram-login.js), if its settings are set.
// Meta's rate limits (meta-usage.js): read from every Instagram response; the checks on Instagram slow
// down or stop when usage is high, and David is told when it reaches 80%.
const metaUsage = createUsageMonitor({
  onHigh: (percent) => {
    console.warn(`Alert for David: Meta app rate limit at ${percent}%; Instagram checks paused until it falls`);
    database.audit({ action: "alert_meta_rate_limit", detail: `${percent}%` });
  },
});
const useInstagramLogin = INSTAGRAM_LOGIN.trim().toLowerCase() === "instagram";
const instagramClient = useInstagramLogin
  ? createInstagramLoginClient({ appId: INSTAGRAM_APP_ID, appSecret: INSTAGRAM_APP_SECRET, graphVersion: INSTAGRAM_GRAPH_VERSION, onResponse: metaUsage.record })
  : createInstagramClient({ appId: META_APP_ID, appSecret: APP_SECRET, configId: INSTAGRAM_CONFIG_ID, graphVersion: INSTAGRAM_GRAPH_VERSION, onResponse: metaUsage.record });
// Instagram Login's webhooks and deauthorize requests may be signed with the Instagram app's secret.
const instagramAppSecret = useInstagramLogin ? INSTAGRAM_APP_SECRET || null : null;
console.log(
  `Instagram: ${useInstagramLogin ? "Instagram Login" : "Unified Login"}${instagramClient.configured ? "" : ` (not set up: ${useInstagramLogin ? "INSTAGRAM_APP_ID and INSTAGRAM_APP_SECRET" : "INSTAGRAM_CONFIG_ID"} missing)`}`
);

// Each shop's store, settings, number, token and sender, built from the database when first needed.
const config = {
  instagram: instagramClient.configured ? instagramClient : null,
  graphVersion: GRAPH_VERSION,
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

// The /shop page shows the first shop (the demo).
const demo = shop(shopId);

// Sign-in for shop owners and the super-admin (SUPER_ADMIN_EMAIL). See auth.js and account.js.
const auth = createAuth({
  database,
  sendEmail,
  keys,
  publicUrl: PUBLIC_URL || `http://localhost:${PORT}`,
  superAdminEmail: SUPER_ADMIN_EMAIL,
  termsVersion: TERMS_VERSION,
  newShopSettings,
});
if (!SUPER_ADMIN_EMAIL) console.warn("SUPER_ADMIN_EMAIL isn't set, so nobody can sign in as the super-admin");
setInterval(() => database.deleteExpiredSessions(), DAY).unref();

// Meta's Embedded Signup pop-up, for connecting a shop's WhatsApp. The version and its extras are
// settings, since Meta changes them (see the PRD's B1).
let signupExtras = { setup: {}, featureType: "whatsapp_business_app_onboarding", sessionInfoVersion: "3" };
try {
  if (EMBEDDED_SIGNUP_EXTRAS) signupExtras = JSON.parse(EMBEDDED_SIGNUP_EXTRAS);
} catch {
  console.error("EMBEDDED_SIGNUP_EXTRAS isn't valid JSON");
  process.exit(1);
}
// Until alerts by email (B7), news for David is logged and kept in the audit log.
function alertDavid(kind, shopId, detail) {
  console.warn(`Alert for David: ${kind} for shop ${shopId}: ${detail}`);
  database.audit({ shopId, action: `alert_${kind}`, detail });
}

// The background job that finishes connecting a shop after Meta's pop-up (setup-job.js).
const meta = createMetaClient({ appId: META_APP_ID, appSecret: APP_SECRET, graphVersion: GRAPH_VERSION });
const setUpTemplates = createShopSetup({ meta, templateLanguage: TEMPLATE_LANGUAGE });
const setupJob = createSetupJob({
  database,
  keys,
  meta,
  setUpTemplates,
  alert: alertDavid,
  // A newly connected (or failed) shop's context is rebuilt, so it uses its new number straight away.
  onConnected: (id) => shops.delete(id),
});
setupJob.start().catch((err) => console.error("Set-up job failed:", err));

const connectContext = {
  database,
  keys,
  signupConfig: { appId: META_APP_ID, configId: META_CONFIG_ID, graphVersion: GRAPH_VERSION, extras: signupExtras },
  alert: alertDavid,
  onQueued: () => setupJob.runDue().catch((err) => console.error("Set-up job failed:", err)),
  // The WhatsApp tab's Try again for the forms and templates; the shop's context is then rebuilt so
  // newly published forms are used straight away.
  retryForms: keys ? createFormsRetry({ database, keys, setUpTemplates }) : null,
  onFormsChanged: (id) => shops.delete(id),
};

// Behind a host's proxy, requests arrive over HTTPS even though the server sees plain HTTP.
const isSecure = (req) => req.headers["x-forwarded-proto"] === "https" || NODE_ENV === "production";
const clientIp = (req) =>
  req.headers["fly-client-ip"] || String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() || req.socket.remoteAddress || "";

// Delete old messages on start-up and once a day.
function cleanUpOldMessages() {
  for (const { id } of database.listShops()) {
    const removed = shop(id).store.deleteMessagesOlderThan(Number(MESSAGE_RETENTION_DAYS));
    if (removed > 0) console.log(`Shop ${id}: deleted ${removed} messages older than ${MESSAGE_RETENTION_DAYS} days`);
    const matches = shop(id).store.posts.deleteMatchesOlderThan(Number(MESSAGE_RETENTION_DAYS));
    if (matches > 0) console.log(`Shop ${id}: deleted ${matches} matched comments older than ${MESSAGE_RETENTION_DAYS} days`);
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

// Connecting Instagram, and a daily check on tokens that expire (instagram-connect.js).
const instagramContext = {
  database,
  keys,
  client: instagramClient,
  appSecret: APP_SECRET,
  instagramAppSecret,
  publicUrl: PUBLIC_URL || null,
  alert: alertDavid,
  onChanged: (id) => shops.delete(id),
};
async function checkTokens() {
  try {
    await refreshInstagramTokens(instagramContext);
    checkInstagramTokens(instagramContext);
  } catch (err) {
    console.error("Instagram token check failed:", err);
  }
}
checkTokens();
setInterval(checkTokens, DAY).unref();
// Each connected Instagram account is subscribed to the message webhooks again on start-up.
resubscribeInstagram(instagramContext).catch((err) => console.error("Instagram re-subscribe failed:", err));
// The fallback for Instagram messages Meta doesn't send as webhooks (instagram-poll.js). The timer
// runs every INSTAGRAM_POLL_SECONDS; each shop is checked only when due (meta-usage.js).
let polling = false;
const dmPollState = createPollState();
async function pollInstagramNow() {
  if (polling) return;
  polling = true;
  try {
    const { handled } = await pollInstagram({ database, keys, client: instagramClient, ctx: webhookContext, state: dmPollState, fast: Number(INSTAGRAM_POLL_SECONDS) * 1000, usage: metaUsage });
    if (handled) console.log(`Instagram: fetched ${handled} new message${handled === 1 ? "" : "s"}`);
  } catch (err) {
    console.error("Instagram poll failed:", err);
  } finally {
    polling = false;
  }
}
if (instagramClient.configured && Number(INSTAGRAM_POLL_SECONDS) > 0) {
  setInterval(pollInstagramNow, Number(INSTAGRAM_POLL_SECONDS) * 1000).unref();
}
// Comment keywords (keywords.js) and publishing posts (publishing.js): photos waiting to be published
// are kept next to the database; posts due are published, failed sends tried again, and comments on
// posts with a keyword checked, every few seconds.
const photoDir = path.join(path.dirname(path.resolve(DB_PATH)), "post-photos");
let postsBusy = false;
const commentPollState = createCommentPollState();
async function runPosts({ comments = true } = {}) {
  if (postsBusy) return;
  postsBusy = true;
  try {
    await publishDue({ database, shopFor: shop, publicUrl: PUBLIC_URL || null, alert: alertDavid });
    await retryMatches({ database, shopFor: shop });
    if (comments) {
      const { matched } = await pollComments({ database, shopFor: shop, state: commentPollState, fast: (Number(COMMENT_POLL_SECONDS) || 30) * 1000, usage: metaUsage });
      if (matched) console.log(`Comment keywords: answered ${matched} new comment${matched === 1 ? "" : "s"}`);
    }
  } catch (err) {
    console.error("Posts check failed:", err);
  } finally {
    postsBusy = false;
  }
}
const publishSoon = () => setTimeout(() => runPosts({ comments: false }), 100);
if (instagramClient.configured) {
  const every = Number(COMMENT_POLL_SECONDS) > 0 ? Number(COMMENT_POLL_SECONDS) : 30;
  setInterval(() => runPosts({ comments: Number(COMMENT_POLL_SECONDS) > 0 }), every * 1000).unref();
}
function cleanUpPhotos() {
  try {
    const removed = deleteOldPhotos({ database, dir: photoDir });
    if (removed) console.log(`Deleted ${removed} published post photo${removed === 1 ? "" : "s"}`);
  } catch (err) {
    console.error("Photo clean-up failed:", err);
  }
}
cleanUpPhotos();
setInterval(cleanUpPhotos, DAY).unref();

const isInstagramPath = (p) =>
  p === "/api/instagram/connect" || p === "/api/instagram/disconnect" || p === "/connect/instagram/callback" || p.startsWith("/instagram/");

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === "GET" && url.pathname === "/") {
    return send(res, 200, FEATURE_WHATSAPP === "false" ? "Stem Chat is running." : "Florist WhatsApp demo is running. The demo shop is at /shop");
  }

  // Photos for Meta to fetch when publishing a post (unguessable names, deleted after a week).
  if (servePhoto({ req, res, url, dir: photoDir })) return;

  if (req.method === "GET" && url.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: true, enabled: demo.isEnabled(), metaUsage: metaUsage.snapshot() }));
  }

  if (req.method === "GET" && url.pathname === "/shop" && FEATURE_WHATSAPP !== "false") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(shopPage(demo.getSettings(), demo.shopNumber));
  }

  // Forms are only accepted from our own pages (Meta's webhook is checked by its signature instead).
  if (req.method === "POST" && url.pathname !== "/webhook") {
    const origin = req.headers.origin;
    if (origin && (origin === "null" || new URL(origin).host !== req.headers.host)) {
      console.warn(`Refused a form sent from another site (origin ${origin}, host ${req.headers.host})`);
      return send(res, 403, "Forbidden");
    }
  }

  try {
    if (await handleAccount({ req, res, url, readBody, ctx: { auth, database, secure: isSecure, clientIp } })) return;

    if (isInstagramPath(url.pathname)) {
      // Meta's deauthorize and data-deletion callbacks (/instagram/...) are checked by their signature;
      // connecting and disconnecting need the shop's owner (or the super-admin) signed in.
      let signedIn = null;
      if (!url.pathname.startsWith("/instagram/")) {
        const account = requireAccount({ req, res, url, auth, secure: isSecure(req) });
        if (!account) return;
        const id = auth.shopForSession(account.session);
        if (!id) return send(res, 404, "Not found");
        const { role, shop_id: userShop } = account.session.user;
        signedIn = { session: account.session, shopId: id, isOwner: role === "owner" && userShop === id, superAdmin: role === "super_admin" };
      }
      await handleInstagramConnect({ req, res, url, readBody, signedIn, ctx: instagramContext });
      return;
    }

    if (url.pathname.startsWith("/api/whatsapp/")) {
      const signedIn = requireAccount({ req, res, url, auth, secure: isSecure(req) });
      if (!signedIn) return;
      const id = auth.shopForSession(signedIn.session);
      if (!id) return send(res, 404, "Not found");
      await handleConnect({ req, res, url, readBody, session: signedIn.session, shopId: id, ctx: connectContext });
      return;
    }

    if (url.pathname.startsWith("/admin")) {
      // The console and inbox for the signed-in person's shop, or the shop the super-admin has opened.
      const signedIn = requireAccount({ req, res, url, auth, secure: isSecure(req) });
      if (!signedIn) return;
      const id = auth.shopForSession(signedIn.session);
      if (!id) {
        res.writeHead(303, { Location: "/super", "Cache-Control": "no-store" });
        return res.end();
      }
      const superAdmin = signedIn.session.user.role === "super_admin";
      const ctx = { ...adminContextFor(id), account: { superAdmin, viewingAs: superAdmin } };
      await handleAdmin({ req, res, url, readBody, ctx });
      return;
    }
  } catch (err) {
    console.error("Error handling a page:", err);
    if (!res.headersSent) return send(res, 500, "Something went wrong");
    return res.end();
  }

  if (await handleWebhook({ req, res, url, readBody, ctx: webhookContext })) return;

  return send(res, 404, "Not found");
});

const webhookContext = {
  verifyToken: VERIFY_TOKEN,
  appSecret: APP_SECRET,
  instagramAppSecret,
  // Instagram events name the shop's Instagram account.
  instagramShopFor(igUserId) {
    const connection = database.instagramForAccount(igUserId);
    return connection ? shop(connection.shop_id) : null;
  },
  instagramSeen: (igUserId) => database.touchInstagramWebhook(igUserId),
  // Finds the shop from the phone number ID on each event.
  shopFor(phoneNumberId) {
    const connection = database.connectionForNumber(phoneNumberId);
    return connection ? shop(connection.shop_id) : null;
  },
  // Account events (disconnects, template approvals) name the WhatsApp account instead.
  shopIdForWaba: (wabaId) => database.connectionForWaba(wabaId)?.shop_id ?? null,
  accountEvent(field, shopId, value) {
    const apply = field === "account_update" ? applyAccountUpdate : applyTemplateStatus;
    apply(database, shopId, value, { alert: alertDavid });
    shops.delete(shopId); // so a disconnected shop stops sending straight away
  },
  historyImported(shopId, { declined, complete }) {
    const seen = new Set(database.shopEvents(shopId).map((e) => e.event));
    if (declined && !seen.has("history_declined")) database.shopEvent(shopId, "history_declined");
    if (complete && !seen.has("history_imported")) database.shopEvent(shopId, "history_imported");
  },
};

// What the Admin Console and inbox need for one shop.
function adminContextFor(id) {
  const s = shop(id);
  return {
    store: s.store,
    floristId: s.floristId,
    shopNumber: s.shopNumber ? `+${s.shopNumber}` : "",
    templates: Boolean(s.templateNames.floristAlert || s.templateNames.customerFollowUp),
    instagramUsername: database.activeInstagram(id)?.username ?? null,
    // For the Posts tab (posts-page.js)
    instagramApi: s.instagramApi,
    photoDir,
    publishSoon,
    getSettings: s.getSettings,
    // Saving rebuilds the shop's context (so a new florist phone is used straight away), and moves a
    // newly signed-up shop on to "details done" once the assistant can answer the basics.
    saveSettings(updated) {
      s.saveSettings(updated);
      shops.delete(id);
      if (database.getShop(id).status === "signed_up" && detailsComplete(updated)) {
        database.setShopStatus(id, "details_done");
        database.shopEvent(id, "details_done");
      }
    },
    isEnabled: s.isEnabled,
    setEnabled: s.setEnabled,
    // For the inbox
    followUpTemplate: s.templateNames.customerFollowUp ?? null,
    templateLanguage: TEMPLATE_LANGUAGE,
    sendToCustomer: (waId, reply) => s.sendOutgoing({ ...reply, to: waId }),
    uploadMedia: s.uploadMedia,
    fetchMedia: s.fetchMedia,
    // The Connect WhatsApp page, with this shop's connection and the latest set-up attempt.
    connectPage(common) {
      const attempt = database.latestAttempt(id);
      return renderConnectPage({
        ...common,
        shopStatus: database.getShop(id).status,
        connection: database.activeConnection(id),
        attempt,
        steps: attempt ? database.stepsForAttempt(attempt.id_hash).map((st) => ({ label: stepLabel(st), status: st.status })) : [],
        configured: Boolean(META_APP_ID && META_CONFIG_ID),
        isOwner: !common.account?.superAdmin,
        formsProblem: formsProblem(database, id),
        instagram: {
          configured: Boolean(instagramClient.configured && keys && PUBLIC_URL),
          connection: database.activeInstagram(id),
          outcome: common.instagramOutcome ?? null,
          messagesProblem: messagesProblem(s.store),
        },
      });
    },
  };
}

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
  console.log(`Sign in: http://localhost:${PORT}/login${SUPER_ADMIN_EMAIL ? ` (super-admin: ${SUPER_ADMIN_EMAIL})` : ""}`);
  for (const { id, name } of database.listShops()) {
    const s = shop(id);
    console.log(
      `Shop ${id} (${name}): ` +
        (s.connected ? `WhatsApp +${s.shopNumber || s.phoneNumberId}` : "no WhatsApp number connected") +
        `, automation ${s.isEnabled() ? "on" : "off"}, ${isOpenNow(s.getSettings()) ? "open" : "closed"} now, ` +
        `${s.instagramAccountId ? `Instagram ${s.instagramConnected ? "connected" : "not sending"}` : "no Instagram"}, ` +
        `florist relay ${s.floristId ? "on" : "off"}`
    );
  }
  if (config.allowReset) console.log(`Test mode: send "reset" on WhatsApp to clear your conversation state`);
  runChecks();
});
