// Offline tests for the Admin Console, the 30-day summary, the on/off switch and the demo data.
// Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import { inboxLine, parseSettingsForm, renderDashboard } from "./admin.js";
import { handleIncoming } from "./conversation.js";
import { DEMO_PREFIX, generateDemoData, seedStore } from "./seed-demo.js";
import { formatMinutes, summarise } from "./stats.js";
import { newShopStore } from "./test-helpers.js";

const settings = JSON.parse(fs.readFileSync(new URL("./test-settings.json", import.meta.url), "utf8"));
const now = new Date("2026-10-24T17:00:00Z");
const HOUR = 60 * 60 * 1000;

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

function formFrom(values) {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(values)) form.set(k, v);
  return form;
}

function validForm(overrides = {}) {
  const values = {
    shopName: "Petal & Stem",
    collectionAddress: "1 Example Lane, Horsham",
    closed_Monday: "on",
    closed_Sunday: "on",
  };
  for (const day of ["Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]) {
    values[`open_${day}`] = "09:00";
    values[`close_${day}`] = "17:00";
  }
  return formFrom({ ...values, ...overrides });
}

await test("settings form: valid input is saved, closed days follow the hours", () => {
  const before = structuredClone(settings);
  const { settings: updated, errors } = parseSettingsForm(validForm(), settings);
  assert.deepEqual(errors, []);
  assert.equal(updated.usualReplyTime, before.usualReplyTime, "there's no reply time to set");
  assert.deepEqual(updated.openingHours.Tuesday, { open: "09:00", close: "17:00" });
  assert.equal(updated.openingHours.Monday, null);
  assert.deepEqual(updated.closedDays, ["Monday", "Sunday"]);
  assert.deepEqual(settings, before, "the original isn't changed");
  const lines = parseSettingsForm(validForm({ collectionAddress: " 12 West Street \r\n\r\n Horsham\r\nRH12 1EE " }), settings).settings;
  assert.equal(lines.collectionAddress, "12 West Street\nHorsham\nRH12 1EE", "an address on several lines, tidied");
  assert.match(parseSettingsForm(validForm({ collectionAddress: "x".repeat(201) }), settings).errors.join(), /Address is too long \(max 200/);
  assert.equal(parseSettingsForm(validForm({ website: " flowerscrawley.co.uk/about-us.htm " }), settings).settings.website, "https://flowerscrawley.co.uk", "the website, kept as its address's start");
  assert.equal(parseSettingsForm(validForm({ website: "" }), { ...settings, website: "https://a.co.uk" }).settings.website, null, "emptied: taken off");
  assert.match(parseSettingsForm(validForm({ website: "my shop" }), settings).errors.join(), /should look like yourshop\.co\.uk/);
});

await test("settings form: catches mistakes", () => {
  const { errors } = parseSettingsForm(validForm({ shopName: "", open_Tuesday: "18:00", close_Wednesday: "" }), settings);
  assert.ok(errors.some((e) => e.includes("Shop name")));
  assert.ok(errors.some((e) => e.includes("Tuesday: closing time must be after")));
  assert.ok(errors.some((e) => e.includes("Wednesday: enter opening and closing times")));
});

await test("settings form: the shop must open at least one day", () => {
  const closedAll = {};
  for (const day of ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]) closedAll[`closed_${day}`] = "on";
  const { errors } = parseSettingsForm(validForm(closedAll), settings);
  assert.ok(errors.some((e) => e.includes("at least one day")));
});

await test("formats minutes for the summary", () => {
  assert.equal(formatMinutes(25), "25 min");
  assert.equal(formatMinutes(70), "1h 10m");
  assert.equal(formatMinutes(180), "3h");
  assert.equal(formatMinutes(null), "–");
});

await test("summary counts enquiries, ones caught while closed, and reply times", () => {
  const store = newShopStore();
  const tuesday10am = new Date("2026-10-20T09:00:00Z"); // open
  const saturday8pm = new Date("2026-10-17T19:00:00Z"); // closed
  store.upsertCustomer("447700900201", "Ann", tuesday10am);
  store.saveMessage({ id: "a1", waId: "447700900201", direction: "in", type: "text", body: "hi", at: tuesday10am });
  store.createEnquiry({ waId: "447700900201", type: "wedding", at: tuesday10am, whileOpen: true });
  store.markAnswered("447700900201", new Date(tuesday10am.getTime() + 20 * 60 * 1000));
  store.upsertCustomer("447700900202", "Bob", saturday8pm);
  store.saveMessage({ id: "b1", waId: "447700900202", direction: "in", type: "text", body: "hello", at: saturday8pm });
  store.createEnquiry({ waId: "447700900202", type: "florist", at: saturday8pm });
  store.saveMessage({ id: "f1", waId: "447700900999", direction: "in", type: "text", body: "list", at: tuesday10am });

  const s = summarise({ store, settings, now, floristId: "447700900999" });
  assert.equal(s.enquiries, 2);
  assert.equal(s.byType.wedding, 1);
  assert.equal(s.byType.florist, 1);
  assert.equal(s.whileClosed, 1);
  assert.equal(s.open, 1);
  assert.equal(s.averageReplyOpen, 20);
  assert.equal(s.customers, 2, "the florist isn't counted as a customer");
  assert.equal(s.messagesReceived, 2);

  // Changing the opening hours later doesn't change what was recorded.
  const allWeek = { ...settings, openingHours: Object.fromEntries(Object.keys(settings.openingHours).map((d) => [d, { open: "00:00", close: "23:59" }])) };
  const again = summarise({ store, settings: allWeek, now, floristId: "447700900999" });
  assert.equal(again.averageReplyOpen, 20);
  assert.equal(again.whileClosed, 0, "Bob's enquiry had no record, so it's checked against the current hours");
});

await test("demo data: about a third arrive while the shop is closed", () => {
  const data = generateDemoData({ settings, now });
  const closed = data.enquiries.filter((e) => !e.whileOpen).length;
  assert.ok(closed >= 6 && closed <= 20, `closed share looks off: ${closed} of ${data.enquiries.length}`);
});

await test("when switched off, messages are saved but nothing is sent", async () => {
  const store = newShopStore();
  const message = { from: "447700900203", id: "wamid.off1", type: "text", text: { body: "Hello" } };
  const replies = await handleIncoming({
    message,
    contact: { profile: { name: "Cara" } },
    settings,
    store,
    now,
    options: { enabled: false, floristEnabled: true },
  });
  assert.deepEqual(replies, []);
  assert.equal(store.recentMessages(5)[0].body, "Hello");
  assert.equal(store.openEnquiries().length, 0);
});

await test("demo data: realistic, all answered and over a day old", () => {
  const data = generateDemoData({ settings, now });
  assert.equal(data.enquiries.length, 38);
  for (const e of data.enquiries) {
    assert.ok(now - e.createdAt >= 26 * HOUR, "older than 26 hours");
    assert.ok(now - e.createdAt <= 28 * 24 * HOUR, "within 4 weeks");
    assert.ok(e.answeredAt > e.createdAt, "answered after it arrived");
    assert.ok(e.customer.waId.startsWith(DEMO_PREFIX));
  }
  const types = new Set(data.enquiries.map((e) => e.type));
  assert.deepEqual([...types].sort(), ["florist", "funeral", "general", "wedding"]);
  // Same data every time
  assert.deepEqual(
    generateDemoData({ settings, now }).enquiries.map((e) => e.createdAt.getTime()),
    data.enquiries.map((e) => e.createdAt.getTime())
  );
});

await test("demo data: seeds the store without open enquiries, and clears cleanly", () => {
  const store = newShopStore();
  store.upsertCustomer("447911123456", "Real Customer", now);
  store.saveMessage({ id: "real1", waId: "447911123456", direction: "in", type: "text", body: "hi", at: now });

  const result = seedStore(store, generateDemoData({ settings, now }));
  assert.equal(result.enquiries, 38);
  assert.equal(store.openEnquiries().length, 0, "nothing open, so no nudges or digests");
  const s = summarise({ store, settings, now });
  assert.equal(s.enquiries, 38);
  assert.ok(s.whileClosed > 0);
  assert.ok(s.averageReplyOpen > 0 && s.averageReplyOpen <= 70);

  const removed = store.deleteCustomersWithPrefix(DEMO_PREFIX);
  assert.equal(removed, 24);
  assert.equal(summarise({ store, settings, now }).enquiries, 0);
  assert.equal(store.customerName("447911123456"), "Real Customer", "real data is untouched");
  assert.throws(() => store.deleteCustomersWithPrefix("44"), /at least 6 digits/);
});

await test("the dashboard renders with escaped content", () => {
  const store = newShopStore();
  seedStore(store, generateDemoData({ settings, now }));
  const evil = { ...settings, shopName: "<script>alert(1)</script>" };
  const html = renderDashboard({
    settings: evil,
    summary: summarise({ store, settings, now }),
    status: { enabled: true, shopOpen: false, number: "+15551234567", relay: true, forms: "WhatsApp forms (draft)", templates: false },
    notice: "Settings saved.",
  });
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.match(html, /Last 30 days/);
  assert.match(html, /Caught while closed/);
  assert.match(html, /Recent enquiries/);
  assert.match(html, /Turn off/);
});

await test("the dashboard's Inbox line: waiting for a reply, and unread messages", () => {
  assert.equal(inboxLine({ waiting: 0, unread: 0 }), "Nothing waiting");
  assert.equal(inboxLine({ waiting: 0, unread: 1 }), "1 unread message");
  assert.equal(inboxLine({ waiting: 2, unread: 0 }), "2 waiting for a reply");
  assert.equal(inboxLine({ waiting: 1, unread: 3 }), "1 waiting for a reply, 3 unread messages");
  assert.equal(inboxLine({}), "Nothing waiting");
  const html = renderDashboard({ settings, summary: summarise({ store: newShopStore(), settings, now }), status: { enabled: true, waiting: 0, unread: 1 } });
  assert.match(html, /<dt>Inbox<\/dt><dd><a href="\/admin\/inbox">1 unread message<\/a>/);
});

console.log(`\n${passed} tests passed`);
