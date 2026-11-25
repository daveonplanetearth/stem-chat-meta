// Offline tests for the florist relay (alerts, forwarding, replies) and scheduled checks.
// Uses an in-memory database. Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import { handleIncoming } from "./conversation.js";
import { formatPhone, handleFloristMessage } from "./florist.js";
import { runScheduledChecks } from "./scheduler.js";
import { newShopStore } from "./test-helpers.js";

const settings = JSON.parse(fs.readFileSync(new URL("./test-settings.json", import.meta.url), "utf8"));
const FLORIST = "447700900999";
const CUSTOMER = "447700900001";
const baseOptions = { floristEnabled: true, nudgeAfterMinutes: 120 };

// UK times (BST = UTC+1 until 25 October 2026)
const tuesday10am = new Date("2026-10-20T09:00:00Z");
const saturday6pm = new Date("2026-10-24T17:00:00Z");

let counter = 0;
const id = () => `wamid.${++counter}`;

// Pretends to be the server: assigns IDs to messages sent to the florist and records relay links.
function deliver(store, outgoing, at) {
  for (const reply of outgoing) {
    if (reply.to === "florist") {
      const sentId = id();
      reply.sentId = sentId;
      store.saveMessage({ id: sentId, waId: FLORIST, direction: "out", type: reply.kind, body: reply.body ?? reply.caption, at });
      if (reply.relay) store.saveRelay(sentId, reply.relay.customer, reply.relay.enquiryId, at);
    }
  }
  return outgoing;
}

function setup(options = {}) {
  const store = newShopStore();
  const opts = { ...baseOptions, ...options };
  const contact = { profile: { name: "Emma Brown" } };
  return {
    store,
    async customer(message, now) {
      const full = { from: CUSTOMER, id: id(), ...message };
      return deliver(store, await handleIncoming({ message: full, contact, settings, store, now, options: opts }), now);
    },
    say(text, now) {
      return this.customer({ type: "text", text: { body: text } }, now);
    },
    tap(choice, now) {
      return this.customer({ type: "interactive", interactive: { type: "list_reply", list_reply: { id: choice, title: choice } } }, now);
    },
    florist(message, now) {
      const full = { from: FLORIST, id: id(), ...message };
      return deliver(store, handleFloristMessage({ message: full, store, settings, now, options: opts }), now);
    },
    checks(now) {
      return deliver(store, runScheduledChecks({ store, settings, now, options: opts }), now);
    },
  };
}

