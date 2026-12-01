// The WhatsApp and Instagram webhook: Meta's verification check, the signature check, and routing
// each event to the customer conversation, the florist relay or the inbox. Nothing here reads the environment
// or talks to Meta: server.js passes in a way to find each event's shop, with its store, settings
// and sender (ctx.shopFor), so tests can run events through without a server.

import crypto from "node:crypto";
import { handleIncoming } from "./conversation.js";
import { handleFloristMessage } from "./florist.js";
import { accountUpdateWaba, applyContactSync, importHistory } from "./coexistence.js";
import { recordAppEcho } from "./inbox.js";
import { WEBHOOK_KEYS } from "./meta-usage.js";
import { MESSAGING_FIELDS, claimEcho, igsidOf, instagramEvents, readInstagramEvent } from "./instagram.js";
import { commentMatches, handleCommentWebhook } from "./keywords.js";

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

    // WhatsApp's and Instagram's events are signed with the Meta app's secret; with Instagram Login
    // (instagram-login.js), Instagram's may be signed with the Instagram app's (ctx.instagramAppSecret).
    const secrets = [ctx.appSecret, ctx.instagramAppSecret].filter(Boolean);
    if (!secrets.some((secret) => isFromMeta(secret, req.headers["x-hub-signature-256"], rawBody))) {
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
  if (body.object === "instagram") return handleInstagram(body, ctx);
  if (body.object && body.object !== "whatsapp_business_account") {
    // Not something Stem Chat handles: say so, so a misconfigured webhook doesn't fail silently.
    const fields = (body.entry ?? []).flatMap((e) => [...(e.changes ?? []).map((c) => c.field), ...(e.messaging ? ["messaging"] : [])]);
    console.warn(`Ignored a webhook for "${body.object ?? "no object"}" (${fields.join(", ") || "no fields"})`);
    return;
  }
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

// --- Instagram (instagram.js) ---

// ctx.instagramShopFor(igUserId) returns the shop whose Instagram account an event is for, or null.
// What one Instagram webhook entry holds, for the log (no message or comment text). postFor(mediaId):
// the Stem Chat keyword post a comment is on, or null.
export function describeInstagramEntry(entry, postFor = () => null) {
  const parts = [];
  for (const c of entry.changes ?? []) {
    if (c.field === "comments") {
      const mediaId = c.value?.media?.id ?? null;
      const post = mediaId ? postFor(mediaId) : null;
      const why = !post
        ? "not a keyword post: ignored"
        : !commentMatches(c.value?.text, post.keyword)
          ? `no ${post.keyword} in it: ignored`
          : post.paused
            ? `${post.keyword}, but the post is paused`
            : post.keyword;
      parts.push(`comment on post ${mediaId ?? "?"} (${why})`);
    } else parts.push(MESSAGING_FIELDS.has(c.field) ? `${c.field} event` : `${c.field} (not read)`);
  }
  for (const e of entry.messaging ?? []) {
    parts.push(e.message?.is_echo ? "a message the shop sent" : e.message ? "a customer's message" : e.postback ? "a button tap" : e.read ? "a read receipt" : e.reaction ? "a reaction" : "a messaging event");
  }
  // Events for an app that isn't the conversation's primary receiver (another app controls it).
  if (entry.standby?.length) parts.push(`${entry.standby.length} standby event${entry.standby.length === 1 ? "" : "s"} (another app controls these conversations)`);
  return parts.join(", ") || "nothing Stem Chat reads";
}

async function handleInstagram(body, ctx) {
  for (const entry of body.entry ?? []) {
    const shop = ctx.instagramShopFor?.(String(entry.id ?? ""));
    if (!shop) {
      console.warn(`Ignored an Instagram event for an unknown account (${entry.id ?? "none"})`);
      continue;
    }
    // A real webhook (not instagram-poll.js's): checking for this shop can slow down (meta-usage.js).
    if (ctx.instagramSeen) {
      console.log(`Instagram webhook for shop ${shop.shopId}: ${describeInstagramEntry(entry, (mediaId) => shop.store.posts?.postForMedia?.(mediaId) ?? null)}`);
      ctx.instagramSeen(String(entry.id));
      const at = (ctx.now?.() ?? new Date()).toISOString();
      if (instagramEvents(entry).length) shop.store.setKv(WEBHOOK_KEYS.messages.seen, at);
      if ((entry.changes ?? []).some((c) => c.field === "comments")) shop.store.setKv(WEBHOOK_KEYS.comments.seen, at);
    }
    const others = (entry.changes ?? []).map((c) => c.field).filter((f) => !MESSAGING_FIELDS.has(f) && f !== "comments");
    if (others.length) console.log(`Ignored Instagram ${others.join(", ")} for shop ${shop.shopId}`);
    // Comments on the shop's posts: answered if they contain a post's keyword (keywords.js).
    for (const change of (entry.changes ?? []).filter((c) => c.field === "comments" && c.value)) {
      try {
        await handleCommentWebhook({ shop, value: change.value, time: entry.time });
      } catch (err) {
        console.error(`Error handling an Instagram comment for shop ${shop.shopId}:`, err);
      }
    }
    for (const event of instagramEvents(entry)) {
      try {
        await handleInstagramEvent(event, shop, ctx.now?.() ?? new Date());
      } catch (err) {
        console.error(`Error handling an Instagram event for shop ${shop.shopId}:`, err);
      }
    }
  }
}

// Messages older than this when they reach Stem Chat (caught up by instagram-poll.js after an outage,
// or a webhook Meta delivers late) are saved for the inbox but never answered by the assistant.
export const ANSWER_WITHIN = 10 * 60 * 1000;

async function handleInstagramEvent(event, shop, now = new Date()) {
  const { store } = shop;
  const read = readInstagramEvent(event);
  const stale = read.kind === "message" && now - read.at > ANSWER_WITHIN;

  // A message the shop's account sent. Stem Chat's own are expected (or already saved); anything
  // else was typed in the Instagram app, so it counts as the team replying.
  if (read.kind === "echo") {
    if (claimEcho(shop.instagramAccountId, read.to, read.text)) return;
    const echo = { id: read.id, to: read.to, timestamp: read.at.getTime() / 1000, type: "text", text: { body: read.body } }; // Instagram times are in milliseconds
    if (recordAppEcho(store, echo, new Date())) console.log(`Team replied to ${read.to} from the Instagram app`);
    return;
  }
  if (read.kind !== "message") return;

  await inOrder(`${shop.shopId ?? "shop"}:${read.from}`, async () => {
    // A new customer: ask Instagram for their name and handle once, so the inbox and greeting can use them.
    let profile = store.customerProfile(read.from);
    if (!profile?.username) {
      const found = await shop.instagramProfile(read.from).catch(() => ({}));
      store.upsertCustomer(read.from, found.name ?? null);
      store.setCustomerProfile(read.from, { channel: "instagram", username: found.username ?? null, name: found.name ?? null });
      profile = store.customerProfile(read.from);
    }
    const who = profile?.username ? `@${profile.username}` : igsidOf(read.from);
    console.log(`Instagram message from ${who}, type ${read.message.type}`);

    if (!read.answer || stale) {
      // Emoji, story mentions and shared posts, and anything old: kept for the inbox, but the assistant doesn't reply.
      const saved = store.saveMessage({ id: read.message.id, waId: read.from, direction: "in", type: read.message.type, body: read.body, at: read.at, sender: "customer" });
      store.upsertCustomer(read.from, null, read.at);
      if (stale && saved) console.log(`Not answering an Instagram message from ${who}: sent ${Math.round((now - read.at) / 60000)} minutes ago`);
      if (saved) await keepPhoto(shop, read);
      return;
    }

    const contact = { profile: { name: profile?.name ?? null } };
    const options = { ...shop.options, enabled: shop.isEnabled() };
    const isNew = !store.hasMessage(read.message.id);
    const outgoing = await handleIncoming({ message: read.message, contact, settings: shop.getSettings(), store, options });
    // A story reply is saved as the conversation read it; the inbox shows it as a story reply.
    if (read.message.type === "text" && read.body !== read.message.text.body) store.updateMessageBody(read.message.id, read.body);
    if (outgoing.length === 0) console.log("No reply needed");
    for (const reply of outgoing) await shop.sendOutgoing(reply, read.from);
    // After replying, so the photo's download never holds the assistant up.
    if (isNew) await keepPhoto(shop, read);
  });
}

// A customer's photo: keep a copy for the inbox (videos and voice notes only show their label).
async function keepPhoto(shop, read) {
  if (read.message.type !== "image" || !read.message.image?.url) return;
  const kept = await shop.instagramKeepPhoto?.(read.message.id, read.message.image.url);
  if (kept) console.log("Instagram photo kept for the inbox");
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
        : await handleIncoming({ message, contact, settings, store, options: { ...options, enabled: shop.isEnabled() } });

      if (outgoing.length === 0) console.log("No reply needed");
      for (const reply of outgoing) {
        await sendOutgoing(reply, message.from);
      }
    });
  }

  // Replies the team typed in the WhatsApp Business app (coexistence), so the inbox shows them.
  for (const echo of value.message_echoes ?? []) {
    if (recordAppEcho(store, echo, new Date())) console.log(`Team replied to ${echo.to} from the WhatsApp Business app`);
  }

  for (const status of value.statuses ?? []) {
    if (status.status === "failed") {
      console.warn(`Message ${status.id} failed:`, JSON.stringify(status.errors ?? []));
    } else {
      console.log(`Status: message ${status.id} is ${status.status}`);
    }
  }
}
