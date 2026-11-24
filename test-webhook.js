// Offline tests for the webhook: Meta's verification check, the signature check, and routing
// events to the customer conversation, the florist relay and the inbox. Run: npm test

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { newShopStore } from "./test-helpers.js";
import { handleEvent, handleWebhook, isFromMeta } from "./webhook.js";

const settings = JSON.parse(fs.readFileSync(new URL("./test-settings.json", import.meta.url), "utf8"));
const APP_SECRET = "test-app-secret";
const VERIFY_TOKEN = "test-verify-token";
const CUSTOMER = "447700900301";
const FLORIST = "447700900999";

const SHOP_NUMBER_ID = "pn.shop";

// A pretend shop (see shop-context.js): records what the webhook asks it to send.
function fakeShop(store, extra = {}) {
  const sent = [];
  const shop = {
    store,
    floristId: FLORIST,
    options: {},
    getSettings: () => settings,
    isEnabled: () => true,
    sendOutgoing: async (reply, defaultTo) => {
      sent.push({ ...reply, to: reply.to ?? defaultTo });
      return { ok: true };
    },
    ...extra,
  };
  return { shop, sent };
}

// A pretend server with one shop on SHOP_NUMBER_ID.
function fakeCtx(store, extra = {}) {
  const { shop, sent } = fakeShop(store, extra);
  return {
    sent,
    ctx: {
      verifyToken: VERIFY_TOKEN,
      appSecret: APP_SECRET,
      shopFor: (phoneNumberId) => (phoneNumberId === SHOP_NUMBER_ID ? shop : null),
    },
  };
}

const sign = (raw) => "sha256=" + crypto.createHmac("sha256", APP_SECRET).update(raw).digest("hex");

// Calls the webhook with a pretend request and response.
async function call(ctx, method, path, body = null, signature) {
  const raw = Buffer.from(body ? JSON.stringify(body) : "");
  const req = { method, headers: { "x-hub-signature-256": signature ?? sign(raw) } };
  const res = {
    status: null,
    body: null,
    writeHead(status) {
      this.status = status;
    },
    end(b) {
      this.body = b;
    },
  };
  const url = new URL(`http://localhost${path}`);
  const handled = await handleWebhook({ req, res, url, readBody: async () => raw, ctx });
  return { handled, status: res.status, body: res.body };
}

// The shape Meta posts for one change on a shop's number.
function event(value, phoneNumberId = SHOP_NUMBER_ID) {
  const metadata = { display_phone_number: "447700900100", phone_number_id: phoneNumberId };
  return {
    object: "whatsapp_business_account",
    entry: [{ id: "waba.1", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata, ...value } }] }],
  };
}

let counter = 0;
function textFrom(waId, text, name = "Emma Brown", phoneNumberId = SHOP_NUMBER_ID) {
  return event(
    {
      contacts: [{ wa_id: waId, profile: { name } }],
      messages: [{ from: waId, id: `wamid.in${++counter}`, type: "text", text: { body: text } }],
    },
    phoneNumberId
  );
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

// Keep the test output readable: the webhook logs every event.
const log = console.log;
const quiet = async (fn) => {
  console.log = console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.warn = log;
  }
};

await test("verification answers Meta's challenge only with the right token", async () => {
  const { ctx } = fakeCtx(newShopStore());
  const ok = await quiet(() =>
    call(ctx, "GET", `/webhook?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=12345`)
  );
  assert.deepEqual([ok.handled, ok.status, ok.body], [true, 200, "12345"]);
  const bad = await quiet(() => call(ctx, "GET", "/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1"));
  assert.equal(bad.status, 403);
});

await test("other paths are left for the rest of the server", async () => {
  const { ctx } = fakeCtx(newShopStore());
  const r = await call(ctx, "GET", "/shop");
  assert.equal(r.handled, false);
  assert.equal(r.status, null);
});

await test("signatures are checked against the app secret", () => {
  const raw = Buffer.from('{"entry":[]}');
  assert.equal(isFromMeta(APP_SECRET, sign(raw), raw), true);
  assert.equal(isFromMeta("another-secret", sign(raw), raw), false);
  assert.equal(isFromMeta(APP_SECRET, "", raw), false);
  assert.equal(isFromMeta(APP_SECRET, undefined, raw), false);
});

