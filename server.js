// Florist WhatsApp demo: Week 5. No dependencies: Node 22.13+ only.
// - GET  /webhook  answers Meta's verification check
// - POST /webhook  receives messages from customers and the florist, replies, relays and saves everything
// - GET  /shop     the Fleurs front page with a "Chat with us" WhatsApp button
// - GET  /admin    the mock Admin Console (password: ADMIN_PASSWORD), including the inbox at /admin/inbox
// - GET  /health   for hosting platforms to check the service is up
// The decisions are made in conversation.js (customers), florist.js (the florist) and scheduler.js (timed alerts).

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { handleAdmin } from "./admin.js";
import { handleIncoming } from "./conversation.js";
import { handleFloristMessage } from "./florist.js";
import { isOpenNow } from "./hours.js";
import { recordAppEcho } from "./inbox.js";
import { runScheduledChecks } from "./scheduler.js";
import { shopPage } from "./shop-page.js";
import { openStore } from "./store.js";

const {
  PORT = "3000",
  VERIFY_TOKEN,
  APP_SECRET,
  PHONE_NUMBER_ID,
  ACCESS_TOKEN,
  GRAPH_VERSION = "v23.0",
  DB_PATH = "data/florist.db",
  MESSAGE_RETENTION_DAYS = "30",
  GREETING_GAP_HOURS = "12",
  TEST_MODE = "false",
  SHOP_WHATSAPP_NUMBER = "",
  FLORIST_PHONE = "",
  WEDDING_FLOW_ID = "",
  FUNERAL_FLOW_ID = "",
  FLOW_MODE = "draft",
  FLORIST_ALERT_TEMPLATE = "",
  CUSTOMER_FOLLOWUP_TEMPLATE = "",
  TEMPLATE_LANGUAGE = "en_GB",
  NUDGE_AFTER_MINUTES = "120",
  CHECK_EVERY_MINUTES = "5",
  ADMIN_PASSWORD = "",
  SETTINGS_PATH = "settings.json",
  PUBLIC_URL = "",
} = process.env;

for (const [name, value] of Object.entries({ VERIFY_TOKEN, APP_SECRET, PHONE_NUMBER_ID, ACCESS_TOKEN })) {
  if (!value) {
    console.error(`Missing ${name} in .env`);
    process.exit(1);
  }
}

const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
const DAY = 24 * 60 * 60 * 1000;
const floristId = FLORIST_PHONE.replace(/\D/g, "");

// Shop settings. On a host, point SETTINGS_PATH at the persistent disk (e.g. data/settings.json):
// the first time, the bundled settings.json is copied there; Admin Console changes are saved there.
const settingsPath = path.resolve(SETTINGS_PATH);
if (!fs.existsSync(settingsPath)) {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.copyFileSync(new URL("./settings.json", import.meta.url), settingsPath);
  console.log(`Created ${settingsPath} from the bundled settings.json`);
}
let settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));

