// Offline tests for opening hours and greetings. Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import { closedMessage, fillName, fillPlaceholders, isOpenNow, nextOpening, openMessage } from "./hours.js";

const settings = JSON.parse(fs.readFileSync(new URL("./test-settings.json", import.meta.url), "utf8"));

// UK times in October 2026 (BST = UTC+1) and November 2026 (GMT = UTC+0)
const tuesday7am = new Date("2026-10-20T06:00:00Z");
const tuesday10am = new Date("2026-10-20T09:00:00Z");
const tuesday1729 = new Date("2026-10-20T16:29:00Z");
const tuesday1730 = new Date("2026-10-20T16:30:00Z");
const friday8pm = new Date("2026-10-23T19:00:00Z");
const saturday6pm = new Date("2026-10-24T17:00:00Z");
const sunday11am = new Date("2026-10-25T11:00:00Z");
const novemberTuesday9am = new Date("2026-11-03T09:00:00Z");

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("open during opening hours", () => {
  assert.equal(isOpenNow(settings, tuesday10am), true);
  assert.equal(isOpenNow(settings, tuesday1729), true);
});

test("closed before opening and at closing time", () => {
  assert.equal(isOpenNow(settings, tuesday7am), false);
  assert.equal(isOpenNow(settings, tuesday1730), false);
});

test("closed all day on closed days", () => {
  assert.equal(isOpenNow(settings, sunday11am), false);
});

test("handles winter time (GMT) correctly", () => {
  assert.equal(isOpenNow(settings, novemberTuesday9am), true);
});

test("early morning reopens today", () => {
  assert.deepEqual(nextOpening(settings, tuesday7am), { when: "today", time: "8:30am" });
});

test("evening reopens tomorrow", () => {
  assert.deepEqual(nextOpening(settings, friday8pm), { when: "tomorrow", time: "8:30am" });
});

test("Saturday evening skips Sunday and Monday", () => {
  assert.deepEqual(nextOpening(settings, saturday6pm), { when: "on Tuesday", time: "8:30am" });
});

test("closed message says when they'll hear back", () => {
  const msg = closedMessage(settings, "Emma", saturday6pm);
  assert.ok(msg.includes(`${settings.shopName} is closed right now`));
  assert.match(msg, /when we open on Tuesday at 8:30am/);
  assert.match(msg, /choose an option below/);
});

test("open message says the team will reply soon, never a reply time the shop saved before", () => {
  const msg = openMessage(settings, "Emma");
  assert.ok(msg.includes("One of the team will reply soon."));
  assert.ok(!msg.includes(settings.usualReplyTime), "the old setting is ignored");
});

test("never-open shop still gives a sensible message", () => {
  const msg = closedMessage({ shopName: "Test", openingHours: {} }, "Emma", tuesday10am);
  assert.match(msg, /as soon as we can/);
});

test("with no name, {name} is left out with the comma or space before it", () => {
  assert.equal(fillName("Thanks for your message, {name}!", null), "Thanks for your message!");
  assert.equal(fillName("Hi {name}! Thanks", null), "Hi! Thanks");
  assert.equal(fillName("Thank you, {name}. We", null), "Thank you. We");
  assert.equal(fillName("{name}, thanks for that", null), "Thanks for that");
  assert.equal(fillName("Lovely. {name}, we will", null), "Lovely. We will");
  assert.equal(fillName("Hi {name}!", "Emma"), "Hi Emma!");
  assert.equal(fillPlaceholders("Hi {name}, we open {next opening}", { name: null, replyTime: "soon", nextOpening: "tomorrow at 9am" }), "Hi, we open tomorrow at 9am");
  assert.equal(closedMessage(settings, null, saturday6pm).startsWith("Thanks for your message! "), true);
});

console.log(`\n${passed} tests passed`);
