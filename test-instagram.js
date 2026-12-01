// Offline tests for Instagram direct messages (the Instagram PRD): turning the conversation's messages
// into Instagram's, reading Instagram's webhook events, the reply windows and the Human Agent tag,
// connecting with Unified Login, Meta's callbacks, token expiry and the inbox. Run: npm test

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { conversationDetail, conversationList, handleInbox } from "./inbox.js";
import {
  claimEcho,
  createInstagramClient,
  createInstagramSender,
  downloadPhoto,
  expectEcho,
  instagramWindow,
  quickReplyTitle,
  readInstagramEvent,
  toInstagramMessages,
} from "./instagram.js";
import { checkInstagramTokens, checkMessagesVisible, handleInstagramConnect, messagesProblem, parseSignedRequest, resubscribeInstagram } from "./instagram-connect.js";
import { handleIncoming, menuMessage } from "./conversation.js";
import { DEFAULT_ENQUIRY_TYPES } from "./enquiry-types.js";
import { questionMessage } from "./questions.js";
import { renderConnectPage } from "./connect-page.js";
import { checkInstagram } from "./instagram-check.js";
import { createPollState, pollInstagram } from "./instagram-poll.js";
import { WEBHOOK_KEYS, createUsageMonitor } from "./meta-usage.js";
import { openShop } from "./shop-context.js";
import { openDatabase } from "./store.js";
import { decryptToken, encryptToken, newTokenKey, parseTokenKeys } from "./tokens.js";
import { describeInstagramEntry, handleEvent, handleWebhook } from "./webhook.js";

const settings = JSON.parse(fs.readFileSync(new URL("./test-settings.json", import.meta.url), "utf8"));
const keys = parseTokenKeys(`k1:${newTokenKey()}`);
const IG_ACCOUNT = "17841400000000001";
const IGSID = "6123456789012345";
const CUSTOMER = `ig-${IGSID}`;
const APP_SECRET = "meta-app-secret";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const ok = (data) => ({ ok: true, data, error: null });
const no = (error, code = 100) => ({ ok: false, data: null, error: `${error} (code ${code})`, code });

// A pretend Instagram client: records calls; answers can be overridden per method.
function fakeClient(overrides = {}) {
  const calls = [];
  const answer = (name, standard) => async (...args) => {
    calls.push([name, ...args]);
    const o = overrides[name];
    return typeof o === "function" ? o(...args) : (o ?? standard(...args));
  };
  let sent = 0;
  return {
    calls,
    configured: true,
    authorizeUrl: ({ redirectUri, state }) => `https://www.facebook.com/dialog/oauth?redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}`,
    exchangeCode: answer("exchangeCode", () => ok({ access_token: "IG-system", token_type: "bearer" })),
    accounts: answer("accounts", () => ok({ data: [{ id: IG_ACCOUNT, username: "boulevardflorists" }] })),
    account: answer("account", () => ok({ id: IG_ACCOUNT, username: "boulevardflorists", name: "Boulevard Florists", profile_picture_url: "https://cdn.example/p.jpg" })),
    business: answer("business", () => ok({ client_business_id: "1537330778220001", id: "su-1" })),
    subscribe: answer("subscribe", () => ok({ success: true })),
    unsubscribe: answer("unsubscribe", () => ok({ success: true })),
    profile: answer("profile", () => ok({ name: "Emma Brown", username: "emma.b" })),
    conversations: answer("conversations", () => ok({ data: [] })),
    conversationMessages: answer("conversationMessages", () => ok({ messages: { data: [] } })),
    send: answer("send", () => ok({ recipient_id: IGSID, message_id: `m_out_${++sent}` })),
    photo: answer("photo", () => null),
  };
}

// A database with one shop whose Instagram account is connected, and its real shop context.
function shopWithInstagram({ client = fakeClient(), at = new Date() } = {}) {
  const database = openDatabase(":memory:");
  const shopId = database.createShop({ name: "Boulevard Florists", status: "live" });
  database.forShop(shopId).saveSettings(settings);
  database.saveInstagramConnection({
    shopId, igUserId: IG_ACCOUNT, username: "boulevardflorists", ...encryptToken("IG-long", keys, `instagram:${shopId}`), at,
  });
  const shop = openShop({ database, shopId, keys, config: { instagram: client, greetingGapHours: 12 } });
  const ctx = { appSecret: APP_SECRET, instagramShopFor: (id) => (id === IG_ACCOUNT ? shop : null) };
  return { database, shopId, shop, store: shop.store, client, ctx };
}

// An Instagram webhook delivery with one messaging event.
const delivery = (event, account = IG_ACCOUNT) => ({ object: "instagram", entry: [{ id: account, time: Date.now(), messaging: [event] }] });
const fromCustomer = (message, at = Date.now()) => ({ sender: { id: IGSID }, recipient: { id: IG_ACCOUNT }, timestamp: at, message });
let mid = 0;
const text = (body, extra = {}) => fromCustomer({ mid: `m_in_${++mid}`, text: body, ...extra });

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

// --- Messages ---

await test("the menu and the questions become quick replies within Instagram's limits; plain text stays text", () => {
  const [menu] = toInstagramMessages(menuMessage(settings, "Hello! How can we help?"));
  assert.equal(menu.text, "Hello! How can we help?");
  assert.deepEqual(menu.quick_replies.map((q) => q.payload), ["wedding", "funeral", "delivery", "hours", "florist"]);
  for (const q of menu.quick_replies) assert.ok(q.title.length <= 20 && q.content_type === "text", q.title);

  for (const { id: type, questions = [] } of DEFAULT_ENQUIRY_TYPES) {
    for (const step of questions) {
      const [m] = toInstagramMessages(questionMessage(step));
      assert.ok(m.quick_replies.length <= 13);
      for (const q of m.quick_replies) assert.ok(q.title.length <= 20, `${type} ${step.id}: ${q.title}`);
    }
  }
  assert.equal(quickReplyTitle("Not sure, please advise"), "Not sure");
  assert.equal(quickReplyTitle("A very long option title indeed").length, 20);
  assert.deepEqual(toInstagramMessages({ kind: "text", body: "Hi" }), [{ text: "Hi" }]);
  assert.equal(toInstagramMessages({ kind: "flow", body: "x" }), null, "no Flows on Instagram");
  assert.equal(toInstagramMessages({ kind: "template", name: "t", params: [] }), null, "no templates on Instagram");
});

await test("long text is split into pieces of at most 1000 bytes, with the quick replies on the last", () => {
  const body = Array.from({ length: 40 }, (_, i) => `Line ${i}: ${"🌷".repeat(10)} roses and tulips`).join("\n");
  const pieces = toInstagramMessages({ kind: "buttons", body, buttons: [{ id: "menu", title: "Main menu" }] });
  assert.ok(pieces.length > 1);
  for (const p of pieces) assert.ok(Buffer.byteLength(p.text) <= 1000);
  assert.equal(pieces.map((p) => p.text).join("\n"), body);
  assert.ok(pieces.slice(0, -1).every((p) => !p.quick_replies));
  assert.equal(pieces.at(-1).quick_replies[0].payload, "menu");
});