function saveSettings(updated) {
  // Write to a temporary file first, so a crash mid-write can't leave a broken settings file.
  const temp = `${settingsPath}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(updated, null, 2) + "\n");
  fs.renameSync(temp, settingsPath);
  settings = updated;
}

const store = openStore(DB_PATH);

// The Admin Console's on/off switch, remembered in the database.
const isEnabled = () => store.getKv("whatsapp_enabled") !== "false";
const setEnabled = (on) => store.setKv("whatsapp_enabled", on ? "true" : "false");
const options = {
  greetingGapHours: Number(GREETING_GAP_HOURS),
  allowReset: TEST_MODE === "true",
  floristEnabled: Boolean(floristId),
  flows: { wedding: WEDDING_FLOW_ID || null, funeral: FUNERAL_FLOW_ID || null, mode: FLOW_MODE },
  followUpTemplate: CUSTOMER_FOLLOWUP_TEMPLATE || null,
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
    return res.end(shopPage(settings, SHOP_WHATSAPP_NUMBER));
  }

  try {
    const handled = await handleAdmin({ req, res, url, readBody, ctx: adminContext });
    if (handled) return;
  } catch (err) {
    console.error("Admin Console error:", err);
    return send(res, 500, "Something went wrong");
  }

  if (url.pathname !== "/webhook") {
    return send(res, 404, "Not found");
  }

  // 1. Verification: Meta calls this once when you save the webhook URL.
  if (req.method === "GET") {
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge") ?? "";

    if (mode === "subscribe" && token === VERIFY_TOKEN) {
      console.log("Webhook verified");
      return send(res, 200, challenge);
    }
    console.warn("Webhook verification failed");
    return send(res, 403, "Forbidden");
  }

  // 2. Incoming events: messages and delivery statuses.
  if (req.method === "POST") {
    const rawBody = await readBody(req);

    if (!isFromMeta(req.headers["x-hub-signature-256"], rawBody)) {
      console.warn("Rejected a webhook with a bad signature");
      return send(res, 401, "Bad signature");
    }

    // Reply to Meta straight away; do the work afterwards.
    send(res, 200, "OK");

    try {
      await handleEvent(JSON.parse(rawBody.toString("utf8")));
    } catch (err) {
      console.error("Error handling webhook:", err);
    }
    return;
  }

  return send(res, 405, "Method not allowed");
});

const adminContext = {
  store,
  password: ADMIN_PASSWORD,
  secret: APP_SECRET,
  floristId,
  shopNumber: SHOP_WHATSAPP_NUMBER ? `+${SHOP_WHATSAPP_NUMBER.replace(/\D/g, "")}` : "",
  forms: WEDDING_FLOW_ID || FUNERAL_FLOW_ID ? `WhatsApp forms (${FLOW_MODE})` : "Questions in the chat",
  templates: Boolean(FLORIST_ALERT_TEMPLATE || CUSTOMER_FOLLOWUP_TEMPLATE),
  getSettings: () => settings,
  saveSettings,
  isEnabled,
  setEnabled,
  // For the inbox
  followUpTemplate: CUSTOMER_FOLLOWUP_TEMPLATE || null,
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

// Check the X-Hub-Signature-256 header against our app secret.
function isFromMeta(header = "", rawBody) {
  const expected = "sha256=" + crypto.createHmac("sha256", APP_SECRET).update(rawBody).digest("hex");
  const a = Buffer.from(String(header));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function handleEvent(body) {
  for (const entry of body.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value ?? {};

      for (const message of value.messages ?? []) {
        const contact = value.contacts?.[0];
        const fromFlorist = floristId && message.from === floristId;
        const who = fromFlorist ? "the florist" : (contact?.profile?.name ?? message.from);
        console.log(`Message from ${who} (${message.from}), type ${message.type}`);

        // The florist's replies always go through; automatic replies follow the Admin Console switch.
        const outgoing = fromFlorist
          ? handleFloristMessage({ message, store, settings, options })
          : await handleIncoming({ message, contact, settings, store, options: { ...options, enabled: isEnabled() } });

        if (outgoing.length === 0) console.log("No reply needed");
        for (const reply of outgoing) {
          await sendOutgoing(reply, message.from);
        }
      }

      // Replies the team typed in the WhatsApp Business app (coexistence), so the inbox shows them.
      for (const echo of value.message_echoes ?? []) {
        if (recordAppEcho(store, echo)) console.log(`Team replied to ${echo.to} from the WhatsApp Business app`);
      }

      for (const status of value.statuses ?? []) {
        if (status.status === "failed") {
          console.warn(`Message ${status.id} failed:`, JSON.stringify(status.errors ?? []));
        } else {
          console.log(`Status: message ${status.id} is ${status.status}`);
        }
      }
    }
  }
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
  const response = await fetch(`${GRAPH}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${ACCESS_TOKEN}`, ...(init.headers ?? {}) },
  });
  const result = await response.json().catch(() => ({}));
  return { ok: response.ok, result };
}

// Looks up a WhatsApp media ID and downloads the file. Returns { mimeType, bytes }.
async function fetchMedia(mediaId) {
  const info = await graph(`/${encodeURIComponent(mediaId)}`);
  if (!info.ok || !info.result.url) throw new Error(`Couldn't look up media: ${JSON.stringify(info.result)}`);
  const file = await fetch(info.result.url, { headers: { Authorization: `Bearer ${ACCESS_TOKEN}` } });
  if (!file.ok) throw new Error(`Couldn't download media: ${file.status}`);
  return { mimeType: info.result.mime_type ?? "image/jpeg", bytes: Buffer.from(await file.arrayBuffer()) };
}

// Uploads a file so the shop number can send it. Returns the new media ID.
async function uploadMedia(bytes, mimeType) {
  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("type", mimeType);
  form.append("file", new Blob([bytes], { type: mimeType }), mimeType === "image/png" ? "photo.png" : "photo.jpg");
  const upload = await graph(`/${PHONE_NUMBER_ID}/media`, { method: "POST", body: form });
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
      if (FLORIST_ALERT_TEMPLATE && reply.templateFallback) {
        message = { ...reply, kind: "template", name: FLORIST_ALERT_TEMPLATE, params: reply.templateFallback.params };
      } else {
        console.warn(
          "Can't alert the florist: their 24-hour window is closed. Send any message from the florist's phone " +
            "to the shop number, or set FLORIST_ALERT_TEMPLATE."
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

  const { ok, result } = await graph(`/${PHONE_NUMBER_ID}/messages`, {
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
  console.log(`WhatsApp automation is ${isEnabled() ? "on" : "off"} (switch it in the Admin Console)`);
  console.log(`Shop is currently ${isOpenNow(settings) ? "open" : "closed"} (UK time)`);
  console.log(floristId ? `Florist relay: on (florist phone ${floristId})` : "Florist relay: off (set FLORIST_PHONE to turn it on)");
  console.log(
    `Wedding form: ${WEDDING_FLOW_ID ? `Flow ${WEDDING_FLOW_ID} (${FLOW_MODE})` : "chat questions"}, ` +
      `funeral form: ${FUNERAL_FLOW_ID ? `Flow ${FUNERAL_FLOW_ID} (${FLOW_MODE})` : "chat questions"}`
  );
  if (options.allowReset) console.log(`Test mode: send "reset" on WhatsApp to clear your conversation state`);
  runChecks();
});