await test("a badly signed event is refused and nothing is saved or sent", async () => {
  const store = newShopStore();
  const { ctx, sent } = fakeCtx(store);
  const r = await quiet(() => call(ctx, "POST", "/webhook", textFrom(CUSTOMER, "hello"), "sha256=forged"));
  assert.equal(r.status, 401);
  assert.equal(sent.length, 0);
  assert.equal(store.conversationMessages(CUSTOMER).length, 0);
});

await test("a signed customer message gets 200, is saved and answered", async () => {
  const store = newShopStore();
  const { ctx, sent } = fakeCtx(store);
  const r = await quiet(() => call(ctx, "POST", "/webhook", textFrom(CUSTOMER, "hello")));
  assert.deepEqual([r.handled, r.status], [true, 200]);
  assert.equal(store.customerName(CUSTOMER), "Emma Brown");
  assert.ok(store.conversationMessages(CUSTOMER).some((m) => m.direction === "in" && m.body === "hello"));
  assert.ok(sent.length > 0);
  assert.ok(sent.every((reply) => reply.to === CUSTOMER));
});

await test("other methods get 405", async () => {
  const { ctx } = fakeCtx(newShopStore());
  const r = await call(ctx, "PUT", "/webhook");
  assert.equal(r.status, 405);
});

await test("the florist's messages go to the florist relay, not the customer conversation", async () => {
  const store = newShopStore();
  const { ctx } = fakeCtx(store);
  await quiet(() => handleEvent(textFrom(FLORIST, "hi", "Sally"), ctx));
  assert.equal(store.customerName(FLORIST), null);
  assert.ok(store.lastInboundAt(FLORIST));
  assert.equal(store.conversationMessages(FLORIST)[0].sender, "florist");
});

await test("when switched off, customer messages are saved but nothing is sent", async () => {
  const store = newShopStore();
  const { ctx, sent } = fakeCtx(store, { isEnabled: () => false });
  await quiet(() => handleEvent(textFrom(CUSTOMER, "hello"), ctx));
  assert.equal(sent.length, 0);
  assert.equal(store.conversationMessages(CUSTOMER).length, 1);
});

await test("a message Meta delivers twice is handled once", async () => {
  const store = newShopStore();
  const { ctx, sent } = fakeCtx(store);
  const once = textFrom(CUSTOMER, "hello");
  await quiet(() => handleEvent(once, ctx));
  const repliesAfterFirst = sent.length;
  await quiet(() => handleEvent(once, ctx));
  assert.equal(sent.length, repliesAfterFirst);
  assert.equal(store.conversationMessages(CUSTOMER).filter((m) => m.direction === "in").length, 1);
});

await test("replies typed in the WhatsApp Business app are recorded once, as the team", async () => {
  const store = newShopStore();
  const { ctx, sent } = fakeCtx(store);
  const echo = event({
    message_echoes: [{ from: "447700900100", to: CUSTOMER, id: "wamid.echo1", timestamp: "1792486800", type: "text", text: { body: "See you at 3" } }],
  });
  await quiet(() => handleEvent(echo, ctx));
  await quiet(() => handleEvent(echo, ctx));
  const messages = store.conversationMessages(CUSTOMER);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].sender, "team");
  assert.equal(sent.length, 0);
});

await test("a reply typed in the app is marked as from the app and quiets the assistant for the shop's quiet hours", async () => {
  const store = newShopStore();
  const { ctx } = fakeCtx(store, { getSettings: () => ({ ...settings, quietHoursAfterReply: 3 }) });
  const before = Date.now();
  await quiet(() => handleEvent(event({ message_echoes: [{ from: "447700900100", to: CUSTOMER, id: "wamid.echo9", type: "text", text: { body: "Hi!" } }] }), ctx));
  const [message] = store.conversationMessages(CUSTOMER);
  assert.deepEqual([message.sender, message.origin], ["team", "app"]);
  const quietFor = new Date(store.getState(CUSTOMER).handover_until).getTime() - before;
  assert.ok(quietFor >= 3 * 3600_000 - 1000 && quietFor <= 3 * 3600_000 + 1000);
});

