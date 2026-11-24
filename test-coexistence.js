// Offline tests for the coexistence webhooks (B3): imported history, contact names, Meta
// disconnecting and reconnecting a number, and template approvals. The payloads follow the
// examples in Meta's webhook reference. Run: npm test

import assert from "node:assert/strict";
import { accountUpdateWaba, applyAccountUpdate, applyContactSync, applyTemplateStatus, importHistory } from "./coexistence.js";
import { openShop } from "./shop-context.js";
import { openDatabase } from "./store.js";
import { newShopStore } from "./test-helpers.js";
import { encryptToken, newTokenKey, parseTokenKeys } from "./tokens.js";
import { handleEvent } from "./webhook.js";

const BUSINESS = "15550783881";
const CUSTOMER = "16505551234";
const metadata = { display_phone_number: BUSINESS, phone_number_id: "106540352242922" };

// Meta's history example: two messages from the business (one a photo placeholder), one from the customer.
const historyValue = {
  messaging_product: "whatsapp",
  metadata,
  history: [
    {
      metadata: { phase: 0, chunk_order: 1, progress: 100 },
      threads: [
        {
          id: CUSTOMER,
          messages: [
            { from: BUSINESS, id: "wamid.h1", timestamp: "1739230955", type: "text", text: { body: "Here's the info you requested!" }, history_context: { status: "read" } },
            { from: BUSINESS, id: "wamid.h2", timestamp: "1739230970", type: "media_placeholder", history_context: { status: "played" } },
            { from: CUSTOMER, id: "wamid.h3", timestamp: "1739230971", type: "text", text: { body: "Thanks!" }, history_context: { status: "read" } },
          ],
        },
        { id: "120363000000000000@g.us", messages: [{ from: BUSINESS, id: "wamid.group", timestamp: "1739230955", type: "text", text: { body: "Group" } }] },
      ],
    },
  ],
};

const quiet = async (fn) => {
  const { log, warn, error } = console;
  console.log = console.warn = console.error = () => {};
  try {
    return await fn();
  } finally {
    Object.assign(console, { log, warn, error });
  }
};

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("history: past chats come in as history, the right way round, text only, without group chats", () => {
  const store = newShopStore();
  const result = importHistory(store, historyValue);
  assert.deepEqual(result, { imported: 3, declined: false, complete: true });
  const messages = store.conversationMessages(CUSTOMER);
  assert.deepEqual(messages.map((m) => [m.direction, m.sender, m.origin]), [["out", "team", "history"], ["out", "team", "history"], ["in", "customer", "history"]]);
  assert.equal(messages[0].body, "Here's the info you requested!");
  assert.match(messages[1].body, /not imported/);
  assert.equal(messages[0].created_at, new Date(1739230955 * 1000).toISOString());
  assert.equal(store.conversationMessages("120363000000000000").length, 0);
  assert.deepEqual(importHistory(store, historyValue), { imported: 0, declined: false, complete: true }, "a resent chunk adds nothing");
});

await test("history: a shop that chose not to share past chats is noted, and nothing is imported", () => {
  const store = newShopStore();
  const declined = {
    messaging_product: "whatsapp",
    metadata,
    history: [{ errors: [{ code: 2593109, title: "History sync is turned off by the business from the WhatsApp Business App" }] }],
  };
  assert.deepEqual(importHistory(store, declined), { imported: 0, declined: true, complete: false });
});

await test("contacts: names from the shop's phone are saved; removals leave the name", () => {
  const store = newShopStore();
  const sync = (action, contact) => ({ messaging_product: "whatsapp", metadata, state_sync: [{ type: "contact", contact, action, metadata: { timestamp: "1739230955" } }] });
  assert.equal(applyContactSync(store, sync("add", { full_name: "Pablo Morales", first_name: "Pablo", phone_number: CUSTOMER })), 1);
  assert.equal(store.customerName(CUSTOMER), "Pablo Morales");
  assert.equal(applyContactSync(store, sync("remove", { phone_number: CUSTOMER })), 0);
  assert.equal(store.customerName(CUSTOMER), "Pablo Morales");
});

// A connected shop on a number, through the real webhook routing, with a pretend sender.
function connectedShop() {
  const database = openDatabase(":memory:");
  const keys = parseTokenKeys(`k1:${newTokenKey()}`);
  const shopId = database.createShop({ name: "Boulevard", status: "live" });
  database.forShop(shopId).saveSettings({ shopName: "Boulevard", openingHours: {}, closedDays: [] });
  database.saveConnection({ shopId, wabaId: "980198427658004", phoneNumberId: metadata.phone_number_id, ...encryptToken("token", keys, shopId) });
  const sent = [];
  const alerts = [];
  const shops = new Map();
  const shopContext = (id) => {
    if (!shops.has(id)) {
      const s = openShop({ database, shopId: id, keys, config: {}, fetch: async () => ({ ok: true, json: async () => ({ messages: [{ id: "x" }] }) }) });
      shops.set(id, { ...s, sendOutgoing: async (reply, to) => (sent.push({ ...reply, to: reply.to ?? to }), { ok: true }) });
    }
    return shops.get(id);
  };
  const ctx = {
    shopFor: (pn) => (database.connectionForNumber(pn) ? shopContext(database.connectionForNumber(pn).shop_id) : null),
    shopIdForWaba: (waba) => database.connectionForWaba(waba)?.shop_id ?? null,
    accountEvent: (field, id, value) => {
      (field === "account_update" ? applyAccountUpdate : applyTemplateStatus)(database, id, value, { alert: (kind, sid, detail) => alerts.push({ kind, detail }) });
      shops.delete(id);
    },
    historyImported: (id, r) => r.declined && database.shopEvent(id, "history_declined"),
  };
  const deliver = (field, value, entryId = "102290129340398") =>
    quiet(() => handleEvent({ object: "whatsapp_business_account", entry: [{ id: entryId, changes: [{ field, value }] }] }, ctx));
  return { database, shopId, sent, alerts, deliver, shopContext };
}

