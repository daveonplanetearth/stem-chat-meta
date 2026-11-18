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
import { shopPage } from "./shop-page.js";
import { openDatabase } from "./store.js";
import { decryptToken, parseTokenKeys } from "./tokens.js";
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

const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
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

// Until webhooks are routed by shop (B0 step 5), the server runs as the first shop.
const store = database.forShop(shopId);
let settings = store.getSettings();

function saveSettings(updated) {
  store.saveSettings(updated);
  settings = updated;
}

// The shop's WhatsApp number and token. Without them, messages are saved but can't be sent.
const connection = database.activeConnection(shopId);
let accessToken = null;
if (connection?.token_encrypted) {
  if (!keys) {
    console.error("Set TOKEN_KEYS in .env: the shop's WhatsApp token is stored encrypted with it");
    process.exit(1);
  }
  try {
    accessToken = decryptToken({ tokenEncrypted: connection.token_encrypted, keyId: connection.key_id }, keys, shopId);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
const phoneNumberId = connection?.phone_number_id ?? null;
const shopNumber = connection?.display_number ?? "";
const flowIds = connection?.flowIds ?? {};
const templateNames = connection?.templateNames ?? {};
const floristId = String(settings.floristAlertPhone ?? "").replace(/\D/g, "");

// The Admin Console's on/off switch, remembered in the database.
const isEnabled = () => store.getKv("whatsapp_enabled") !== "false";
const setEnabled = (on) => store.setKv("whatsapp_enabled", on ? "true" : "false");
const options = {
  greetingGapHours: Number(GREETING_GAP_HOURS),
  allowReset: TEST_MODE === "true",
  floristEnabled: Boolean(floristId),
  flows: { wedding: flowIds.wedding ?? null, funeral: flowIds.funeral ?? null, mode: FLOW_MODE },
  followUpTemplate: templateNames.customerFollowUp ?? null,
  templateLanguage: TEMPLATE_LANGUAGE,
  nudgeAfterMinutes: Number(NUDGE_AFTER_MINUTES),
  publicUrl: PUBLIC_URL || null,
};

// Delete old messages on start-up and once a day.
function cleanUpOldMessages() {
  const removed = store.deleteMessagesOlderThan(Number(MESSAGE_RETENTION_DAYS));
  if (removed > 0) console.log(`Deleted ${removed} messages older than ${MESSAGE_RETENTION_DAYS} days`);
}
cleanUpOldMessages();
setInterval(cleanUpOldMessages, DAY).unref();

// Digest, nudges and window warnings, every few minutes.
async function runChecks() {
  if (!isEnabled()) return;
  try {
    for (const reply of runScheduledChecks({ store, settings, options })) {
      await sendOutgoing(reply);
    }
  } catch (err) {
    console.error("Scheduled checks failed:", err);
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
    return res.end(JSON.stringify({ ok: true, enabled: isEnabled() }));
  }

  if (req.method === "GET" && url.pathname === "/shop") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(shopPage(settings, shopNumber));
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
  store,
  floristId,
  options,
  getSettings: () => settings,
  isEnabled,
  sendOutgoing,
};

const adminContext = {
  store,
  password: ADMIN_PASSWORD,
  secret: APP_SECRET,
  floristId,
  shopNumber: shopNumber ? `+${shopNumber}` : "",
  forms: flowIds.wedding || flowIds.funeral ? `WhatsApp forms (${FLOW_MODE})` : "Questions in the chat",
  templates: Boolean(templateNames.floristAlert || templateNames.customerFollowUp),
  getSettings: () => settings,
  saveSettings,
  isEnabled,
  setEnabled,
  // For the inbox
  followUpTemplate: templateNames.customerFollowUp ?? null,
  templateLanguage: TEMPLATE_LANGUAGE,
  sendToCustomer: (waId, reply) => sendOutgoing({ ...reply, to: waId }),
  uploadMedia,
  fetchMedia,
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

// Template parameters can't contain new lines or long runs of spaces.
function templateText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 200) || "-";
}

// Turn an outgoing message into a WhatsApp Cloud API request body.
function toPayload(to, reply, mediaId) {
  const base = { messaging_product: "whatsapp", to };

  switch (reply.kind) {
    case "list":
      return {
        ...base,
        type: "interactive",
        interactive: {
          type: "list",
          body: { text: reply.body },
          ...(reply.footer ? { footer: { text: reply.footer } } : {}),
          action: { button: reply.button, sections: reply.sections },
        },
      };

    case "buttons":
      return {
        ...base,
        type: "interactive",
        interactive: {
          type: "button",
          body: { text: reply.body },
          action: { buttons: reply.buttons.map((b) => ({ type: "reply", reply: { id: b.id, title: b.title } })) },
        },
      };

    case "flow":
      return {
        ...base,
        type: "interactive",
        interactive: {
          type: "flow",
          body: { text: reply.body },
          action: {
            name: "flow",
            parameters: {
              flow_message_version: "3",
              flow_token: reply.token,
              flow_id: reply.flowId,
              flow_cta: reply.cta,
              flow_action: "navigate",
              flow_action_payload: { screen: reply.screen },
              ...(reply.mode === "draft" ? { mode: "draft" } : {}),
            },
          },
        },
      };

    case "template":
      return {
        ...base,
        type: "template",
        template: {
          name: reply.name,
          language: { code: reply.language ?? TEMPLATE_LANGUAGE },
          components: [{ type: "body", parameters: reply.params.map((p) => ({ type: "text", text: templateText(p) })) }],
        },
      };

    case "image":
      return { ...base, type: "image", image: { id: mediaId, ...(reply.caption ? { caption: reply.caption } : {}) } };

    default:
      return {
        ...base,
        ...(reply.replyTo ? { context: { message_id: reply.replyTo } } : {}),
        type: "text",
        text: { body: reply.body },
      };
  }
}

async function graph(path, init = {}) {
  if (!accessToken) return { ok: false, result: { error: { message: "This shop has no WhatsApp number connected" } } };
  const response = await fetch(`${GRAPH}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${accessToken}`, ...(init.headers ?? {}) },
  });
  const result = await response.json().catch(() => ({}));
  return { ok: response.ok, result };
}

