// Offline tests for sending: each shop sends with its own number and token, and a shop that
// can't send doesn't stop the others. Uses a pretend fetch, so Meta is never called. Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import { openShop } from "./shop-context.js";
import { openDatabase } from "./store.js";
import { encryptToken, newTokenKey, parseTokenKeys } from "./tokens.js";
import { createSender } from "./whatsapp.js";

const settings = JSON.parse(fs.readFileSync(new URL("./test-settings.json", import.meta.url), "utf8"));
const CUSTOMER = "447700900301";
const keys = parseTokenKeys(`k1:${newTokenKey()}`);
const config = { graphVersion: "v23.0", flowMode: "draft", templateLanguage: "en_GB", greetingGapHours: 12 };

// A pretend Meta: records each request and answers with a new message ID.
function fakeMeta() {
  const requests = [];
  const fetch = async (url, init = {}) => {
    requests.push({ url, auth: init.headers?.Authorization, body: init.body ? JSON.parse(init.body) : null });
    return { ok: true, json: async () => ({ messages: [{ id: `wamid.out${requests.length}` }] }) };
  };
  return { requests, fetch };
}

// A database with a shop connected to `phoneNumberId` with `token`.
function connectedShop(database, name, phoneNumberId, token) {
  const shopId = database.createShop({ name, status: "live" });
  database.forShop(shopId).saveSettings({ ...settings, shopName: name });
  database.saveConnection({ shopId, wabaId: `waba.${phoneNumberId}`, phoneNumberId, ...encryptToken(token, keys, shopId) });
  return shopId;
}

const quietly = async (fn) => {
  const error = console.error;
  const log = console.log;
  console.error = console.log = () => {};
  try {
    return await fn();
  } finally {
    console.error = error;
    console.log = log;
  }
};

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("a message is sent from the shop's own number with its own token, and saved", async () => {
  const database = openDatabase(":memory:");
  const store = database.forShop(database.createShop({ name: "Petal & Stem" }));
  const meta = fakeMeta();
  const { sendOutgoing } = createSender({ store, phoneNumberId: "pn.a", accessToken: "token-a", fetch: meta.fetch });
  const result = await quietly(() => sendOutgoing({ kind: "text", body: "Hello" }, CUSTOMER));
  assert.deepEqual(result, { ok: true, id: "wamid.out1" });
  assert.equal(meta.requests[0].url, "https://graph.facebook.com/v23.0/pn.a/messages");
  assert.equal(meta.requests[0].auth, "Bearer token-a");
  assert.equal(meta.requests[0].body.to, CUSTOMER);
  assert.equal(store.conversationMessages(CUSTOMER)[0].body, "Hello");
});

await test("a link message is sent with its button (Open in Google Maps), and saved with its text", async () => {
  const database = openDatabase(":memory:");
  const store = database.forShop(database.createShop({ name: "Petal & Stem" }));
  const meta = fakeMeta();
  const { sendOutgoing } = createSender({ store, phoneNumberId: "pn.a", accessToken: "token-a", fetch: meta.fetch });
  const url = "https://www.google.com/maps/search/?api=1&query=RH12%201EE";
  await quietly(() => sendOutgoing({ kind: "link", body: "You'll find us at RH12 1EE.", button: "Open in Google Maps", url }, CUSTOMER));
  assert.deepEqual(meta.requests[0].body.interactive, {
    type: "cta_url",
    body: { text: "You'll find us at RH12 1EE." },
    action: { name: "cta_url", parameters: { display_text: "Open in Google Maps", url } },
  });
  assert.equal(store.conversationMessages(CUSTOMER)[0].body, "You'll find us at RH12 1EE.");
});