await test("two deliveries for the same chat at once are handled in turn, so replies don't overtake each other", async () => {
  const store = newShopStore();
  const { ctx, sent } = fakeCtx(store, {
    // A slow postcode lookup: without handling the chat in turn, the second message overtakes it.
    deliveryLookups: {
      postcode: async (pc) => (await new Promise((r) => setTimeout(r, 50)), { postcode: pc, outcode: "RH13", area: "Horsham" }),
      outcode: async () => null,
    },
  });
  await quiet(() => Promise.all([handleEvent(textFrom(CUSTOMER, "Can you deliver to RH13 1EE?"), ctx), handleEvent(textFrom(CUSTOMER, "thanks"), ctx)]));
  const toCustomer = sent.filter((r) => r.to === CUSTOMER);
  assert.match(toCustomer[0].body ?? "", /deliver/i, "the delivery answer comes first");
  assert.ok(toCustomer.filter((r) => r.kind === "list").length <= 1, "at most one welcome menu");
});

await test("delivery statuses are logged without saving or sending anything", async () => {
  const store = newShopStore();
  const { ctx, sent } = fakeCtx(store);
  await quiet(() =>
    handleEvent(event({ statuses: [{ id: "wamid.out1", status: "failed", errors: [{ code: 131047 }] }, { id: "wamid.out2", status: "read" }] }), ctx)
  );
  assert.equal(sent.length, 0);
  assert.equal(store.conversationList({ since: new Date(0) }).length, 0);
});

await test("each event goes to the shop whose number it was sent to", async () => {
  const a = fakeShop(newShopStore("Petal & Stem"));
  const b = fakeShop(newShopStore("Boulevard"));
  const ctx = { shopFor: (id) => ({ "pn.a": a.shop, "pn.b": b.shop })[id] ?? null };
  await quiet(() => handleEvent(textFrom(CUSTOMER, "hello A", "Emma", "pn.a"), ctx));
  await quiet(() => handleEvent(textFrom(CUSTOMER, "hello B", "Emma", "pn.b"), ctx));
  assert.deepEqual(a.shop.store.conversationMessages(CUSTOMER).filter((m) => m.direction === "in").map((m) => m.body), ["hello A"]);
  assert.deepEqual(b.shop.store.conversationMessages(CUSTOMER).filter((m) => m.direction === "in").map((m) => m.body), ["hello B"]);
  assert.ok(a.sent.length > 0 && b.sent.length > 0);
});

await test("a failure for one shop doesn't stop another shop's event in the same delivery", async () => {
  const broken = fakeShop(newShopStore("Petal & Stem"), {
    sendOutgoing: async () => {
      throw new Error("fetch failed");
    },
  });
  const ok = fakeShop(newShopStore("Boulevard"));
  const ctx = { shopFor: (id) => ({ "pn.a": broken.shop, "pn.b": ok.shop })[id] ?? null };
  const both = textFrom(CUSTOMER, "hello A", "Emma", "pn.a");
  both.entry.push(...textFrom(CUSTOMER, "hello B", "Emma", "pn.b").entry);
  const error = console.error;
  console.error = () => {};
  try {
    await quiet(() => handleEvent(both, ctx));
  } finally {
    console.error = error;
  }
  assert.ok(ok.sent.length > 0);
  assert.equal(ok.shop.store.conversationMessages(CUSTOMER)[0].body, "hello B");
});

await test("events for unknown numbers, or with no number, are ignored", async () => {
  const store = newShopStore();
  const { ctx, sent } = fakeCtx(store);
  await quiet(() => handleEvent(textFrom(CUSTOMER, "hello", "Emma", "pn.unknown"), ctx));
  const noMetadata = textFrom(CUSTOMER, "hello");
  delete noMetadata.entry[0].changes[0].value.metadata;
  await quiet(() => handleEvent(noMetadata, ctx));
  assert.equal(sent.length, 0);
  assert.equal(store.conversationMessages(CUSTOMER).length, 0);
});

console.log(`\n${passed} tests passed`);