// Looks up a WhatsApp media ID and downloads the file. Returns { mimeType, bytes }.
async function fetchMedia(mediaId) {
  const info = await graph(`/${encodeURIComponent(mediaId)}`);
  if (!info.ok || !info.result.url) throw new Error(`Couldn't look up media: ${JSON.stringify(info.result)}`);
  const file = await fetch(info.result.url, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!file.ok) throw new Error(`Couldn't download media: ${file.status}`);
  return { mimeType: info.result.mime_type ?? "image/jpeg", bytes: Buffer.from(await file.arrayBuffer()) };
}

// Uploads a file so the shop number can send it. Returns the new media ID.
async function uploadMedia(bytes, mimeType) {
  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("type", mimeType);
  form.append("file", new Blob([bytes], { type: mimeType }), mimeType === "image/png" ? "photo.png" : "photo.jpg");
  const upload = await graph(`/${phoneNumberId}/media`, { method: "POST", body: form });
  if (!upload.ok) throw new Error(`Couldn't upload media: ${JSON.stringify(upload.result)}`);
  return upload.result.id;
}

// Incoming photos have a media ID for the sender's chat. To pass a photo on,
// download it from Meta and upload it again for the shop number to send.
async function copyMedia(incomingMediaId) {
  const { mimeType, bytes } = await fetchMedia(incomingMediaId);
  return uploadMedia(bytes, mimeType);
}

