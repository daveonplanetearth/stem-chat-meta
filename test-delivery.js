// Offline tests for the delivery check. Run: npm test
// Uses fake postcode lookups, so no internet connection is needed.

import assert from "node:assert/strict";
import fs from "node:fs";
import { checkDelivery, findPostcodeInText, nextDeliveryDay, normalisePostcode } from "./delivery.js";

const settings = JSON.parse(fs.readFileSync(new URL("./test-settings.json", import.meta.url), "utf8"));

const known = {
  "RH13 1EE": { postcode: "RH13 1EE", outcode: "RH13", area: "Horsham" },
  "RH11 7AA": { postcode: "RH11 7AA", outcode: "RH11", area: "Crawley" },
  "BN44 3AA": { postcode: "BN44 3AA", outcode: "BN44", area: "Horsham" },
  "GU1 1AA": { postcode: "GU1 1AA", outcode: "GU1", area: "Guildford" },
};
const lookups = {
  postcode: async (pc) => known[pc] ?? null,
  outcode: async (oc) => (["RH12", "RH13"].includes(oc) ? { outcode: oc, area: "Horsham" } : null),
};

// Fixed times in UK time (BST in October 2026 is UTC+1)
const tuesday10am = new Date("2026-10-20T09:00:00Z");
const tuesday3pm = new Date("2026-10-20T14:00:00Z");
const saturday3pm = new Date("2026-10-24T14:00:00Z");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("normalises messy postcodes", () => {
  assert.deepEqual(normalisePostcode(" rh131ee "), { type: "full", postcode: "RH13 1EE", outcode: "RH13" });
  assert.deepEqual(normalisePostcode("RH13"), { type: "outcode", outcode: "RH13" });
  assert.equal(normalisePostcode("hello"), null);
});

await test("finds a postcode inside a sentence", () => {
  assert.equal(findPostcodeInText("can you deliver to rh13 1ee please?"), "RH13 1EE");
  assert.equal(findPostcodeInText("no postcode here"), null);
});

await test("local postcode before cut-off offers today", async () => {
  const r = await checkDelivery("RH13 1EE", settings, { lookups, now: tuesday10am });
  assert.equal(r.status, "ok");
  assert.equal(r.charge, 5);
  assert.match(r.message, /£5\.00/);
  assert.match(r.message, /delivery today/);
});

await test("after cut-off moves to tomorrow", async () => {
  const r = await checkDelivery("rh131ee", settings, { lookups, now: tuesday3pm });
  assert.match(r.message, /next available delivery is tomorrow/);
});

await test("Saturday afternoon skips closed Sunday and Monday", async () => {
  const r = await checkDelivery("RH13 1EE", settings, { lookups, now: saturday3pm });
  assert.match(r.message, /next available delivery is Tuesday/);
});

await test("nearby zone uses its own charge", async () => {
  const r = await checkDelivery("RH11 7AA", settings, { lookups, now: tuesday10am });
  assert.equal(r.charge, 8);
  assert.match(r.message, /Order by 12pm/);
});

await test("wider zone has no same-day delivery", async () => {
  const r = await checkDelivery("BN44 3AA", settings, { lookups, now: tuesday10am });
  assert.equal(r.charge, 12);
  assert.match(r.message, /Same-day delivery isn't available/);
});

await test("outside the area offers collection", async () => {
  const r = await checkDelivery("GU1 1AA", settings, { lookups, now: tuesday10am });
  assert.equal(r.status, "outside_area");
  assert.match(r.message, /collect/);
});

await test("unknown postcode asks them to check", async () => {
  const r = await checkDelivery("RH13 9ZZ", settings, { lookups, now: tuesday10am });
  assert.equal(r.status, "not_found");
});

await test("bad format asks them to check", async () => {
  const r = await checkDelivery("my house", settings, { lookups });
  assert.equal(r.status, "invalid");
});

await test("outward code only still works", async () => {
  const r = await checkDelivery("RH12", settings, { lookups, now: tuesday10am });
  assert.equal(r.status, "ok");
  assert.match(r.message, /RH12 \(Horsham\)/);
});

await test("lookup failure fails gracefully", async () => {
  const failing = { postcode: async () => { throw new Error("offline"); } };
  const r = await checkDelivery("RH13 1EE", settings, { lookups: failing });
  assert.equal(r.status, "error");
});

await test("closed today skips same day", () => {
  const sunday10am = new Date("2026-10-25T10:00:00Z");
  const zone = settings.deliveryZones[0];
  assert.deepEqual(nextDeliveryDay(zone, settings, sunday10am), { day: "Tuesday", sameDayToday: false });
});

console.log(`\n${passed} tests passed`);