await test("history and its follow-up photos never get replies, though they look like messages", async () => {
  const s = connectedShop();
  await s.deliver("history", historyValue);
  await s.deliver("history", {
    messaging_product: "whatsapp",
    metadata,
    messages: [{ from: CUSTOMER, id: "wamid.photo", timestamp: "1738796547", type: "image", image: { caption: "Black Prince echeveria", mime_type: "image/jpeg", id: "24230790383178626" } }],
  });
  assert.equal(s.sent.length, 0);
  assert.equal(s.database.forShop(s.shopId).conversationMessages(CUSTOMER).length, 3);
});

await test("Meta disconnecting the number turns it red, stops sending and alerts David; reconnecting restores it", async () => {
  const s = connectedShop();
  assert.equal(accountUpdateWaba({ event: "PARTNER_REMOVED", waba_info: { waba_id: "980198427658004" } }, "2949482758682047"), "980198427658004");
  await s.deliver(
    "account_update",
    { event: "PARTNER_REMOVED", waba_info: { waba_id: "980198427658004", owner_business_id: "2329417887457253" }, disconnection_info: { reason: "PRIMARY_INACTIVITY", initiated_by: "SYSTEM" } },
    "2949482758682047"
  );
  const connection = s.database.activeConnection(s.shopId);
  assert.deepEqual([connection.health, connection.problem, connection.status_before_problem], ["red", "PRIMARY_INACTIVITY", "live"]);
  assert.equal(s.database.getShop(s.shopId).status, "disconnected");
  assert.equal(s.alerts[0].kind, "disconnected");
  assert.equal(s.shopContext(s.shopId).connected, false, "nothing is sent while it's disconnected");

  await s.deliver("account_update", { event: "ACCOUNT_RECONNECTED" }, "980198427658004");
  const back = s.database.activeConnection(s.shopId);
  assert.deepEqual([back.health, back.problem], ["green", null]);
  assert.equal(s.database.getShop(s.shopId).status, "live");
  assert.equal(s.shopContext(s.shopId).connected, true);
  assert.deepEqual(s.database.shopEvents(s.shopId).map((e) => e.event), ["whatsapp_disconnected", "whatsapp_reconnected"]);
});

await test("an offboarded account is disconnected too; events for unknown accounts are ignored", async () => {
  const s = connectedShop();
  await s.deliver("account_update", { event: "ACCOUNT_OFFBOARDED" }, "980198427658004");
  assert.equal(s.database.activeConnection(s.shopId).problem, "ACCOUNT_OFFBOARDED");
  const other = connectedShop();
  await other.deliver("account_update", { event: "ACCOUNT_OFFBOARDED" }, "999");
  assert.equal(other.database.activeConnection(other.shopId).health, "green");
});

await test("template approvals are recorded; a rejection alerts David", async () => {
  const s = connectedShop();
  await s.deliver("message_template_status_update", { event: "APPROVED", message_template_id: 1, message_template_name: "order_ready", message_template_language: "en_GB", reason: "NONE" }, "980198427658004");
  await s.deliver("message_template_status_update", { event: "REJECTED", message_template_id: 2, message_template_name: "delivery_confirmation", message_template_language: "en_GB", reason: "INVALID_FORMAT" }, "980198427658004");
  const statuses = s.database.activeConnection(s.shopId).templateStatus;
  assert.equal(statuses.order_ready.status, "APPROVED");
  assert.equal(statuses.order_ready.reason, null);
  assert.deepEqual([statuses.delivery_confirmation.status, statuses.delivery_confirmation.reason], ["REJECTED", "INVALID_FORMAT"]);
  assert.equal(s.alerts.length, 1);
  assert.match(s.alerts[0].detail, /delivery_confirmation is REJECTED \(INVALID_FORMAT\)/);
});

await test("a declined history share is noted against the shop", async () => {
  const s = connectedShop();
  await s.deliver("history", { messaging_product: "whatsapp", metadata, history: [{ errors: [{ code: 2593109 }] }] });
  assert.deepEqual(s.database.shopEvents(s.shopId).map((e) => e.event), ["history_declined"]);
});

console.log(`\n${passed} tests passed`);