function toFlorist(outgoing) {
  return outgoing.filter((r) => r.to === "florist");
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("formats UK numbers nicely", () => {
  assert.equal(formatPhone("447700900001"), "+44 7700 900001");
  assert.equal(formatPhone("15551234567"), "+15551234567");
});

await test("WhatsApp forms (Flows) are gone: even with a Flow set up, Wedding asks its questions in the chat", async () => {
  const s = setup({ flows: { wedding: "111", mode: "draft" } });
  const [reply, ...rest] = await s.tap("wedding", tuesday10am);
  assert.equal(reply.kind, "list");
  assert.match(reply.body, /What's the occasion\?/);
  assert.equal(rest.length, 0);
});

await test("a wedding form sent before Flows were removed is still read: thanks, and the florist alerted with the details", async () => {
  const s = setup();
  const out = await s.customer(
    {
      type: "interactive",
      interactive: {
        type: "nfm_reply",
        nfm_reply: {
          response_json: JSON.stringify({ enquiry_type: "wedding", event_type: "wedding", event_date: "2027-06-14", venue: "Leonardslee", budget: "500_1000" }),
        },
      },
    },
    tuesday10am
  );
  assert.match(out[0].body, /Thank you, Emma! We've got your details/);
  const [alert] = toFlorist(out);
  assert.match(alert.body, /🔔 Wedding enquiry/);
  assert.match(alert.body, /From: Emma Brown \(\+44 7700 900001\)/);
  assert.match(alert.body, /Date: Monday 14 June 2027/);
  assert.match(alert.body, /Reply to this message to answer Emma/);
  assert.deepEqual(alert.templateFallback.params, ["Wedding enquiry", "Emma Brown", "Monday 14 June 2027, Leonardslee"]);
  assert.equal(s.store.openEnquiries().length, 1);
});

await test("photos sent after the form are forwarded to the florist", async () => {
  const s = setup();
  await s.customer({ type: "interactive", interactive: { type: "nfm_reply", nfm_reply: { response_json: JSON.stringify({ enquiry_type: "wedding", event_date: "2027-06-14" }) } } }, tuesday10am);
  const out = await s.customer({ type: "image", image: { id: "media.1", caption: "Love this colour" } }, tuesday10am);
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, "image");
  assert.equal(out[0].to, "florist");
  assert.equal(out[0].mediaId, "media.1");
  assert.match(out[0].caption, /Emma Brown: Love this colour/);
});

await test("Talk to the florist alerts the florist, and later messages are forwarded", async () => {
  const s = setup();
  const out = await s.tap("florist", tuesday10am);
  assert.match(out[0].body, /I've let the team know/);
  assert.match(toFlorist(out)[0].body, /Wants to talk to the florist/);
  const [fwd] = await s.say("Can I change my order for Friday?", tuesday10am);
  assert.equal(fwd.to, "florist");
  assert.equal(fwd.body, "💬 Emma Brown: Can I change my order for Friday?");
});

await test("the florist's reply to an alert goes to the customer, and the enquiry is answered", async () => {
  const s = setup();
  const out = await s.tap("florist", tuesday10am);
  const alert = toFlorist(out)[0];
  const replies = await s.florist({ type: "text", text: { body: "Hi Emma, yes of course!" }, context: { id: alert.sentId } }, tuesday10am);
  assert.deepEqual(replies[0], { kind: "text", to: CUSTOMER, body: "Hi Emma, yes of course!", sender: "team" });
  assert.equal(replies[1].body, "✓ Sent to Emma");
  assert.equal(s.store.openEnquiries().length, 0);
  assert.equal(s.store.getState(CUSTOMER).handover_reason, "florist_replied");
});

await test("the florist can send a photo back to the customer", async () => {
  const s = setup();
  const alert = toFlorist(await s.tap("florist", tuesday10am))[0];
  const [toCustomer] = await s.florist({ type: "image", image: { id: "media.9", caption: "Here it is!" }, context: { id: alert.sentId } }, tuesday10am);
  assert.deepEqual(toCustomer, { kind: "image", to: CUSTOMER, mediaId: "media.9", caption: "Here it is!", sender: "team" });
});

await test("a new customer message after the florist replied opens a new enquiry", async () => {
  const s = setup();
  const alert = toFlorist(await s.tap("florist", tuesday10am))[0];
  await s.florist({ type: "text", text: { body: "Sure!" }, context: { id: alert.sentId } }, tuesday10am);
  const [fwd] = await s.say("Thanks! One more question", tuesday10am);
  assert.equal(fwd.to, "florist");
  assert.equal(s.store.openEnquiries().length, 1);
});

await test("after 24 hours, the florist's reply triggers the follow-up template instead", async () => {
  const s = setup({ followUpTemplate: "customer_follow_up" });
  const alert = toFlorist(await s.tap("florist", tuesday10am))[0];
  const later = new Date(tuesday10am.getTime() + 25 * 60 * 60 * 1000);
  const [template, note] = await s.florist({ type: "text", text: { body: "Sorry for the delay!" }, context: { id: alert.sentId } }, later);
  assert.deepEqual(template, {
    kind: "template",
    to: CUSTOMER,
    name: "customer_follow_up",
    language: "en_GB",
    params: ["Emma", settings.shopName],
    sender: "team",
  });
  assert.match(note.body, /reply window had closed/);
});

await test("without the template, the florist is told the window has closed", async () => {
  const s = setup();
  const alert = toFlorist(await s.tap("florist", tuesday10am))[0];
  const later = new Date(tuesday10am.getTime() + 25 * 60 * 60 * 1000);
  const [note] = await s.florist({ type: "text", text: { body: "Hello?" }, context: { id: alert.sentId } }, later);
  assert.equal(note.to, "florist");
  assert.match(note.body, /more than 24 hours ago/);
});

await test("the florist gets help if they don't reply to an alert, and can list open enquiries", async () => {
  const s = setup();
  await s.tap("florist", tuesday10am);
  const [help] = await s.florist({ type: "text", text: { body: "hi" } }, tuesday10am);
  assert.match(help.body, /swipe right/);
  const [list] = await s.florist({ type: "text", text: { body: "list" } }, tuesday10am);
  assert.match(list.body, /1\. Wants to talk to the florist: Emma Brown/);
});

await test("a meaningful first message is forwarded along with the greeting; 'Hello' isn't", async () => {
  const a = setup();
  const outA = await a.say("Hello", tuesday10am);
  assert.equal(toFlorist(outA).length, 0);
  const b = setup();
  const outB = await b.say("Hi, do you have sunflowers this week?", tuesday10am);
  assert.equal(outB[0].kind, "list");
  assert.match(toFlorist(outB)[0].body, /sunflowers/);
});

await test("with the relay off, nothing goes to the florist", async () => {
  const s = setup({ floristEnabled: false });
  const out = await s.tap("florist", tuesday10am);
  assert.equal(toFlorist(out).length, 0);
  assert.deepEqual(await s.say("Anyone there?", tuesday10am), []);
  assert.deepEqual(s.checks(tuesday10am), []);
});

await test("morning digest lists enquiries from while the shop was closed, once", async () => {
  const s = setup();
  await s.tap("florist", saturday6pm); // Saturday evening, shop closed
  // Tuesday 9am UK (GMT after the clocks change on 25 October) = 09:00Z
  const tuesdayMorning = new Date("2026-10-27T09:00:00Z");
  const out = s.checks(tuesdayMorning);
  const digest = out.find((r) => r.body?.startsWith("☀️"));
  assert.ok(digest, "expected a digest");
  assert.match(digest.body, /1 enquiry came in while you were closed/);
  assert.match(digest.body, /Emma Brown/);
  const again = s.checks(new Date("2026-10-27T09:05:00Z"));
  assert.equal(again.filter((r) => r.body?.startsWith("☀️")).length, 0);
});

await test("nudges an enquiry waiting over 2 hours during opening hours, then not again for 2 hours", async () => {
  const s = setup();
  await s.tap("florist", tuesday10am);
  assert.equal(s.checks(new Date(tuesday10am.getTime() + 60 * 60 * 1000)).length, 0);
  const at2h = new Date(tuesday10am.getTime() + 121 * 60 * 1000);
  const [nudge] = s.checks(at2h);
  assert.match(nudge.body, /⏳ Wants to talk to the florist from Emma Brown has been waiting 2h 1m/);
  assert.ok(nudge.relay);
  assert.equal(s.checks(new Date(at2h.getTime() + 30 * 60 * 1000)).length, 0);
});

await test("doesn't nudge while the shop is closed", async () => {
  const s = setup();
  await s.tap("florist", saturday6pm);
  const later = new Date(saturday6pm.getTime() + 3 * 60 * 60 * 1000);
  assert.equal(s.checks(later).filter((r) => r.body?.startsWith("⏳")).length, 0);
});

await test("warns when a customer's 24-hour window is about to close", async () => {
  const s = setup();
  await s.tap("florist", saturday6pm);
  const nearlyClosed = new Date(saturday6pm.getTime() + 22.5 * 60 * 60 * 1000);
  const warning = s.checks(nearlyClosed).find((r) => r.body?.startsWith("⏰"));
  assert.ok(warning, "expected a window warning");
  assert.match(warning.body, /closes in 1h 30m/);
  assert.equal(s.checks(new Date(nearlyClosed.getTime() + 10 * 60 * 1000)).filter((r) => r.body?.startsWith("⏰")).length, 0);
});

console.log(`\n${passed} tests passed`);
