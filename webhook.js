// The WhatsApp webhook: Meta's verification check, the signature check, and routing each event
// to the customer conversation, the florist relay or the inbox. Nothing here reads the environment
// or talks to Meta: server.js passes in a way to find each event's shop, with its store, settings
// and sender (ctx.shopFor), so tests can run events through without a server.

import crypto from "node:crypto";
import { handleIncoming } from "./conversation.js";
import { handleFloristMessage } from "./florist.js";
import { accountUpdateWaba, applyContactSync, importHistory } from "./coexistence.js";
import { recordAppEcho } from "./inbox.js";

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "text/plain" });
  res.end(body);
}

// Check the X-Hub-Signature-256 header against our app secret.
export function isFromMeta(appSecret, header = "", rawBody) {
  const expected = "sha256=" + crypto.createHmac("sha256", appSecret).update(rawBody).digest("hex");
  const a = Buffer.from(String(header));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Handles GET and POST /webhook. Returns true if the request was for the webhook.
export async function handleWebhook({ req, res, url, readBody, ctx }) {
  if (url.pathname !== "/webhook") return false;

  // 1. Verification: Meta calls this once when you save the webhook URL.
  if (req.method === "GET") {
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge") ?? "";

    if (mode === "subscribe" && token === ctx.verifyToken) {
      console.log("Webhook verified");
      send(res, 200, challenge);
    } else {
      console.warn("Webhook verification failed");
      send(res, 403, "Forbidden");
    }
    return true;
  }

  // 2. Incoming events: messages and delivery statuses.
  if (req.method === "POST") {
    const rawBody = await readBody(req);

    if (!isFromMeta(ctx.appSecret, req.headers["x-hub-signature-256"], rawBody)) {
      console.warn("Rejected a webhook with a bad signature");
      send(res, 401, "Bad signature");
      return true;
    }

    // Reply to Meta straight away; do the work afterwards.
    send(res, 200, "OK");

    try {
      await handleEvent(JSON.parse(rawBody.toString("utf8")), ctx);
    } catch (err) {
      console.error("Error handling webhook:", err);
    }
    return true;
  }

  send(res, 405, "Method not allowed");
  return true;
}

// Events about a whole WhatsApp account rather than one number: found by the account's ID.
const ACCOUNT_FIELDS = new Set(["account_update", "message_template_status_update"]);

// ctx.shopFor(phoneNumberId) returns the shop an event is for (see shop-context.js), or null.
// ctx.shopIdForWaba(wabaId) and ctx.accountEvent(field, shopId, value) handle account events, and
// ctx.historyImported(shopId, result) hears how a history import went (server.js).
export async function handleEvent(body, ctx) {
  for (const entry of body.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value ?? {};
      const field = change.field ?? "messages";

      if (ACCOUNT_FIELDS.has(field)) {
        const wabaId = field === "account_update" ? accountUpdateWaba(value, entry.id) : String(entry.id ?? "");
        const shopId = ctx.shopIdForWaba?.(wabaId);
        if (!shopId) {
          console.warn(`Ignored a ${field} event for an unknown WhatsApp account (${wabaId || "none"})`);
          continue;
        }
        try {
          await ctx.accountEvent(field, shopId, value);
        } catch (err) {
          console.error(`Error handling a ${field} event for shop ${shopId}:`, err);
        }
        continue;
      }

      // Each event names the shop's number. Events for numbers we don't know are ignored.
      const phoneNumberId = value.metadata?.phone_number_id;
      const shop = phoneNumberId ? ctx.shopFor(phoneNumberId) : null;
      if (!shop) {
        console.warn(`Ignored a webhook event for an unknown phone number ID (${phoneNumberId ?? "none"})`);
        continue;
      }

      // A problem with one shop's event mustn't stop the others in the same delivery.
      try {
        await handleShopEvent(value, shop, field, ctx);
      } catch (err) {
        console.error(`Error handling a webhook event for shop ${shop.shopId ?? phoneNumberId}:`, err);
      }
    }
  }
}

// Messages in the same chat are handled one at a time, in the order they arrived, even when Meta
// sends two deliveries at once, so a customer never gets two replies to one moment.
const chatQueues = new Map();
function inOrder(key, task) {
  const run = (chatQueues.get(key) ?? Promise.resolve()).then(task);
  const tail = run.catch(() => {});
  chatQueues.set(key, tail);
  tail.then(() => {
    if (chatQueues.get(key) === tail) chatQueues.delete(key);
  });
  return run;
}

async function handleShopEvent(value, shop, field = "messages", ctx = {}) {
  const { store, floristId, options, sendOutgoing } = shop;

  // Past chats from the WhatsApp Business app. Never replied to: this includes Meta's follow-up
  // "history" change of recent photos, which looks like live messages but isn't.
  if (field === "history") {
    const result = importHistory(store, value);
    console.log(`History: imported ${result.imported} messages${result.declined ? " (the shop chose not to share past chats)" : ""}`);
    ctx.historyImported?.(shop.shopId, result);
    return;
  }
  // Names from the shop's contacts on the WhatsApp Business app.
  if (field === "smb_app_state_sync") {
    console.log(`Contacts: saved ${applyContactSync(store, value)} names`);
    return;
  }

  for (const message of value.messages ?? []) {
    await inOrder(`${shop.shopId ?? "shop"}:${message.from}`, async () => {
      const settings = shop.getSettings();
      const contact = value.contacts?.[0];
      const fromFlorist = floristId && message.from === floristId;
      const who = fromFlorist ? "the florist" : (contact?.profile?.name ?? message.from);
      console.log(`Message from ${who} (${message.from}), type ${message.type}`);

      // The florist's replies always go through; automatic replies follow the Admin Console switch.
      const outgoing = fromFlorist
        ? handleFloristMessage({ message, store, settings, options })
        : await handleIncoming({ message, contact, settings, store, deliveryLookups: shop.deliveryLookups, options: { ...options, enabled: shop.isEnabled() } });

      if (outgoing.length === 0) console.log("No reply needed");
      for (const reply of outgoing) {
        await sendOutgoing(reply, message.from);
      }
    });
  }

  // Replies the team typed in the WhatsApp Business app (coexistence), so the inbox shows them.
  for (const echo of value.message_echoes ?? []) {
    if (recordAppEcho(store, echo, new Date(), shop.getSettings())) console.log(`Team replied to ${echo.to} from the WhatsApp Business app`);
  }

  for (const status of value.statuses ?? []) {
    if (status.status === "failed") {
      console.warn(`Message ${status.id} failed:`, JSON.stringify(status.errors ?? []));
    } else {
      console.log(`Status: message ${status.id} is ${status.status}`);
    }
  }
}
