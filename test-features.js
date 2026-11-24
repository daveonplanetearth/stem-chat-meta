// Offline tests for the WhatsApp feature flag (features.js): with FEATURE_WHATSAPP=false, Stem Chat's
// pages show no WhatsApp. Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import { renderSuper } from "./account.js";
import { renderDashboard } from "./admin.js";
import { renderConnectPage } from "./connect-page.js";
import { renderDetails } from "./details.js";
import { features, setFeatures } from "./features.js";
import { conversationList, waitingCount } from "./inbox.js";
import { footer } from "./layout.js";
import { openDatabase } from "./store.js";

const settings = JSON.parse(fs.readFileSync(new URL("./test-settings.json", import.meta.url), "utf8"));
const summary = { days: 30, enquiries: 0, whileClosed: 0, averageReplyOpen: null, byType: {}, recent: [] };
const status = { enabled: true, shopOpen: true, number: "+44 7700 900200", relay: false, forms: "Questions in the chat", templates: true, waiting: 0, instagram: "boulevardflorists" };

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
  } finally {
    setFeatures({ whatsapp: true });
  }
  passed++;
  console.log(`ok - ${name}`);
}

const pages = () => ({
  dashboard: renderDashboard({ settings, summary, status }),
  channels: renderConnectPage({ settings, shopStatus: "connected", connection: null, attempt: null, configured: true, isOwner: true, instagram: { configured: true } }),
  details: renderDetails({ settings }),
  super: renderSuper({
    shops: [{ shop: { id: 2, name: "Boulevard", status: "connected", created_at: "2026-11-20T10:00:00Z" }, owner: null, connection: { display_number: "447700900200" }, instagram: { username: "boulevardflorists", health: "green" }, invites: [] }],
    termsReady: true,
  }),
  footer: footer(),
});

await test("with WhatsApp on (the default), the pages show it as before", () => {
  assert.equal(features.whatsapp, true);
  const p = pages();
  assert.match(p.dashboard, /Your WhatsApp, in full bloom[\s\S]*WhatsApp number[\s\S]*Instagram<\/dt><dd>@boulevardflorists/);
  assert.match(p.channels, /<h2 class="channel">WhatsApp<\/h2>[\s\S]*Connect WhatsApp[\s\S]*<h2 class="channel">Instagram<\/h2>/);
  assert.match(p.super, /<th>WhatsApp<\/th><th>Instagram<\/th>[\s\S]*\+447700900200[\s\S]*@boulevardflorists/);
  assert.match(p.footer, /WhatsApp and Instagram for florists/);
});

await test("with WhatsApp off, no page mentions WhatsApp: Channels, dashboard, shop details, super-admin, footer", () => {
  setFeatures({ whatsapp: false });
  const p = pages();
  for (const [name, html] of Object.entries(p)) assert.doesNotMatch(html, /WhatsApp/, `${name} mentions WhatsApp`);
  assert.match(p.channels, /<h2 class="channel">Instagram<\/h2>[\s\S]*Connect Instagram/);
  assert.match(p.dashboard, /Your messages, in full bloom[\s\S]*Instagram<\/dt><dd>@boulevardflorists/);
  assert.doesNotMatch(p.dashboard, /Templates|Enquiry forms/);
  assert.match(p.super, /<th>Instagram<\/th>[\s\S]*@boulevardflorists/);
  assert.match(p.footer, /Instagram for florists/);
});

await test("with WhatsApp off, the inbox lists only Instagram conversations and counts only their waiting customers", () => {
  const database = openDatabase(":memory:");
  const store = database.forShop(database.createShop({ name: "Boulevard", status: "live" }));
  const now = new Date();
  for (const waId of ["447700900301", "ig-6123456789"]) {
    store.upsertCustomer(waId, null, now);
    store.saveMessage({ id: `m-${waId}`, waId, direction: "in", type: "text", body: "Hi", at: now, sender: "customer" });
    store.createEnquiry({ waId, type: "general", at: now });
  }
  assert.equal(conversationList(store, { now }).length, 2);
  assert.equal(waitingCount(store), 2);
  setFeatures({ whatsapp: false });
  assert.deepEqual(conversationList(store, { now }).map((c) => c.waId), ["ig-6123456789"]);
  assert.equal(waitingCount(store), 1);
});

console.log(`\n${passed} tests passed`);
