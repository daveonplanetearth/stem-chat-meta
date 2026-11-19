// Offline tests for the Shop details page: reading each section's form, the shop's own greeting,
// and the reply when a shop hasn't listed any bouquets. Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import { handleIncoming } from "./conversation.js";
import { detailsComplete, normalisePhone, parseAlertsForm, parseDeliveryForm, parseMessagesForm, renderDetails } from "./details.js";
import { closedMessage, openMessage } from "./hours.js";
import { newShopSettings } from "./shop-defaults.js";
import { newShopStore } from "./test-helpers.js";

const settings = JSON.parse(fs.readFileSync(new URL("./test-settings.json", import.meta.url), "utf8"));
const form = (fields) => new URLSearchParams(fields);
const tuesday10am = new Date("2026-10-20T09:00:00Z");
const sunday11am = new Date("2026-10-25T11:00:00Z");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("delivery areas: postcode areas are tidied, empty rows dropped, no same-day kept as empty", async () => {
  const { settings: updated, errors } = parseDeliveryForm(
    form({
      zone_name_0: "Horsham", zone_outcodes_0: "rh12, RH13 rh12", zone_charge_0: "£5", zone_cutoff_0: "13:00",
      zone_name_1: "", zone_outcodes_1: "", zone_charge_1: "",
      zone_name_2: "Wider area", zone_outcodes_2: "BN44;RH6", zone_charge_2: "12.5", zone_cutoff_2: "",
    }),
    settings
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(updated.deliveryZones, [
    { name: "Horsham", outcodes: ["RH12", "RH13"], charge: 5, sameDayCutoff: "13:00" },
    { name: "Wider area", outcodes: ["BN44", "RH6"], charge: 12.5, sameDayCutoff: null },
  ]);
  assert.equal(updated.town, settings.town, "other settings are untouched");
});

await test("delivery areas: mistakes are explained in plain words", async () => {
  const { errors } = parseDeliveryForm(
    form({
      zone_name_0: "", zone_outcodes_0: "RH12", zone_charge_0: "5",
      zone_name_1: "Crawley", zone_outcodes_1: "RH12 1EE", zone_charge_1: "five", zone_cutoff_1: "1pm",
      zone_name_2: "Town", zone_outcodes_2: "", zone_charge_2: "3",
    }),
    settings
  );
  const text = errors.join(" | ");
  assert.match(text, /give the area a name/);
  assert.match(text, /1EE isn't a postcode area/);
  assert.match(text, /delivery charge in pounds/);
  assert.match(text, /cut-off as a time/);
  assert.match(text, /at least one postcode area/);
  assert.match(text, /RH12 is in both/);
});

await test("what the assistant says: greeting and never-say are kept, empty ones cleared", async () => {
  const { settings: updated, errors } = parseMessagesForm(
    form({ greeting: "  Hello {name}, welcome to Boulevard!  ", neverSay: "Never promise a design.", quickReplies: "Thanks!\n\n We'll call you. " }),
    settings
  );
  assert.deepEqual(errors, []);
  assert.equal(updated.greeting, "Hello {name}, welcome to Boulevard!");
  assert.equal(updated.neverSay, "Never promise a design.");
  assert.deepEqual(updated.quickReplies, ["Thanks!", "We'll call you."]);
  const cleared = parseMessagesForm(form({ greeting: " ", neverSay: "", quickReplies: "" }), updated).settings;
  assert.equal(cleared.greeting, null);
  assert.equal(cleared.neverSay, null);
  assert.match(parseMessagesForm(form({ greeting: "x".repeat(301) }), settings).errors.join(), /up to 300/);
});

await test("alerts: UK mobiles are stored with the country code; quiet time is 1 to 72 hours", async () => {
  assert.equal(normalisePhone("07700 900999"), "447700900999");
  assert.equal(normalisePhone("+44 7700 900999"), "447700900999");
  assert.equal(normalisePhone("0044 7700 900999"), "447700900999");
  const { settings: updated, errors } = parseAlertsForm(form({ floristAlertPhone: "07700 900999", quietHoursAfterReply: "6" }), settings);
  assert.deepEqual(errors, []);
  assert.equal(updated.floristAlertPhone, "447700900999");
  assert.equal(updated.quietHoursAfterReply, 6);
  assert.equal(parseAlertsForm(form({ floristAlertPhone: "", quietHoursAfterReply: "12" }), updated).settings.floristAlertPhone, undefined);
  assert.match(parseAlertsForm(form({ floristAlertPhone: "0770", quietHoursAfterReply: "12" }), settings).errors.join(), /mobile number/);
  assert.match(parseAlertsForm(form({ quietHoursAfterReply: "0" }), settings).errors.join(), /1 to 72/);
  assert.match(parseAlertsForm(form({ quietHoursAfterReply: "2.5" }), settings).errors.join(), /whole number/);
});

await test("details are done once the town, address and a delivery area are in", async () => {
  const fresh = newShopSettings("Boulevard");
  assert.equal(detailsComplete(fresh), false);
  assert.equal(detailsComplete({ ...fresh, town: "Horsham", collectionAddress: "1 West St" }), false);
  assert.equal(detailsComplete(settings), true);
});

await test("the shop's greeting replaces the opening words; the open or closed part stays", async () => {
  const own = { ...settings, greeting: "Hello {name}, welcome to Boulevard!" };
  assert.match(openMessage(own, "Emma"), /^Hello Emma, welcome to Boulevard! One of the team will reply/);
  assert.match(closedMessage(own, "Emma", sunday11am), /^Hello Emma, welcome to Boulevard! Petal & Stem is closed right now\. We'll reply when we open/);
  assert.match(openMessage(settings, "Emma"), /^Hi Emma! Thanks for messaging Petal & Stem\./);
});

await test("a shop with no bouquets listed asks for the occasion and budget instead of an empty list", async () => {
  const store = newShopStore();
  const message = { from: "447700900301", id: "wamid.p1", type: "text", text: { body: "what are your prices?" } };
  const [reply] = await handleIncoming({ message, contact: { profile: { name: "Emma" } }, settings: { ...settings, products: [] }, store, now: tuesday10am, options: {} });
  assert.match(reply.body, /made to order/);
  assert.doesNotMatch(reply.body, /most popular bouquets/);
});

await test("the page shows every section, keeps rejected typing, and escapes what owners type", async () => {
  const html = renderDetails({
    settings: { ...settings, shopName: "<b>Shop</b>" },
    section: "delivery",
    errors: ["Horsham: enter the delivery charge in pounds, e.g. 5 or 7.50."],
    formValues: { ...settings, deliveryZones: [{ name: "Typed area", outcodes: ["RH12"], charge: 0, sameDayCutoff: null }] },
  });
  for (const title of ["About the shop and opening hours", "Delivery areas", "What the assistant says", "Alerts and quiet time"]) {
    assert.ok(html.includes(title), title);
  }
  assert.ok(html.includes("Typed area"));
  assert.ok(html.includes("Not saved"));
  assert.ok(!html.includes("<b>Shop</b>"));
  assert.ok(html.includes('action="/admin/details/about#about"'));
});

console.log(`\n${passed} tests passed`);
