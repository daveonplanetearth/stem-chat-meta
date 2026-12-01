// Offline tests for staying within Meta's rate limits (meta-usage.js): reading the usage headers,
// slowing and pausing the checks, throttling errors, and how often DMs and comments are checked.
// Run: npm test

import assert from "node:assert/strict";
import {
  COMMENT_SAFETY_NET,
  DEFAULT_PAUSE,
  DM_IDLE,
  DM_SAFETY_NET,
  PROBE_EVERY,
  commentPollEvery,
  createUsageMonitor,
  dmPollEvery,
  isDue,
  parseUsage,
  stagger,
  webhooksTrusted,
} from "./meta-usage.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = new Date("2026-11-25T12:00:00Z").getTime();
const FAST = 10 * 1000;
const ago = (ms) => new Date(NOW - ms).toISOString();

const headers = (app, buc) =>
  new Headers({ ...(app ? { "x-app-usage": JSON.stringify(app) } : {}), ...(buc ? { "x-business-use-case-usage": JSON.stringify(buc) } : {}) });

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("Meta's usage headers: the highest of calls, time and CPU, for the app and each business", () => {
  const usage = parseUsage(headers({ call_count: 12, total_time: 30, total_cputime: 5 }, { 1784: [{ type: "instagram", call_count: 40, total_cputime: 2, total_time: 3, estimated_time_to_regain_access: 0 }] }));
  assert.deepEqual(usage, { app: 30, businesses: [{ id: "1784", type: "instagram", percent: 40, regainMinutes: 0 }] });
  assert.deepEqual(parseUsage(new Headers()), { app: null, businesses: [] });
  assert.deepEqual(parseUsage(new Headers({ "x-app-usage": "not json" })), { app: null, businesses: [] });
  assert.deepEqual(parseUsage(undefined), { app: null, businesses: [] });
});

test("the checks slow down from 50%, stop from 80% (David told once an hour), and pick up when usage falls or goes out of date", () => {
  let t = NOW;
  const alerts = [];
  const usage = createUsageMonitor({ now: () => t, onHigh: (p) => alerts.push(p) });
  assert.deepEqual([usage.level(), usage.factor()], ["ok", 1]);
  usage.record(headers({ call_count: 55 }));
  assert.deepEqual([usage.level(), usage.factor()], ["slow", 3]);
  usage.record(headers({ call_count: 85 }));
  assert.deepEqual([usage.level(), usage.factor()], ["paused", Infinity]);
  usage.record(headers({ call_count: 90 }));
  assert.deepEqual(alerts, [85], "told once");
  t += HOUR;
  usage.record(headers({ call_count: 92 }));
  assert.deepEqual(alerts, [85, 92], "and again an hour later");
  usage.record(headers({ call_count: 20 }));
  assert.equal(usage.level(), "ok");
  usage.record(headers({ call_count: 70 }));
  t += HOUR + 1;
  assert.equal(usage.level(), "ok", "an hour-old figure no longer counts");
  assert.equal(usage.snapshot().appPercent, 0);
});

test("one business's usage slows only its own checks; Meta's wait time pauses it", () => {
  let t = NOW;
  const usage = createUsageMonitor({ now: () => t });
  usage.record(headers({ call_count: 5 }, { A: [{ type: "instagram", call_count: 60 }, { type: "messenger", call_count: 10 }], B: [{ type: "instagram", call_count: 5 }] }));
  assert.deepEqual([usage.level("A"), usage.level("B"), usage.level()], ["slow", "ok", "ok"]);
  usage.record(headers(null, { B: [{ type: "instagram", call_count: 100, estimated_time_to_regain_access: 20 }] }));
  assert.equal(usage.level("B"), "paused");
  t += 21 * MINUTE;
  usage.record(headers(null, { B: [{ type: "instagram", call_count: 10 }] }));
  assert.equal(usage.level("B"), "ok");
});

test("throttling errors: the app's own limit stops every check; an account's limit stops that account's", () => {
  let t = NOW;
  const usage = createUsageMonitor({ now: () => t });
  usage.record(new Headers(), { ok: false, code: 4, error: "Application request limit reached (code 4)" });
  assert.equal(usage.level(), "paused");
  assert.equal(usage.snapshot().pauseReason, "Application request limit reached (code 4)");
  t += DEFAULT_PAUSE;
  assert.equal(usage.level(), "ok");

  assert.equal(usage.throttled({ ok: false, code: 80002, error: "Too many calls" }, "acct"), true);
  assert.deepEqual([usage.level("acct"), usage.level("other"), usage.level()], ["paused", "ok", "ok"]);
  assert.equal(usage.throttled({ ok: false, code: 100, error: "Invalid" }, "acct2"), false, "not a throttling error");
  usage.record(new Headers(), { ok: false, code: 2, error: "busy" });
  assert.equal(usage.level(), "ok", "a busy error doesn't pause");
});