await test("Instagram's events are read as the conversation's messages, echoes, or nothing", () => {
  const t = readInstagramEvent(text("Do you do weddings?"));
  assert.deepEqual([t.kind, t.from, t.answer, t.message.type, t.message.text.body], ["message", CUSTOMER, true, "text", "Do you do weddings?"]);

  const tap = readInstagramEvent(text("Wedding or event", { quick_reply: { payload: "wedding" } }));
  assert.deepEqual(tap.message.interactive.button_reply, { id: "wedding", title: "Wedding or event" });

  const postback = readInstagramEvent({ sender: { id: IGSID }, timestamp: 1, postback: { mid: "m_pb", title: "Opening hours", payload: "hours" } });
  assert.equal(postback.message.interactive.button_reply.id, "hours");

  assert.equal(readInstagramEvent(text("😍❤️")).answer, false, "emoji only: saved, not answered");
  assert.equal(readInstagramEvent(text("👍🏽")).answer, false);
  const story = readInstagramEvent(text("Gorgeous! Do you deliver?", { reply_to: { story: { id: "s1", url: "https://cdn/s.jpg" } } }));
  assert.deepEqual([story.answer, story.body], [true, "↩️ Replied to your story: Gorgeous! Do you deliver?"]);
  const mention = readInstagramEvent(fromCustomer({ mid: "m_sm", attachments: [{ type: "story_mention", payload: { url: "https://cdn/x" } }] }));
  assert.deepEqual([mention.answer, mention.body], [false, "📣 Mentioned you in their story"]);
  const photo = readInstagramEvent(fromCustomer({ mid: "m_ph", attachments: [{ type: "image", payload: { url: "https://cdn/p.jpg" } }] }));
  assert.deepEqual([photo.answer, photo.message.type], [true, "image"]);

  const echo = readInstagramEvent({ sender: { id: IG_ACCOUNT }, recipient: { id: IGSID }, timestamp: 1, message: { mid: "m_e", text: "Hi!", is_echo: true } });
  assert.deepEqual([echo.kind, echo.to, echo.body], ["echo", CUSTOMER, "Hi!"]);

  assert.equal(readInstagramEvent({ sender: { id: IGSID }, reaction: { mid: "m1", action: "react", emoji: "❤️" } }).kind, "ignore");
  assert.equal(readInstagramEvent({ sender: { id: IGSID }, read: { mid: "m1" } }).kind, "ignore");
  assert.equal(readInstagramEvent(text("gone", { is_deleted: true })).kind, "ignore");
});

// --- Windows and sending ---

await test("windows: anyone within 24 hours, people only (Human Agent) up to 7 days, then nothing", async () => {
  const now = new Date("2026-11-24T10:00:00Z");
  assert.deepEqual(instagramWindow(new Date(now - 2 * HOUR), now), { open: true, remainingMinutes: (7 * 24 - 2) * 60, humanAgent: false });
  assert.equal(instagramWindow(new Date(now - 3 * DAY), now).humanAgent, true);
  assert.equal(instagramWindow(new Date(now - 8 * DAY), now).open, false);

  const { store, client } = shopWithInstagram();
  const sender = createInstagramSender({ store, igUserId: IG_ACCOUNT, accessToken: "IG-long", client, now: () => now });
  store.upsertCustomer(CUSTOMER, "Emma");
  const lastIn = (at) => store.saveMessage({ id: `in-${at}`, waId: CUSTOMER, direction: "in", type: "text", body: "hi", at, sender: "customer" });

  lastIn(new Date(now - 2 * HOUR));
  assert.equal((await sender.sendOutgoing({ kind: "text", body: "Assistant here" }, CUSTOMER)).ok, true);
  const [, , , body] = client.calls.at(-1);
  assert.deepEqual(body, { recipient: { id: IGSID }, message: { text: "Assistant here" } }, "no tag within 24 hours");

  // Saturday's message, answered on Tuesday.
  store.deleteCustomer(CUSTOMER);
  store.upsertCustomer(CUSTOMER, "Emma");
  lastIn(new Date(now - 3 * DAY));
  assert.equal((await sender.sendOutgoing({ kind: "text", body: "Sorry, we were closed!", sender: "team" }, CUSTOMER)).ok, true);
  assert.deepEqual(client.calls.at(-1)[3], { recipient: { id: IGSID }, message: { text: "Sorry, we were closed!" }, messaging_type: "MESSAGE_TAG", tag: "HUMAN_AGENT" });
  assert.deepEqual(await sender.sendOutgoing({ kind: "text", body: "Assistant" }, CUSTOMER), { ok: false, error: "window_closed" }, "the assistant never uses the tag");
  assert.equal(store.conversationMessages(CUSTOMER, 10).at(-1).body, "Sorry, we were closed!");
  assert.equal(store.conversationMessages(CUSTOMER, 10).at(-1).sender, "team");

  store.deleteCustomer(CUSTOMER);
  store.upsertCustomer(CUSTOMER, "Emma");
  lastIn(new Date(now - 8 * DAY));
  assert.deepEqual(await sender.sendOutgoing({ kind: "text", body: "Hello?", sender: "team" }, CUSTOMER), { ok: false, error: "window_closed" });
});

await test("a link message becomes Instagram's button template; long text goes first as plain messages; saved with its text", async () => {
  const url = "https://www.google.com/maps/search/?api=1&query=RH12%201EE";
  const button = { type: "web_url", url, title: "Open in Google Maps" };
  assert.deepEqual(toInstagramMessages({ kind: "link", body: "Find us at RH12 1EE.", button: "Open in Google Maps", url }), [
    { attachment: { type: "template", payload: { template_type: "button", text: "Find us at RH12 1EE.", buttons: [button] } } },
  ]);
  const long = toInstagramMessages({ kind: "link", body: "x".repeat(700), button: "Open in Google Maps", url });
  assert.deepEqual(long.map((m) => (m.text ? "text" : m.attachment.payload.text)), ["text", "Here's the link."], "over 640 characters: the text, then the button");

  const now = new Date("2026-11-24T10:00:00Z");
  const { store, client } = shopWithInstagram();
  const sender = createInstagramSender({ store, igUserId: IG_ACCOUNT, accessToken: "IG-long", client, now: () => now });
  store.upsertCustomer(CUSTOMER, "Emma");
  store.saveMessage({ id: "in-link", waId: CUSTOMER, direction: "in", type: "text", body: "hours?", at: new Date(now - HOUR), sender: "customer" });
  assert.equal((await sender.sendOutgoing({ kind: "link", body: "Find us at RH12 1EE.", button: "Open in Google Maps", url }, CUSTOMER)).ok, true);
  assert.equal(client.calls.at(-1)[3].message.attachment.payload.template_type, "button");
  assert.equal(store.conversationMessages(CUSTOMER, 10).at(-1).body, "Find us at RH12 1EE.");
  assert.equal(claimEcho(IG_ACCOUNT, CUSTOMER, "Find us at RH12 1EE."), true, "its echo is ours");
});

await test("our own sends are expected, so their echoes are claimed; an unexpected echo isn't", () => {
  expectEcho("acct", CUSTOMER, "Thanks!", 1000);
  assert.equal(claimEcho("acct", CUSTOMER, "Something else", 2000), false);
  assert.equal(claimEcho("acct", CUSTOMER, "Thanks!", 2000), true);
  assert.equal(claimEcho("acct", CUSTOMER, "Thanks!", 3000), false, "each claimed once");
  expectEcho("acct", CUSTOMER, "Old", 1000);
  assert.equal(claimEcho("acct", CUSTOMER, "Old", 1000 + 11 * 60 * 1000), false, "forgotten after ten minutes");
});

// --- The webhook ---

