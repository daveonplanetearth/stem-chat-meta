// Offline tests for moving the single-shop demo into the database: settings.json and the .env
// WhatsApp values become shop 1's settings and connection. Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import { importDemoShop } from "./demo-import.js";
import { openDatabase } from "./store.js";
import { decryptToken, newTokenKey, parseTokenKeys } from "./tokens.js";

const settingsPath = new URL("./test-settings.json", import.meta.url);
const fileSettings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
const keys = parseTokenKeys(`k1:${newTokenKey()}`);
const now = new Date("2026-11-18T10:00:00Z");
const env = {
  PHONE_NUMBER_ID: "111222333",
  ACCESS_TOKEN: "EAAG-demo-token",
  WABA_ID: "444555666",
  SHOP_WHATSAPP_NUMBER: "+44 7700 900100",
  FLORIST_PHONE: "+44 7700 900999",
  WEDDING_FLOW_ID: "flow.wedding",
  FUNERAL_FLOW_ID: "flow.funeral",
  FLORIST_ALERT_TEMPLATE: "florist_alert",
  CUSTOMER_FOLLOWUP_TEMPLATE: "",
};

const run = (database, overrides = {}) =>
  importDemoShop({ database, settingsPath, bundledSettingsPath: settingsPath, env, keys, now, ...overrides });

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("settings.json and the florist phone become the shop's settings, unchanged", () => {
  const database = openDatabase(":memory:");
  const { shopId, imported } = run(database);
  assert.equal(imported.length, 2);
  const settings = database.forShop(shopId).getSettings();
  assert.deepEqual(settings, { ...fileSettings, floristAlertPhone: "447700900999", quietHoursAfterReply: 24 });
  assert.equal(database.getShop(shopId).name, fileSettings.shopName);
});

test("the .env number becomes the shop's connection, with the token encrypted", () => {
  const database = openDatabase(":memory:");
  const { shopId } = run(database);
  const connection = database.activeConnection(shopId);
  assert.equal(connection.phone_number_id, "111222333");
  assert.equal(connection.waba_id, "444555666");
  assert.equal(connection.display_number, "447700900100");
  assert.deepEqual(connection.flowIds, { wedding: "flow.wedding", funeral: "flow.funeral" });
  assert.deepEqual(connection.templateNames, { floristAlert: "florist_alert", customerFollowUp: null });
  assert.ok(!connection.token_encrypted.includes("EAAG"));
  const token = decryptToken({ tokenEncrypted: connection.token_encrypted, keyId: connection.key_id }, keys, shopId);
  assert.equal(token, "EAAG-demo-token");
  assert.equal(database.connectionForNumber("111222333").shop_id, shopId);
});

test("running again changes nothing, keeps later edits, and lists the .env values no longer read", () => {
  const database = openDatabase(":memory:");
  const { shopId } = run(database);
  const store = database.forShop(shopId);
  store.saveSettings({ ...store.getSettings(), collectionAddress: "1 High St, Crawley" });

  const again = run(database, { env: { ...env, ACCESS_TOKEN: "a-newer-token" } });
  assert.equal(again.shopId, shopId);
  assert.deepEqual(again.imported, []);
  assert.ok(again.ignored.includes("ACCESS_TOKEN"));
  assert.ok(again.ignored.includes("FLORIST_PHONE"));
  assert.equal(store.getSettings().collectionAddress, "1 High St, Crawley");
  assert.equal(database.listShops().length, 1);
  const connection = database.activeConnection(shopId);
  assert.equal(decryptToken({ tokenEncrypted: connection.token_encrypted, keyId: connection.key_id }, keys, shopId), "EAAG-demo-token");
});

test("an upgraded demo database keeps its shop 1 and gets its real name", () => {
  const database = openDatabase(":memory:");
  const demo = database.createShop({ name: "Demo shop", status: "live" });
  database.forShop(demo).saveMessage({ id: "m1", waId: "447700900001", direction: "in", type: "text", body: "Hi" });
  const { shopId } = run(database);
  assert.equal(shopId, demo);
  assert.equal(database.getShop(demo).name, fileSettings.shopName);
  assert.equal(database.forShop(demo).conversationMessages("447700900001").length, 1);
});

test("without WhatsApp values the shop gets its settings but no connection", () => {
  const database = openDatabase(":memory:");
  const { shopId, imported } = run(database, { env: {} });
  assert.equal(imported.length, 1);
  assert.ok(database.forShop(shopId).getSettings());
  assert.equal(database.activeConnection(shopId), null);
});

test("a missing settings file falls back to the bundled one", () => {
  const database = openDatabase(":memory:");
  const { shopId } = run(database, { settingsPath: "/no/such/settings.json", env: {} });
  assert.equal(database.forShop(shopId).getSettings().shopName, fileSettings.shopName);
});

test("the token isn't stored without TOKEN_KEYS, and the number isn't moved without WABA_ID", () => {
  assert.throws(() => run(openDatabase(":memory:"), { keys: null }), /Set TOKEN_KEYS/);
  assert.throws(() => run(openDatabase(":memory:"), { env: { ...env, WABA_ID: "" } }), /Add WABA_ID/);
});

console.log(`\n${passed} tests passed`);