test("paused by a high reading: one check every 5 minutes may refresh it; never while Meta has said to wait", () => {
  let t = NOW;
  const usage = createUsageMonitor({ now: () => t });
  usage.record(headers({ call_count: 82 }));
  assert.equal(usage.level(), "paused");
  assert.equal(usage.probeDue(), false, "not straight after the reading");
  t += PROBE_EVERY - 1000;
  assert.equal(usage.probeDue(), false);
  t += 1000;
  assert.equal(usage.probeDue(), true, "5 minutes on");
  usage.probing();
  assert.equal(usage.probeDue(), false, "one at a time");

  // The check's reply says usage is still high: wait another 5 minutes.
  usage.record(headers({ call_count: 85 }));
  t += PROBE_EVERY - 1000;
  assert.equal(usage.probeDue(), false);
  t += 1000;
  assert.equal(usage.probeDue(), true);
  usage.probing();
  // A check whose reply has no usage header still counts: not again for 5 minutes.
  t += 60 * 1000;
  assert.equal(usage.probeDue(), false);
  // Usage has fallen: checking resumes, and there's nothing to probe.
  usage.record(headers({ call_count: 40 }));
  assert.deepEqual([usage.level(), usage.probeDue()], ["ok", false]);

  // An account paused by its own high reading is probed the same way; others aren't.
  usage.record(headers({ call_count: 5 }, { A: [{ type: "instagram", call_count: 90 }] }));
  t += PROBE_EVERY;
  assert.deepEqual([usage.probeDue("A"), usage.probeDue("B")], [true, false]);

  // Meta said to wait (a throttling error, or a regain time): no probe until the wait is over.
  const waiting = createUsageMonitor({ now: () => t });
  waiting.record(headers({ call_count: 95 }), { ok: false, code: 4, error: "Application request limit reached (code 4)" });
  t += PROBE_EVERY;
  assert.equal(waiting.probeDue(), false, "inside Meta's 15 minutes");
  t += DEFAULT_PAUSE;
  assert.equal(waiting.probeDue(), true, "after the wait, a high reading is probed again");
  usage.record(headers(null, { C: [{ type: "instagram", call_count: 100, estimated_time_to_regain_access: 30 }] }));
  t += 10 * MINUTE;
  assert.equal(usage.probeDue("C"), false, "the account's regain time is respected");
});

test("webhooks count as working if one arrived this week and checking hasn't found anything they missed today", () => {
  assert.equal(webhooksTrusted({ lastWebhookAt: ago(2 * DAY), missedAt: null, now: NOW }), true);
  assert.equal(webhooksTrusted({ lastWebhookAt: ago(8 * DAY), missedAt: null, now: NOW }), false);
  assert.equal(webhooksTrusted({ lastWebhookAt: null, missedAt: null, now: NOW }), false);
  assert.equal(webhooksTrusted({ lastWebhookAt: ago(MINUTE), missedAt: ago(2 * HOUR), now: NOW }), false);
  assert.equal(webhooksTrusted({ lastWebhookAt: ago(MINUTE), missedAt: ago(25 * HOUR), now: NOW }), true);
});

test("DMs: fast while a chat is active, every minute when quiet, every 5 minutes with working webhooks", () => {
  assert.equal(dmPollEvery({ fast: FAST, lastActivityAt: ago(5 * MINUTE), now: NOW }), FAST);
  assert.equal(dmPollEvery({ fast: FAST, lastActivityAt: ago(20 * MINUTE), now: NOW }), DM_IDLE);
  assert.equal(dmPollEvery({ fast: FAST, lastActivityAt: null, now: NOW }), DM_IDLE);
  assert.equal(dmPollEvery({ fast: FAST, lastWebhookAt: ago(HOUR), lastActivityAt: ago(MINUTE), now: NOW }), DM_SAFETY_NET);
  assert.equal(dmPollEvery({ fast: FAST, lastWebhookAt: ago(HOUR), missedAt: ago(HOUR), lastActivityAt: ago(MINUTE), now: NOW }), FAST, "webhooks missed one");
  assert.equal(dmPollEvery({ fast: 5 * MINUTE, lastActivityAt: null, now: NOW }), 5 * MINUTE, "never faster than INSTAGRAM_POLL_SECONDS");
});

test("comments: fast for 2 days after publishing, every 5 minutes that week, every 30 after; at most every 10 minutes with working webhooks", () => {
  const fast = 30 * 1000;
  assert.equal(commentPollEvery({ fast, since: ago(HOUR), now: NOW }), fast);
  assert.equal(commentPollEvery({ fast, since: ago(3 * DAY), now: NOW }), 5 * MINUTE);
  assert.equal(commentPollEvery({ fast, since: ago(10 * DAY), now: NOW }), 30 * MINUTE);
  assert.equal(commentPollEvery({ fast, since: ago(HOUR), lastWebhookAt: ago(MINUTE), now: NOW }), COMMENT_SAFETY_NET);
  assert.equal(commentPollEvery({ fast, since: ago(10 * DAY), lastWebhookAt: ago(MINUTE), now: NOW }), 30 * MINUTE);
});

test("shops and posts are spread across the interval instead of checked all at once", () => {
  const every = 2 * MINUTE;
  const offsets = [1, 2, 3, 4, 5].map((id) => stagger(id, every));
  assert.ok(offsets.every((o) => o >= 0 && o < every));
  assert.ok(new Set(offsets).size > 1);
  // First seen at NOW: due once (every - offset) has passed; afterwards every `every`.
  const id = 3;
  const first = every - stagger(id, every);
  assert.equal(isDue({ id, last: null, seen: NOW, every, now: NOW + first - 1000 }), false);
  assert.equal(isDue({ id, last: null, seen: NOW, every, now: NOW + first }), true);
  assert.equal(isDue({ id, last: NOW, seen: NOW, every, now: NOW + every - 1 }), false);
  assert.equal(isDue({ id, last: NOW, seen: NOW, every, now: NOW + every }), true);
  assert.equal(isDue({ id, last: 0, seen: 0, every: Infinity, now: NOW }), false, "paused: never due");
});

console.log(`\n${passed} tests passed`);