await test("a DM gets the assistant's reply on Instagram, with the customer's name and handle looked up once", async () => {
  const { ctx, store, client } = shopWithInstagram();
  await handleEvent(delivery(text("Do you do weddings?")), ctx);
  const sends = client.calls.filter((c) => c[0] === "send");
  assert.equal(sends.length, 1);
  const [, account, token, body] = sends[0];
  assert.deepEqual([account, token, body.recipient.id], [IG_ACCOUNT, "IG-long", IGSID]);
  assert.match(body.message.text, /Congratulations![\s\S]*What's the occasion\?/, "the questions in the chat: no Flows on Instagram");
  assert.ok(body.message.quick_replies.some((q) => q.payload === "q:occasion:0"));
  assert.deepEqual(store.customerProfile(CUSTOMER), { name: "Emma Brown", channel: "instagram", username: "emma.b" });

  // Tapping a quick reply answers the question; the profile isn't asked for again.
  await handleEvent(delivery(text("Wedding", { quick_reply: { payload: "q:occasion:0" } })), ctx);
  assert.match(client.calls.filter((c) => c[0] === "send").at(-1)[3].message.text, /What's the date/);
  assert.equal(client.calls.filter((c) => c[0] === "profile").length, 1);
  assert.deepEqual(store.openEnquiries()[0].details.answers, { occasion: "Wedding" });
});

await test("Stem Chat's own echoes are ignored; a reply typed in the Instagram app quietens the assistant", async () => {
  const { ctx, store, client } = shopWithInstagram();
  await handleEvent(delivery(text("Hi")), ctx);
  const ours = client.calls.filter((c) => c[0] === "send").at(-1)[3].message.text;
  const echo = (body, id) => ({ sender: { id: IG_ACCOUNT }, recipient: { id: IGSID }, timestamp: Date.now(), message: { mid: id, text: body, is_echo: true } });

  await handleEvent(delivery(echo(ours, "m_out_1")), ctx);
  assert.equal(store.getState(CUSTOMER).handover_until, null, "the assistant's own message doesn't count as the team");

  await handleEvent(delivery(echo("Hi Emma, it's Sally here!", "m_app_1")), ctx);
  const last = store.conversationMessages(CUSTOMER, 10).at(-1);
  assert.deepEqual([last.body, last.sender, last.origin], ["Hi Emma, it's Sally here!", "team", "app"]);
  assert.ok(new Date(store.getState(CUSTOMER).handover_until) > new Date(), "quiet after the team replies");

  const before = client.calls.filter((c) => c[0] === "send").length;
  await handleEvent(delivery(text("Lovely, thank you")), ctx);
  assert.equal(client.calls.filter((c) => c[0] === "send").length, before, "no automatic reply in the quiet period");
});

await test("emoji, story mentions and unknown accounts get no reply; story replies are shown as such", async () => {
  const { ctx, store, client } = shopWithInstagram();
  await handleEvent(delivery(text("❤️")), ctx);
  await handleEvent(delivery(fromCustomer({ mid: "m_sm2", attachments: [{ type: "story_mention", payload: { url: "https://cdn/x" } }] })), ctx);
  await handleEvent(delivery(text("Hello", {}), "another-account"), ctx);
  assert.equal(client.calls.filter((c) => c[0] === "send").length, 0);
  assert.deepEqual(store.conversationMessages(CUSTOMER, 10).map((m) => m.body), ["❤️", "📣 Mentioned you in their story"]);

  await handleEvent(delivery(text("Do you deliver to RH12?", { reply_to: { story: { id: "s1" } } })), ctx);
  assert.equal(store.conversationMessages(CUSTOMER, 10).find((m) => m.direction === "in" && m.body.startsWith("↩️")).body, "↩️ Replied to your story: Do you deliver to RH12?");
  assert.equal(client.calls.filter((c) => c[0] === "send").length, 1, "and answered");
});

await test("the webhook reference's shape (entry.changes with field and value) is read like the messaging shape", async () => {
  const { ctx, store, client } = shopWithInstagram();
  const event = text("Do you deliver?");
  await handleEvent({ object: "instagram", entry: [{ id: IG_ACCOUNT, time: Date.now(), changes: [{ field: "messages", value: event }, { field: "comments", value: { id: "c1" } }] }] }, ctx);
  assert.equal(client.calls.filter((c) => c[0] === "send").length, 1, "answered once; the comment is ignored");
  assert.equal(store.conversationMessages(CUSTOMER, 10)[0].body, "Do you deliver?");

  // Seconds or milliseconds; the shop's own taps; shared posts.
  const seconds = readInstagramEvent({ ...text("Hi"), timestamp: 1764000000 });
  assert.equal(seconds.message.type, "text");
  const echoAt = readInstagramEvent({ sender: { id: IG_ACCOUNT }, recipient: { id: IGSID }, timestamp: 1764000000, message: { mid: "m", text: "x", is_echo: true } }).at;
  assert.equal(echoAt.toISOString(), "2025-11-24T16:00:00.000Z", "a timestamp in seconds isn't read as 1970");
  assert.equal(readInstagramEvent({ sender: { id: IG_ACCOUNT }, recipient: { id: IGSID }, timestamp: 1, postback: { mid: "p", payload: "x", is_self: true } }).kind, "ignore");
  const post = readInstagramEvent(fromCustomer({ mid: "m_post", attachments: [{ type: "ig_post", payload: { ig_post_media_id: "1" } }] }));
  assert.deepEqual([post.answer, post.body], [false, "🔗 Shared a post"]);
  assert.equal(readInstagramEvent({ ...fromCustomer(undefined), message_edit: { mid: "m1", text: "edited" } }).kind, "ignore");
});

await test("Instagram's webhooks are checked with the Meta app's secret, like WhatsApp's", async () => {
  const { ctx } = shopWithInstagram();
  const call = async (secret) => {
    const raw = Buffer.from(JSON.stringify(delivery(text("❤️"))));
    const signature = "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex");
    const res = { status: null, writeHead(s) { this.status = s; }, end() {} };
    await handleWebhook({ req: { method: "POST", headers: { "x-hub-signature-256": signature } }, res, url: new URL("http://x/webhook"), readBody: async () => raw, ctx });
    return res.status;
  };
  assert.equal(await call(APP_SECRET), 200);
  assert.equal(await call("someone-else"), 401);
});

await test("every Instagram webhook is logged in a few words, without its text", () => {
  const posts = { "media-1": { keyword: "RUBY", paused: false }, "media-3": { keyword: "SANTA", paused: true } };
  const postFor = (id) => posts[id] ?? null;
  const comment = (media, text) => ({ changes: [{ field: "comments", value: { media: { id: media }, text } }] });
  assert.equal(describeInstagramEntry(comment("media-1", "Ruby please"), postFor), "comment on post media-1 (RUBY)");
  assert.equal(describeInstagramEntry(comment("media-1", "Test"), postFor), "comment on post media-1 (no RUBY in it: ignored)");
  assert.equal(describeInstagramEntry(comment("media-2", "Ruby"), postFor), "comment on post media-2 (not a keyword post: ignored)");
  assert.equal(describeInstagramEntry(comment("media-3", "santa"), postFor), "comment on post media-3 (SANTA, but the post is paused)");
  assert.equal(describeInstagramEntry({ messaging: [{ message: { mid: "m", text: "Hi" } }, { message: { mid: "e", is_echo: true } }, { read: { mid: "m" } }] }), "a customer's message, a message the shop sent, a read receipt");
  assert.equal(describeInstagramEntry({ standby: [{}, {}] }), "2 standby events (another app controls these conversations)");
  assert.equal(describeInstagramEntry({ changes: [{ field: "mentions", value: {} }] }), "mentions (not read)");
  assert.equal(describeInstagramEntry({}), "nothing Stem Chat reads");
});

// --- Connecting ---

function connectHarness({ client = fakeClient(), owner = true, superAdmin = false } = {}) {
  const database = openDatabase(":memory:");
  const shopId = database.createShop({ name: "Boulevard Florists", status: "details_done" });
  const userId = database.createUser({ shopId, email: "sally@example.com", name: "Sally", role: "owner" });
  const alerts = [];
  const changed = [];
  const ctx = {
    database, keys, client, appSecret: APP_SECRET, publicUrl: "https://app.example",
    alert: (kind, id, detail) => alerts.push({ kind, id, detail }),
    onChanged: (id) => changed.push(id),
  };
  const signedIn = { session: { user: { id: userId, role: owner ? "owner" : "super_admin", shop_id: shopId } }, shopId, isOwner: owner, superAdmin };
  async function go(method, path, { form = null, as = signedIn } = {}) {
    const res = { status: null, headers: {}, body: null, writeHead(s, h = {}) { this.status = s; this.headers = h; }, end(b) { this.body = b; } };
    const url = new URL(`https://app.example${path}`);
    await handleInstagramConnect({ req: { method, headers: {} }, res, url, readBody: async () => Buffer.from(form ?? ""), signedIn: as, ctx });
    return res;
  }
  return { database, shopId, client, alerts, changed, go, ctx };
}

const stateFrom = (res) => new URL(res.headers.Location).searchParams.get("state");

await test("Connect Instagram: Meta's login and back; the shared account is linked, its token encrypted, and subscribed", async () => {
  const h = connectHarness();
  const start = await h.go("GET", "/api/instagram/connect");
  assert.equal(start.status, 303);
  assert.match(start.headers.Location, /^https:\/\/www\.facebook\.com\/dialog\/oauth\?redirect_uri=https%3A%2F%2Fapp\.example%2Fconnect%2Finstagram%2Fcallback/);
  const back = await h.go("GET", `/connect/instagram/callback?code=abc%23_&state=${stateFrom(start)}`);
  assert.equal(back.headers.Location, "/admin/connect?instagram=connected");

  const c = h.database.activeInstagram(h.shopId);
  assert.deepEqual([c.ig_user_id, c.username, c.name, c.health, c.client_business_id, c.token_expires_at], [IG_ACCOUNT, "boulevardflorists", "Boulevard Florists", "green", "1537330778220001", null]);
  assert.equal(decryptToken({ tokenEncrypted: c.token_encrypted, keyId: c.key_id }, keys, `instagram:${h.shopId}`), "IG-system");
  assert.ok(!c.token_encrypted.includes("IG-system"));
  assert.deepEqual(h.client.calls.map((x) => x[0]), ["exchangeCode", "accounts", "account", "business", "subscribe", "conversations"]);
  assert.deepEqual(h.client.calls.find((x) => x[0] === "subscribe").slice(1), [IG_ACCOUNT, "IG-system"], "the shared account is subscribed");
  // Meta lists no conversations (as under the wrong business portfolio): saved for the Channels card, and David told.
  assert.equal(messagesProblem(h.database.forShop(h.shopId)).kind, "no_conversations");
  assert.match(h.alerts.find((a) => a.kind === "instagram_messages_hidden").detail, /Meta lists no conversations \(business 1537330778220001\)/);
  assert.deepEqual(h.client.calls[0].slice(1), ["abc", "https://app.example/connect/instagram/callback"], "the code without Instagram's #_");
  assert.deepEqual(h.changed, [h.shopId]);

  // The state works once.
  assert.equal((await h.go("GET", `/connect/instagram/callback?code=abc&state=${stateFrom(start)}`)).headers.Location, "/admin/connect?instagram=expired");
});

await test("connecting is refused or explained: wrong state, cancelled, no account shared, taken account, not the owner, Meta failing", async () => {
  const h = connectHarness();
  await h.go("GET", "/api/instagram/connect");
  assert.equal((await h.go("GET", "/connect/instagram/callback?code=abc&state=forged")).headers.Location, "/admin/connect?instagram=expired");
  const s1 = stateFrom(await h.go("GET", "/api/instagram/connect"));
  assert.equal((await h.go("GET", `/connect/instagram/callback?error=access_denied&error_reason=user_denied&state=${s1}`)).headers.Location, "/admin/connect?instagram=cancelled");

  const none = connectHarness({ client: fakeClient({ accounts: ok({ data: [] }) }) });
  const s2 = stateFrom(await none.go("GET", "/api/instagram/connect"));
  assert.equal((await none.go("GET", `/connect/instagram/callback?code=c&state=${s2}`)).headers.Location, "/admin/connect?instagram=no_account");
  assert.equal(none.database.activeInstagram(none.shopId), null);

  const taken = connectHarness();
  const other = taken.database.createShop({ name: "Other", status: "live" });
  taken.database.saveInstagramConnection({ shopId: other, igUserId: IG_ACCOUNT, tokenEncrypted: null, keyId: null });
  const s3 = stateFrom(await taken.go("GET", "/api/instagram/connect"));
  assert.equal((await taken.go("GET", `/connect/instagram/callback?code=c&state=${s3}`)).headers.Location, "/admin/connect?instagram=taken");
  assert.ok(taken.alerts.some((a) => a.kind === "instagram_account_taken" && /shop \d/.test(a.detail)));

  const admin = connectHarness({ owner: false, superAdmin: true });
  assert.equal((await admin.go("GET", "/api/instagram/connect")).headers.Location, "/admin/connect?instagram=owners_only");

  const failing = connectHarness({ client: fakeClient({ subscribe: no("Unsupported request", 100) }) });
  const s4 = stateFrom(await failing.go("GET", "/api/instagram/connect"));
  assert.equal((await failing.go("GET", `/connect/instagram/callback?code=c&state=${s4}`)).headers.Location, "/admin/connect?instagram=failed");
  assert.equal(failing.database.activeInstagram(failing.shopId), null, "nothing half-made is kept");
  assert.match(failing.alerts[0].detail, /^subscribe_app: Unsupported request/);

  const unset = connectHarness();
  unset.ctx.publicUrl = null;
  assert.equal((await unset.go("GET", "/api/instagram/connect")).headers.Location, "/admin/connect?instagram=not_configured");
});

await test("disconnecting unsubscribes and deletes the token; Meta's deauthorize and data deletion callbacks are checked by signature", async () => {
  const h = connectHarness();
  const s = stateFrom(await h.go("GET", "/api/instagram/connect"));
  await h.go("GET", `/connect/instagram/callback?code=c&state=${s}`);
  assert.equal((await h.go("POST", "/api/instagram/disconnect")).headers.Location, "/admin/connect?instagram=disconnected");
  assert.equal(h.database.activeInstagram(h.shopId), null);
  assert.ok(h.client.calls.some((c) => c[0] === "unsubscribe"));

  const signed = (payload, secret = APP_SECRET) => {
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${crypto.createHmac("sha256", secret).update(body).digest("base64url")}.${body}`;
  };
  assert.deepEqual(parseSignedRequest(signed({ user_id: "1", algorithm: "HMAC-SHA256" }), APP_SECRET), { user_id: "1", algorithm: "HMAC-SHA256" });
  assert.equal(parseSignedRequest(signed({ user_id: "1" }, "wrong"), APP_SECRET), null);

  const s2 = stateFrom(await h.go("GET", "/api/instagram/connect"));
  await h.go("GET", `/connect/instagram/callback?code=c&state=${s2}`);
  const form = (payload, secret) => `signed_request=${encodeURIComponent(signed(payload, secret))}`;
  assert.equal((await h.go("POST", "/instagram/deauthorize", { form: form({ user_id: IG_ACCOUNT }, "wrong"), as: null })).status, 400);
  assert.equal((await h.go("POST", "/instagram/deauthorize", { form: form({ user_id: IG_ACCOUNT }), as: null })).status, 200);
  assert.equal(h.database.activeInstagram(h.shopId), null, "removed in Instagram: disconnected");
  assert.ok(h.alerts.some((a) => a.kind === "instagram_deauthorized"));

  const deletion = await h.go("POST", "/instagram/data-deletion", { form: form({ user_id: IG_ACCOUNT }), as: null });
  const answer = JSON.parse(deletion.body);
  assert.match(answer.confirmation_code, /^[a-f0-9]{16}$/);
  assert.equal(answer.url, `https://app.example/instagram/deletion?code=${answer.confirmation_code}`);
  assert.match((await h.go("GET", `/instagram/deletion?code=${answer.confirmation_code}`, { as: null })).body, /received your data deletion request/);
  assert.equal((await h.go("GET", "/api/instagram/connect", { as: null })).status, 401, "connecting needs someone signed in");
});

await test("tokens that never expire are left alone; David is warned in an expiring token's last week, and once expired the channel turns red", () => {
  const start = new Date("2026-11-01T09:00:00Z");
  const { database, shopId } = shopWithInstagram({ at: start });
  const alerts = [];
  const run = (at) => checkInstagramTokens({ database, alert: (kind, id, detail) => alerts.push({ kind, detail }), now: () => at });
  assert.deepEqual(run(new Date(start.getTime() + 400 * DAY)), { expiring: 0, expired: 0 }, "no expiry: nothing to do");

  database.setInstagramToken(shopId, { ...encryptToken("IG-system", keys, `instagram:${shopId}`), expiresAt: new Date(start.getTime() + 60 * DAY), at: start });
  assert.deepEqual(run(new Date(start.getTime() + 50 * DAY)), { expiring: 0, expired: 0 });
  assert.deepEqual(run(new Date(start.getTime() + 55 * DAY)), { expiring: 1, expired: 0 });
  assert.match(alerts.at(-1).detail, /access expires 2026-12-31/);
  assert.deepEqual(run(new Date(start.getTime() + 61 * DAY)), { expiring: 0, expired: 1 });
  assert.equal(database.activeInstagram(shopId).health, "red");
  assert.deepEqual(run(new Date(start.getTime() + 62 * DAY)), { expiring: 0, expired: 0 }, "told once");
});

await test("the Channels page: Connect Instagram for the owner, the connected account, a red card to reconnect, and what happened", () => {
  const page = (instagram, isOwner = true) =>
    renderConnectPage({ settings, shopStatus: "details_done", connection: null, attempt: null, configured: true, isOwner, instagram });
  const fresh = page({ configured: true, connection: null });
  assert.match(fresh, /<h1>Channels<\/h1>[\s\S]*WhatsApp[\s\S]*Instagram/);
  assert.match(fresh, /href="\/api\/instagram\/connect">Connect Instagram/);
  assert.match(fresh, /Switch to professional account/);
  assert.doesNotMatch(page({ configured: true }, false), /id="connect-instagram"/, "only the owner connects");
  assert.match(page({ configured: false }), /Connecting Instagram isn't set up on this server yet/);

  const connection = { ig_user_id: IG_ACCOUNT, username: "boulevard<florists>", name: "Boulevard", connected_at: "2026-11-24T10:00:00Z", health: "green" };
  const connected = page({ configured: true, connection, outcome: "connected" });
  assert.match(connected, /Connected <span class="pill on">Instagram/);
  assert.match(connected, /@boulevard&lt;florists&gt;/);
  assert.match(connected, /7 days after a customer's last message/);
  assert.match(connected, /action="\/api\/instagram\/disconnect"/);
  assert.match(connected, /Instagram is connected\. Send the shop a message/);
  assert.match(page({ configured: true, connection: { ...connection, health: "red", problem: "TOKEN_EXPIRED" } }), /permission for Stem Chat ran out[\s\S]*Reconnect Instagram/);
  assert.match(page({ configured: true, outcome: "no_account" }), /Meta didn't share an Instagram professional account/);
  assert.doesNotMatch(page({ configured: true, outcome: "<script>" }), /<script>"/);
});

// --- The inbox ---

await test("the inbox shows Instagram customers by handle with a 7-day window; replies go to Instagram; photos and follow-ups don't", async () => {
  const { ctx, store, client, shop } = shopWithInstagram();
  await handleEvent(delivery(text("Hello there")), ctx);
  const [c] = conversationList(store);
  assert.deepEqual([c.waId, c.channel, c.name, c.phone], [CUSTOMER, "instagram", "Emma Brown", "@emma.b"]);
  assert.ok(c.window.remainingMinutes > 6 * 24 * 60, "7 days for people on Instagram");
  assert.equal(conversationDetail(store, CUSTOMER).customer.channel, "instagram");

  const inboxCtx = { store, getSettings: () => settings, sendToCustomer: (waId, reply) => shop.sendOutgoing({ ...reply, to: waId }) };
  const call = async (path, body) => {
    const res = { status: null, headers: {}, body: null, writeHead(s, h) { this.status = s; this.headers = h; }, end(b) { this.body = b; } };
    await handleInbox({ req: { method: "POST", headers: { "x-requested-with": "inbox" } }, res, url: new URL(`http://x${path}`), readBody: async () => Buffer.from(JSON.stringify(body)), ctx: inboxCtx });
    return { status: res.status, json: JSON.parse(res.body) };
  };
  assert.equal((await call(`/admin/api/conversations/${CUSTOMER}/reply`, { text: "Hi Emma!" })).status, 200);
  const sent = client.calls.filter((x) => x[0] === "send").at(-1)[3];
  assert.deepEqual(sent.message, { text: "Hi Emma!" });
  assert.equal(store.conversationMessages(CUSTOMER, 10).at(-1).sender, "team");
  assert.equal((await call(`/admin/api/conversations/${CUSTOMER}/photo`, { data: "aGk=", mimeType: "image/jpeg" })).json.error, "not_on_instagram");
  assert.equal((await call(`/admin/api/conversations/${CUSTOMER}/follow-up`, {})).json.error, "not_on_instagram");
});

await test("a customer's photo is kept for the inbox, only shown to its own shop, and deleted with its message; videos and voice notes aren't downloaded", async () => {
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const client = fakeClient({ photo: async () => ({ bytes: JPEG, mimeType: "image/jpeg" }) });
  const { ctx, store, database } = shopWithInstagram({ client });
  const quiet = console.log;
  console.log = () => {};
  try {
    await handleEvent(delivery(fromCustomer({ mid: "m_photo", attachments: [{ type: "image", payload: { url: "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1" } }] })), ctx);
    await handleEvent(delivery(fromCustomer({ mid: "m_video", attachments: [{ type: "video", payload: { url: "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=2" } }] })), ctx);
    await handleEvent(delivery(fromCustomer({ mid: "m_voice", attachments: [{ type: "audio", payload: { url: "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=3" } }] })), ctx);
    // Meta sends the same webhook again: not downloaded twice.
    await handleEvent(delivery(fromCustomer({ mid: "m_photo", attachments: [{ type: "image", payload: { url: "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1" } }] })), ctx);
  } finally {
    console.log = quiet;
  }
  assert.deepEqual(client.calls.filter((c) => c[0] === "photo").map((c) => c[1]), ["https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1"], "only the photo, once");
  const byId = Object.fromEntries(store.conversationMessages(CUSTOMER, 20).map((m) => [m.id, m]));
  assert.match(byId.m_photo.media_id, /^igphoto-[0-9a-f]{32}$/);
  assert.deepEqual([byId.m_video.type, byId.m_video.media_id, byId.m_voice.type, byId.m_voice.media_id], ["video", null, "audio", null]);

  // The inbox shows it from Stem Chat's copy, without asking Meta.
  const get = async (path, shopStore = store) => {
    const res = { status: null, headers: {}, body: null, writeHead(s, h) { this.status = s; this.headers = h; }, end(b) { this.body = b; } };
    const fetchMedia = async () => { throw new Error("not asked of Meta"); };
    await handleInbox({ req: { method: "GET", headers: {} }, res, url: new URL(`http://x${path}`), readBody: async () => Buffer.alloc(0), ctx: { store: shopStore, getSettings: () => settings, fetchMedia } });
    return res;
  };
  const shown = await get(`/admin/media/${byId.m_photo.media_id}`);
  assert.deepEqual([shown.status, shown.headers["Content-Type"], Buffer.compare(shown.body, JPEG)], [200, "image/jpeg", 0]);
  const otherShop = database.forShop(database.createShop({ name: "Another Florist" }));
  assert.equal((await get(`/admin/media/${byId.m_photo.media_id}`, otherShop)).status, 404, "not another shop's");

  // Deleted with its message: by age, or with the conversation.
  store.deleteCustomer(CUSTOMER);
  assert.equal(store.photo(byId.m_photo.media_id), null);
  assert.equal((await get(`/admin/media/${byId.m_photo.media_id}`)).status, 404);
  store.saveMessage({ id: "m_old", waId: CUSTOMER, direction: "in", type: "image", body: null, at: new Date("2026-01-01T09:00:00Z") });
  assert.equal(store.savePhoto("m_old", { bytes: JPEG, mimeType: "image/jpeg" }), true);
  const oldId = store.conversationMessages(CUSTOMER, 5)[0].media_id;
  assert.ok(store.photo(oldId));
  store.deleteMessagesOlderThan(30);
  assert.equal(store.photo(oldId), null, "gone with the old message");
});

await test("a photo that can't be kept (download failed) shows as a 📷 Photo label, with no broken picture", async () => {
  const { ctx, store, client } = shopWithInstagram();
  const quiet = console.log;
  console.log = () => {};
  try {
    await handleEvent(delivery(fromCustomer({ mid: "m_photo_fail", attachments: [{ type: "image", payload: { url: "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=9" } }] })), ctx);
  } finally {
    console.log = quiet;
  }
  assert.equal(client.calls.filter((c) => c[0] === "photo").length, 1);
  const m = store.conversationMessages(CUSTOMER, 5).find((x) => x.id === "m_photo_fail");
  assert.deepEqual([m.type, m.media_id], ["image", null]);
});

await test("downloading a photo: only from Meta's servers, only images, at most 5 MB", async () => {
  const requests = [];
  const answer = ({ status = 200, type = "image/jpeg", length = null, bytes = Buffer.from([1, 2, 3]), url = "" } = {}) => async (u) => {
    requests.push(u);
    return {
      ok: status < 400,
      status,
      url: url || u,
      headers: new Headers({ "content-type": type, ...(length ? { "content-length": String(length) } : {}) }),
      body: { cancel: async () => {} },
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
    };
  };
  const warn = console.warn;
  console.warn = () => {};
  try {
    const good = await downloadPhoto("https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1", { fetch: answer() });
    assert.deepEqual([good.mimeType, [...good.bytes]], ["image/jpeg", [1, 2, 3]]);
    assert.ok(await downloadPhoto("https://scontent-lhr8-1.cdninstagram.com/v/p.jpg", { fetch: answer({ type: "image/png" }) }));

    const before = requests.length;
    assert.equal(await downloadPhoto("https://example.com/p.jpg", { fetch: answer() }), null, "not Meta's");
    assert.equal(await downloadPhoto("http://lookaside.fbsbx.com/p.jpg", { fetch: answer() }), null, "not https");
    assert.equal(await downloadPhoto("https://fbsbx.com.example.com/p.jpg", { fetch: answer() }), null, "a look-alike host");
    assert.equal(requests.length, before, "none of those are fetched");

    const url = "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1";
    assert.equal(await downloadPhoto(url, { fetch: answer({ type: "text/html" }) }), null, "not an image");
    assert.equal(await downloadPhoto(url, { fetch: answer({ type: "image/svg+xml" }) }), null, "not a photo type");
    assert.equal(await downloadPhoto(url, { fetch: answer({ status: 403 }) }), null, "link expired");
    assert.equal(await downloadPhoto(url, { fetch: answer({ length: 6 * 1024 * 1024 }) }), null, "says it's too big");
    assert.equal(await downloadPhoto(url, { fetch: answer({ bytes: Buffer.alloc(5 * 1024 * 1024 + 1) }) }), null, "is too big");
    assert.equal(await downloadPhoto(url, { fetch: answer({ url: "https://example.com/elsewhere.jpg" }) }), null, "redirected off Meta's servers");
    assert.equal(await downloadPhoto(url, { fetch: async () => { throw new Error("ECONNRESET"); } }), null, "unreachable");
  } finally {
    console.warn = warn;
  }
});

await test("the Instagram client builds Meta's Unified Login requests on graph.facebook.com with the Meta app", async () => {
  const requests = [];
  const fetch = async (url, init = {}) => {
    requests.push({ url: String(url), init });
    return { ok: true, status: 200, json: async () => (String(url).includes("oauth/access_token") ? { access_token: "SUAT", token_type: "bearer" } : { ok: 1 }) };
  };
  const client = createInstagramClient({ appId: "123", appSecret: "sec", configId: "cfg-9", graphVersion: "v24.0", fetch });
  assert.equal(client.configured, true);
  assert.equal(createInstagramClient({ appId: "123", appSecret: "sec" }).configured, false, "needs the configuration");
  const link = new URL(client.authorizeUrl({ redirectUri: "https://app.example/cb", state: "st" }));
  assert.equal(`${link.origin}${link.pathname}`, "https://www.facebook.com/v24.0/dialog/oauth");
  assert.deepEqual(Object.fromEntries(link.searchParams), {
    client_id: "123", config_id: "cfg-9", redirect_uri: "https://app.example/cb", response_type: "code", prompt: "login", state: "st",
  });
  const exchanged = await client.exchangeCode("code", "https://app.example/cb");
  assert.deepEqual(exchanged.data, { access_token: "SUAT", token_type: "bearer" });
  assert.equal(requests[0].url, "https://graph.facebook.com/v24.0/oauth/access_token?client_id=123&client_secret=sec&redirect_uri=https%3A%2F%2Fapp.example%2Fcb&code=code");
  await client.accounts("SUAT");
  assert.equal(requests.at(-1).url, "https://graph.facebook.com/v24.0/me/assigned_instagram_accounts?fields=id,username");
  await client.subscribe("17841", "SUAT");
  assert.equal(requests.at(-1).url, "https://graph.facebook.com/v24.0/17841/subscribed_apps?subscribed_fields=messages,comments");
  assert.equal(requests.at(-1).init.method, "POST");
  await client.send("17841", "SUAT", { recipient: { id: "1" }, message: { text: "hi" } });
  assert.equal(requests.at(-1).url, "https://graph.facebook.com/v24.0/17841/messages");
  assert.equal(requests.at(-1).init.headers.Authorization, "Bearer SUAT");
});

await test("npm run instagram-check says what the account and the app are subscribed to, without printing the token", async () => {
  const keyText = `k1:${newTokenKey()}`;
  const checkKeys = parseTokenKeys(keyText);
  const database = openDatabase(":memory:");
  const shopId = database.createShop({ name: "Boulevard Florists", status: "live" });
  database.saveInstagramConnection({ shopId, igUserId: IG_ACCOUNT, username: "daveonplanetearth", ...encryptToken("SECRET-SUAT", checkKeys, `instagram:${shopId}`) });
  const asked = [];
  const answers = {
    [`/${IG_ACCOUNT}/subscribed_apps`]: { data: [] },
    [`/${IG_ACCOUNT}/conversations`]: { data: [{ updated_time: "2026-11-24T17:00:00+0000", participants: { data: [{ id: IG_ACCOUNT, username: "daveonplanetearth" }, { id: "5", username: "stemchat.testuser" }] } }] },
    "/42/subscriptions": { data: [{ object: "whatsapp_business_account", fields: [{ name: "messages" }] }] },
    "/debug_token": { data: { app_id: "42", type: "SYSTEM_USER", is_valid: true, expires_at: 0, scopes: ["instagram_basic"], granular_scopes: [{ scope: "instagram_basic", target_ids: [IG_ACCOUNT] }] } },
  };
  const fetch = async (url, init = {}) => {
    const path = new URL(url).pathname.replace(/^\/v[\d.]+/, "");
    asked.push([path, init.method ?? "GET", init.headers?.Authorization]);
    return { ok: true, status: 200, json: async () => (init.method === "POST" ? { success: true } : answers[path] ?? { error: { message: "nope", code: 100 } }) };
  };
  const env = { TOKEN_KEYS: keyText, META_APP_ID: "42", APP_SECRET: "s", INSTAGRAM_CONFIG_ID: "c" };
  const lines = await checkInstagram({ database, shopId, env, fetch });
  const out = lines.join("\n");
  assert.match(out, /@daveonplanetearth[\s\S]*Last Instagram webhook received: never/);
  assert.match(out, /sends webhooks to NO apps: run again with subscribe after the shop ID/);
  assert.match(out, /No Instagram webhooks are set up on the app/);
  assert.doesNotMatch(out, /SECRET-SUAT/);
  assert.match(out, /The token: valid, SYSTEM_USER, expires never\n  Permissions: instagram_basic\n  instagram_basic: 17841400000000001 \(this account\)\n  instagram_manage_messages is MISSING/);
  assert.match(out, /Recent conversations Meta has for the account:\n  @stemchat\.testuser \(ID 5\), last message 2026-11-24T17:00:00\+0000/);
  assert.deepEqual(asked.map((a) => a[2]), ["Bearer 42|s", "Bearer SECRET-SUAT", "Bearer SECRET-SUAT", "Bearer SECRET-SUAT", "Bearer 42|s"], "the token and the app's settings are read with the app token");

  answers[`/${IG_ACCOUNT}/subscribed_apps`] = { data: [{ id: "42", name: "Stem Chat", subscribed_fields: ["messages", "messaging_seen"] }] };
  answers["/42/subscriptions"] = { data: [{ object: "instagram", callback_url: "https://x.ngrok/webhook", active: true, fields: [{ name: "messages" }] }] };
  const again = (await checkInstagram({ database, shopId, env, fetch, subscribe: true })).join("\n");
  assert.match(again, /Subscribed the account again: messages, comments/);
  assert.match(again, /Stem Chat \(this app\): messages, messaging_seen/);
  assert.match(again, /Instagram: https:\/\/x\.ngrok\/webhook, active\n  Fields: messages/);
  assert.deepEqual(await checkInstagram({ database, shopId: 99, env, fetch }), ["Shop 99 has no Instagram account connected."]);
});

await test("subscribing: a token without instagram_manage_comments is still subscribed to messages", async () => {
  const urls = [];
  const fetch = async (url) => {
    urls.push(url);
    const refuse = url.includes("comments");
    return { ok: !refuse, status: refuse ? 400 : 200, json: async () => (refuse ? { error: { message: "(#200) Requires instagram_manage_comments permission to manage the object", code: 200 } } : { success: true }) };
  };
  const client = createInstagramClient({ appId: "1", appSecret: "s", configId: "c", fetch });
  const reply = await client.subscribe("17841", "t");
  assert.deepEqual([reply.ok, reply.withoutComments], [true, true]);
  assert.match(urls[1], /subscribed_fields=messages$/);
});

await test("the fallback fetches new messages and handles them like webhooks: answered once, past chats left alone, our own echoes ignored", async () => {
  const messages = [];
  const client = fakeClient({
    conversations: () => ok({ data: [{ id: "conv-1", updated_time: messages.at(-1)?.created_time ?? "2026-11-24T09:00:00+0000" }] }),
    conversationMessages: () => ok({ id: "conv-1", messages: { data: [...messages].reverse() } }),
  });
  const { database, shopId, store, ctx } = shopWithInstagram({ client });
  const customer = { id: IGSID, username: "stemchat.testuser" };
  const shopAccount = { id: IG_ACCOUNT, username: "boulevardflorists" };
  const say = (id, text, at, from = customer, to = shopAccount) =>
    messages.push({ id, created_time: at.replace("Z", "+0000"), from, to: { data: [to] }, message: text });
  const poll = (at) => pollInstagram({ database, keys, client, ctx, now: () => new Date(at) });

  say("m_old", "An old chat", "2026-11-24T09:00:00Z");
  assert.deepEqual(await poll("2026-11-24T10:00:00Z"), { checked: 0, handled: 0 }, "the first poll only notes where to start");
  assert.equal(store.getKv("instagram_polled_until"), "2026-11-24T10:00:00.000Z");
  assert.deepEqual(await poll("2026-11-24T10:00:10Z"), { checked: 1, handled: 0 }, "past chats aren't answered");

  say("m_1", "Do you do weddings?", "2026-11-24T10:00:15Z");
  assert.deepEqual(await poll("2026-11-24T10:00:20Z"), { checked: 1, handled: 1 });
  const sends = () => client.calls.filter((c) => c[0] === "send");
  assert.equal(sends().length, 1);
  assert.match(sends()[0][3].message.text, /Congratulations!/);
  assert.equal(store.customerProfile(CUSTOMER).channel, "instagram");

  // Our reply comes back as a message from the shop: claimed, not taken as the team replying.
  say("m_out_1", sends()[0][3].message.text, "2026-11-24T10:00:21Z", shopAccount, customer);
  // The tapped quick reply comes back as its text, which answers the question.
  say("m_2", "Wedding", "2026-11-24T10:00:25Z");
  await poll("2026-11-24T10:00:30Z");
  assert.equal(store.getState(CUSTOMER).handover_until, null, "our own message didn't quieten the assistant");
  assert.match(sends().at(-1)[3].message.text, /What's the date/);
  assert.deepEqual(store.openEnquiries()[0].details.answers, { occasion: "Wedding" });

  // Nothing new: nothing sent again. A reply typed in the Instagram app counts as the team's.
  const before = sends().length;
  await poll("2026-11-24T10:00:40Z");
  assert.equal(sends().length, before);
  say("m_app", "Hi, it's Sally!", "2026-11-24T10:00:45Z", shopAccount, customer);
  await poll("2026-11-24T10:00:50Z");
  assert.ok(new Date(store.getState(CUSTOMER).handover_until) > new Date("2026-11-24T10:00:50Z"));
  assert.equal(database.activeInstagram(shopId).last_webhook_at, null, "fetching isn't counted as a webhook");
});

await test("checking DMs within Meta's limits: every minute when quiet, fast while a chat is active, every 5 with working webhooks, fast again if they miss one, never while paused", async () => {
  const messages = [];
  const client = fakeClient({
    conversations: () => ok({ data: [{ id: "conv-1", updated_time: messages.at(-1)?.created_time ?? "2026-11-24T09:00:00+0000" }] }),
    conversationMessages: () => ok({ id: "conv-1", messages: { data: [...messages].reverse() } }),
  });
  const { database, store, ctx } = shopWithInstagram({ client });
  const state = createPollState();
  let t = new Date("2026-11-25T12:00:00Z").getTime();
  const usage = createUsageMonitor({ now: () => t });
  const listings = () => client.calls.filter((c) => c[0] === "conversations").length;
  // The timer ticks every 10 seconds for `seconds`.
  const tick = async (seconds) => {
    for (let i = 0; i < seconds / 10; i++) {
      t += 10 * 1000;
      await pollInstagram({ database, keys, client, ctx, now: () => new Date(t), state, fast: 10 * 1000, usage });
    }
  };
  const quiet = [console.log, console.warn];
  console.log = console.warn = () => {};
  try {
    await pollInstagram({ database, keys, client, ctx, now: () => new Date(t), state, usage }); // notes where to start
    await tick(600);
    assert.ok(listings() >= 9 && listings() <= 10, `quiet: about every minute (${listings()} in 10 minutes)`);

    const before = listings();
    messages.push({ id: "m_1", created_time: new Date(t).toISOString().replace(/\.\d+Z$/, "+0000"), from: { id: IGSID }, to: { data: [{ id: IG_ACCOUNT }] }, message: "Do you do weddings?" });
    await tick(240);
    assert.ok(listings() - before >= 12, `active: every 10 seconds once it's seen (${listings() - before} in 4 minutes)`);

    // A real webhook arrives: from then on, a safety net every 5 minutes.
    const webhookCtx = { ...ctx, instagramSeen: () => {}, now: () => new Date(t) };
    await handleEvent(delivery(fromCustomer({ mid: "m_hook", text: "Hello again" }, t), IG_ACCOUNT), webhookCtx);
    assert.equal(store.getKv(WEBHOOK_KEYS.messages.seen), new Date(t).toISOString());
    const withHooks = listings();
    await tick(600);
    assert.ok(listings() - withHooks <= 2, `webhooks working: every 5 minutes (${listings() - withHooks} in 10 minutes)`);

    // Checking finds a customer's message the webhooks never brought: fast again.
    messages.push({ id: "m_missed", created_time: new Date(t - 2 * 60 * 1000).toISOString().replace(/\.\d+Z$/, "+0000"), from: { id: IGSID }, to: { data: [{ id: IG_ACCOUNT }] }, message: "Are you open Sunday?" });
    await tick(300);
    assert.ok(store.getKv(WEBHOOK_KEYS.messages.missed), "noted as missed by webhooks");
    const missed = listings();
    await tick(60);
    assert.ok(listings() - missed >= 5, "checked every 10 seconds again");

    // Meta's usage at 85%: no checks, except one every 5 minutes to see if it has fallen.
    usage.record(new Headers({ "x-app-usage": JSON.stringify({ call_count: 85 }) }));
    const paused = listings();
    await tick(290);
    assert.equal(listings(), paused, "none for 5 minutes");
    await tick(20);
    assert.equal(listings(), paused + 1, "then one");
    await tick(280);
    assert.equal(listings(), paused + 1, "not another for 5 minutes");
    // Its reply says usage has fallen: checking resumes at once.
    usage.record(new Headers({ "x-app-usage": JSON.stringify({ call_count: 30 }) }));
    const resumed = listings();
    await tick(60);
    assert.ok(listings() - resumed >= 1, "checking again");
  } finally {
    [console.log, console.warn] = quiet;
  }
});

await test("the Instagram client hands every response's headers to the usage monitor", async () => {
  const seen = [];
  const fetch = async () => new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "x-app-usage": JSON.stringify({ call_count: 42 }) } });
  const client = createInstagramClient({ appId: "1", appSecret: "s", configId: "c", fetch, onResponse: (headers, reply) => seen.push([headers.get("x-app-usage"), reply.ok]) });
  await client.conversations(IG_ACCOUNT, "t");
  assert.deepEqual(seen, [['{"call_count":42}', true]]);
});

await test("can Stem Chat see the DMs? warned on the Channels card if Meta lists none or message access is off; cleared once polling sees conversations", async () => {
  let listed = { data: [] };
  const client = fakeClient({ conversations: () => (typeof listed === "function" ? listed() : ok(listed)) });
  const { database, shopId, store, ctx } = shopWithInstagram({ client });
  const connection = database.activeInstagram(shopId);
  const card = (problem) =>
    renderConnectPage({ settings, shopStatus: "details_done", connection: null, attempt: null, configured: true, isOwner: true, instagram: { configured: true, connection, messagesProblem: problem } });

  assert.equal(await checkMessagesVisible({ database, client, shopId, igUserId: IG_ACCOUNT, token: "t" }), "no_conversations");
  const warned = card(messagesProblem(store));
  assert.match(warned, /id="instagram-messages-problem"[\s\S]*can't see this account's messages yet[\s\S]*choose a business portfolio/);
  assert.match(warned, /href="\/api\/instagram\/connect">Reconnect Instagram/);
  assert.doesNotMatch(card(null), /instagram-messages-problem/);

  listed = () => no("(#200) The account owner has disabled access to Instagram Direct Messaging Outside of Instagram App.", 200);
  assert.equal(await checkMessagesVisible({ database, client, shopId, igUserId: IG_ACCOUNT, token: "t" }), "access_off");
  assert.match(card(messagesProblem(store)), /Allow access to messages/);
  listed = () => no("An unexpected error has occurred", 2);
  assert.equal(await checkMessagesVisible({ database, client, shopId, igUserId: IG_ACCOUNT, token: "t" }), null);
  assert.equal(messagesProblem(store).kind, "access_off", "a busy Meta changes nothing");

  // Polling clears it as soon as Meta lists a conversation.
  listed = { data: [{ id: "conv-1", updated_time: "2026-11-25T08:00:00+0000" }] };
  const quiet = console.log;
  console.log = () => {};
  try {
    await pollInstagram({ database, keys, client, ctx, now: () => new Date("2026-11-25T12:00:00Z") });
    await pollInstagram({ database, keys, client, ctx, now: () => new Date("2026-11-25T12:00:10Z") });
  } finally {
    console.log = quiet;
  }
  assert.equal(messagesProblem(store), null);
});

await test("catching up after an outage: messages older than 10 minutes are saved for the inbox but the assistant doesn't answer them", async () => {
  const messages = [];
  const client = fakeClient({
    conversations: () => ok({ data: [{ id: "conv-1", updated_time: messages.at(-1)?.created_time ?? "2026-11-25T08:00:00+0000" }] }),
    conversationMessages: () => ok({ id: "conv-1", messages: { data: [...messages].reverse() } }),
  });
  const { database, store, ctx } = shopWithInstagram({ client });
  const poll = (at) => pollInstagram({ database, keys, client, ctx, now: () => new Date(at) });
  await poll("2026-11-25T08:21:00Z");
  messages.push({ id: "m_gap", created_time: "2026-11-25T09:30:00+0000", from: { id: IGSID, username: "stemchat.testuser" }, to: { data: [{ id: IG_ACCOUNT }] }, message: "Do you do weddings?" });
  assert.deepEqual(await poll("2026-11-25T11:00:00Z"), { checked: 1, handled: 1 });
  assert.equal(client.calls.filter((c) => c[0] === "send").length, 0, "not answered hours later");
  const saved = conversationDetail(store, CUSTOMER, { now: new Date("2026-11-25T11:00:00Z") }).messages.find((m) => m.body === "Do you do weddings?");
  assert.ok(saved, "it's in the inbox");
});

await test("on start-up, each connected account is subscribed again; a refusal is logged and David told, and red channels are skipped", async () => {
  const { database, shopId, client } = shopWithInstagram();
  const alerts = [];
  const quiet = console.log;
  console.log = () => {};
  try {
    assert.deepEqual(await resubscribeInstagram({ database, keys, client, alert: (kind, id, detail) => alerts.push({ kind, id, detail }) }), { subscribed: 1, failed: 0 });
    assert.deepEqual(client.calls.find((c) => c[0] === "subscribe").slice(0, 3), ["subscribe", IG_ACCOUNT, "IG-long"]);
    assert.equal(messagesProblem(database.forShop(shopId)).kind, "no_conversations", "start-up checks the DMs can be seen too");

    const refusing = fakeClient({ subscribe: no("Invalid OAuth access token", 190) });
    const warn = console.warn;
    console.warn = () => {};
    try {
      assert.deepEqual(await resubscribeInstagram({ database, keys, client: refusing, alert: (kind, id, detail) => alerts.push({ kind, id, detail }) }), { subscribed: 0, failed: 1 });
    } finally {
      console.warn = warn;
    }
    assert.deepEqual(alerts.map((a) => [a.kind, a.id]), [["instagram_subscribe_failed", shopId]]);
    assert.equal(database.activeInstagram(shopId).health, "green", "the connection is left as it is");

    database.setInstagramProblem(shopId, { health: "red", problem: "TOKEN_EXPIRED" });
    assert.deepEqual(await resubscribeInstagram({ database, keys, client }), { subscribed: 0, failed: 0 });
    assert.deepEqual(await resubscribeInstagram({ database, keys: null, client }), { subscribed: 0, failed: 0 }, "nothing without TOKEN_KEYS");
  } finally {
    console.log = quiet;
  }
});

console.log(`\n${passed} tests passed`);