// Sends one outgoing message. Returns { ok, id } so callers like the inbox can report problems.
async function sendOutgoing(reply, defaultTo) {
  let message = reply;
  let to = reply.to ?? defaultTo;

  if (reply.to === "florist") {
    if (!floristId) return { ok: false, error: "no_florist" };
    to = floristId;

    // Free-form messages to the florist need them to have messaged the shop in the last 24 hours.
    const lastFromFlorist = store.lastInboundAt(floristId);
    const windowOpen = lastFromFlorist && Date.now() - lastFromFlorist < DAY;
    if (!windowOpen) {
      if (templateNames.floristAlert && reply.templateFallback) {
        message = { ...reply, kind: "template", name: templateNames.floristAlert, params: reply.templateFallback.params };
      } else {
        console.warn(
          "Can't alert the florist: their 24-hour window is closed. Send any message from the florist's phone " +
            "to the shop number, or add an approved florist alert template."
        );
        return { ok: false, error: "florist_window_closed" };
      }
    }
  }

  let mediaId;
  if (message.kind === "image") {
    if (message.uploadedMediaId) {
      mediaId = message.uploadedMediaId;
    } else {
      try {
        mediaId = await copyMedia(message.mediaId);
      } catch (err) {
        console.error("Couldn't pass on the photo:", err.message);
        message = { ...message, kind: "text", body: `${message.caption || "A photo"} (the photo couldn't be passed on)` };
      }
    }
  }

  const { ok, result } = await graph(`/${phoneNumberId}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(toPayload(to, message, mediaId)),
  });

  if (!ok) {
    const code = result.error?.code;
    if (code === 131047) console.error(`Send failed: ${to} hasn't messaged in 24 hours, so only templates can be sent.`);
    else if (code === 131030) console.error(`Send failed: ${to} isn't in the test number's recipient list.`);
    else console.error("Send failed:", JSON.stringify(result));
    return { ok: false, error: "send_failed", code };
  }

  const sentId = result.messages?.[0]?.id ?? `out-${Date.now()}`;
  const body =
    message.kind === "template"
      ? `Follow-up message: ${message.params.join(" | ")}`
      : (message.body ?? message.caption ?? null);
  const sender = message.sender ?? (to === floristId ? "system" : "assistant");
  store.saveMessage({
    id: sentId,
    waId: to,
    direction: "out",
    type: message.kind,
    body,
    sender,
    mediaId: message.kind === "image" ? mediaId : null,
  });
  if (reply.relay) store.saveRelay(sentId, reply.relay.customer, reply.relay.enquiryId);
  console.log(`Sent ${message.kind} to ${to === floristId ? "the florist" : to}`);
  return { ok: true, id: sentId };
}

server.listen(Number(PORT), () => {
  console.log(`Listening on http://localhost:${PORT}`);
  console.log(`Demo shop page: http://localhost:${PORT}/shop`);
  console.log(
    ADMIN_PASSWORD
      ? `Admin Console: http://localhost:${PORT}/admin  ·  Inbox: http://localhost:${PORT}/admin/inbox`
      : "Admin Console: set ADMIN_PASSWORD in .env to use it"
  );
  console.log(phoneNumberId ? `WhatsApp number: connected (+${shopNumber || phoneNumberId})` : "WhatsApp number: not connected, so nothing can be sent");
  console.log(`WhatsApp automation is ${isEnabled() ? "on" : "off"} (switch it in the Admin Console)`);
  console.log(`Shop is currently ${isOpenNow(settings) ? "open" : "closed"} (UK time)`);
  console.log(floristId ? `Florist relay: on (florist phone ${floristId})` : "Florist relay: off (no florist alert phone in the shop settings)");
  console.log(
    `Wedding form: ${flowIds.wedding ? `Flow ${flowIds.wedding} (${FLOW_MODE})` : "chat questions"}, ` +
      `funeral form: ${flowIds.funeral ? `Flow ${flowIds.funeral} (${FLOW_MODE})` : "chat questions"}`
  );
  if (options.allowReset) console.log(`Test mode: send "reset" on WhatsApp to clear your conversation state`);
  runChecks();
});
