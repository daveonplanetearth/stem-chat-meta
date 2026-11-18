// Offline tests for the database. Uses an in-memory database. Run: npm test

import assert from "node:assert/strict";
import { openDatabase } from "./store.js";
import { newShopStore } from "./test-helpers.js";

const store = newShopStore();
let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("saves and updates customers", () => {
  store.upsertCustomer("447700900001", "Emma", new Date("2026-10-20T09:00:00Z"));
  store.upsertCustomer("447700900001", "Emma B", new Date("2026-10-21T09:00:00Z"));
  store.saveMessage({ id: "m1", waId: "447700900001", direction: "in", type: "text", body: "Hello" });
  assert.equal(store.recentMessages(1)[0].name, "Emma B");
});

test("saves messages in order and ignores duplicates from Meta retries", () => {
  assert.equal(store.saveMessage({ id: "m2", waId: "447700900001", direction: "out", type: "text", body: "Hi Emma!" }), true);
  assert.equal(store.saveMessage({ id: "m2", waId: "447700900001", direction: "out", type: "text", body: "Hi Emma!" }), false);
  const rows = store.recentMessages(10);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].body, "Hi Emma!");
  assert.equal(rows[0].direction, "out");
});

test("conversation state starts empty", () => {
  assert.deepEqual(store.getState("447700900099"), {
    awaiting: null,
    last_greeting_at: null,
    handover_until: null,
    handover_reason: null,
  });
});

test("handover can be set, cleared and reset", () => {
  store.setHandover("447700900004", "wedding", new Date("2026-10-21T09:00:00Z"));
  assert.equal(store.getState("447700900004").handover_reason, "wedding");
  assert.equal(store.getState("447700900004").handover_until, "2026-10-21T09:00:00.000Z");
  store.clearHandover("447700900004");
  assert.equal(store.getState("447700900004").handover_until, null);
  store.setAwaiting("447700900004", "postcode");
  store.resetConversation("447700900004");
  assert.equal(store.getState("447700900004").awaiting, null);
});

test("remembers what we're waiting for", () => {
  store.setAwaiting("447700900001", "postcode");
  assert.equal(store.getState("447700900001").awaiting, "postcode");
  store.setAwaiting("447700900001", null);
  assert.equal(store.getState("447700900001").awaiting, null);
});

test("greeting time and awaiting are kept independently", () => {
  store.setAwaiting("447700900002", "postcode");
  store.markGreeted("447700900002", new Date("2026-10-20T09:00:00Z"));
  const state = store.getState("447700900002");
  assert.equal(state.awaiting, "postcode");
  assert.equal(state.last_greeting_at, "2026-10-20T09:00:00.000Z");
});

test("deletes old messages only", () => {
  store.saveMessage({ id: "old", waId: "447700900003", direction: "in", type: "text", body: "Old", at: new Date("2026-08-01T09:00:00Z") });
  const removed = store.deleteMessagesOlderThan(30, new Date("2026-10-24T09:00:00Z"));
  assert.equal(removed, 1);
  assert.ok(store.recentMessages(10).every((row) => row.body !== "Old"));
});

store.close();

test("two shops with the same customer never see each other's data", () => {
  const database = openDatabase(":memory:");
  const a = database.forShop(database.createShop({ name: "Petal & Stem" }));
  const b = database.forShop(database.createShop({ name: "Boulevard" }));
  const emma = "447700900001";

  a.upsertCustomer(emma, "Emma at A");
  a.saveMessage({ id: "wamid.same", waId: emma, direction: "in", type: "text", body: "For A" });
  a.setAwaiting(emma, "postcode");
  a.setKv("whatsapp_enabled", "false");
  const enquiryId = a.createEnquiry({ waId: emma, type: "wedding" });
  a.saveRelay("alert.1", emma, enquiryId);

  // The same message ID from Meta can arrive for both shops.
  assert.equal(b.saveMessage({ id: "wamid.same", waId: emma, direction: "in", type: "text", body: "For B" }), true);
  assert.equal(b.customerName(emma), null);
  assert.deepEqual(b.conversationMessages(emma).map((m) => m.body), ["For B"]);
  assert.equal(b.getState(emma).awaiting, null);
  assert.equal(b.getKv("whatsapp_enabled"), null);
  assert.equal(b.getEnquiry(enquiryId), null);
  assert.equal(b.openEnquiries().length, 0);
  assert.equal(b.findRelay("alert.1"), null);

  b.deleteCustomer(emma);
  assert.deepEqual(a.conversationMessages(emma).map((m) => m.body), ["For A"]);
  assert.equal(a.customerName(emma), "Emma at A");
  database.close();
});

test("shop settings are saved whole, keep unknown fields, and rename the shop", () => {
  const database = openDatabase(":memory:");
  const store = database.forShop(database.createShop({ name: "Petal & Stem" }));
  assert.equal(store.getSettings(), null);
  const settings = {
    shopName: "Petal and Stem",
    town: "Horsham",
    openingHours: { Monday: null, Tuesday: { open: "08:30", close: "17:30" } },
    closedDays: ["Monday"],
    deliveryZones: [{ name: "Horsham", outcodes: ["RH12"], charge: 5 }],
    quickReplies: ["Thanks!"],
    products: [{ name: "Hand-tied bouquet", from: 35 }],
    quietHoursAfterReply: 6,
  };
  store.saveSettings(settings);
  assert.deepEqual(store.getSettings(), settings);
  assert.equal(database.getShop(store.shopId).name, "Petal and Stem");
  store.saveSettings({ ...settings, quickReplies: [] });
  assert.deepEqual(store.getSettings().quickReplies, []);
  database.close();
});

test("a store can only be opened for a shop that exists", () => {
  const database = openDatabase(":memory:");
  assert.throws(() => database.forShop(1), /No shop with id 1/);
  assert.equal(database.firstShopId("Petal & Stem"), 1);
  assert.equal(database.firstShopId("Ignored"), 1);
  assert.equal(database.getShop(1).name, "Petal & Stem");
  database.close();
});

test("connections: one active per shop, found by phone number ID, token removed on disconnect", () => {
  const database = openDatabase(":memory:");
  const shop = database.createShop({ name: "Petal & Stem" });
  const other = database.createShop({ name: "Boulevard" });
  const connection = { wabaId: "waba.1", phoneNumberId: "pn.1", tokenEncrypted: "sealed", keyId: "k1" };

  database.saveConnection({ shopId: shop, ...connection });
  assert.equal(database.connectionForNumber("pn.1").shop_id, shop);
  assert.throws(() => database.saveConnection({ shopId: other, ...connection }), /UNIQUE/);

  assert.equal(database.disconnect(shop), true);
  assert.equal(database.activeConnection(shop), null);
  assert.equal(database.connectionForNumber("pn.1"), null);
  database.saveConnection({ shopId: other, ...connection });
  assert.equal(database.connectionForNumber("pn.1").shop_id, other);
  database.close();
});

console.log(`\n${passed} tests passed`);