await test("without a token nothing is sent to Meta", async () => {
  const database = openDatabase(":memory:");
  const store = database.forShop(database.createShop({ name: "Petal & Stem" }));
  const meta = fakeMeta();
  const { sendOutgoing } = createSender({ store, phoneNumberId: null, accessToken: null, fetch: meta.fetch });
  const result = await quietly(() => sendOutgoing({ kind: "text", body: "Hello" }, CUSTOMER));
  assert.equal(result.ok, false);
  assert.equal(meta.requests.length, 0);
  assert.equal(store.conversationMessages(CUSTOMER).length, 0);
});

await test("Meta being unreachable is a failed send, not a crash", async () => {
  const database = openDatabase(":memory:");
  const store = database.forShop(database.createShop({ name: "Petal & Stem" }));
  const unreachable = async () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
  };
  const { sendOutgoing } = createSender({ store, phoneNumberId: "pn.a", accessToken: "token-a", fetch: unreachable });
  const result = await quietly(() => sendOutgoing({ kind: "text", body: "Hello" }, CUSTOMER));
  assert.equal(result.ok, false);
  assert.equal(store.conversationMessages(CUSTOMER).length, 0);
});

await test("two shops each send with their own number and token", async () => {
  const database = openDatabase(":memory:");
  const a = connectedShop(database, "Petal & Stem", "pn.a", "token-a");
  const b = connectedShop(database, "Boulevard", "pn.b", "token-b");
  const meta = fakeMeta();
  const shopA = openShop({ database, shopId: a, keys, config, fetch: meta.fetch });
  const shopB = openShop({ database, shopId: b, keys, config, fetch: meta.fetch });
  assert.equal(shopA.connected && shopB.connected, true);

  await quietly(() => shopA.sendOutgoing({ kind: "text", body: "From A" }, CUSTOMER));
  await quietly(() => shopB.sendOutgoing({ kind: "text", body: "From B" }, CUSTOMER));
  assert.deepEqual(
    meta.requests.map((r) => [r.url.split("/").at(-2), r.auth]),
    [["pn.a", "Bearer token-a"], ["pn.b", "Bearer token-b"]]
  );
  assert.deepEqual(shopA.store.conversationMessages(CUSTOMER).map((m) => m.body), ["From A"]);
  assert.deepEqual(shopB.store.conversationMessages(CUSTOMER).map((m) => m.body), ["From B"]);
});

await test("a shop whose token can't be read stays up but can't send", async () => {
  const database = openDatabase(":memory:");
  const shopId = connectedShop(database, "Petal & Stem", "pn.a", "token-a");
  const meta = fakeMeta();
  const wrongKeys = parseTokenKeys(`k9:${newTokenKey()}`);
  const shop = await quietly(() => openShop({ database, shopId, keys: wrongKeys, config, fetch: meta.fetch }));
  assert.equal(shop.connected, false);
  assert.match(shop.problem, /can't send/);
  const result = await quietly(() => shop.sendOutgoing({ kind: "text", body: "Hello" }, CUSTOMER));
  assert.equal(result.ok, false);
  assert.equal(meta.requests.length, 0);
});

await test("a shop's florist phone and templates come from its own records; old Flow IDs aren't used", async () => {
  const database = openDatabase(":memory:");
  const shopId = database.createShop({ name: "Petal & Stem" });
  database.forShop(shopId).saveSettings({ ...settings, floristAlertPhone: "447700900999" });
  database.saveConnection({
    shopId, wabaId: "waba.a", phoneNumberId: "pn.a", ...encryptToken("token-a", keys, shopId),
    flowIds: { wedding: "flow.w" }, templateNames: { customerFollowUp: "follow_up" },
  });
  const shop = openShop({ database, shopId, keys, config, fetch: fakeMeta().fetch });
  assert.equal(shop.floristId, "447700900999");
  assert.equal(shop.options.floristEnabled, true);
  assert.equal(shop.options.flows, undefined, "WhatsApp forms were removed");
  assert.equal(shop.options.followUpTemplate, "follow_up");
});

console.log(`\n${passed} tests passed`);
