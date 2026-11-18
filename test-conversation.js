// Offline tests for the whole conversation. Uses an in-memory database and fake postcode lookups.
// Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import { detectIntent, findProductMention, handleIncoming, menuMessage } from "./conversation.js";
import { formatOpeningHours } from "./hours.js";
import { newShopStore } from "./test-helpers.js";

const settings = JSON.parse(fs.readFileSync(new URL("./test-settings.json", import.meta.url), "utf8"));
const deliveryLookups = {
  postcode: async (pc) => (pc === "RH13 1EE" ? { postcode: pc, outcode: "RH13", area: "Horsham" } : null),
  outcode: async () => null,
};

// UK times in October 2026 (BST = UTC+1)
const tuesday10am = new Date("2026-10-20T09:00:00Z");
const saturday6pm = new Date("2026-10-24T17:00:00Z");

let counter = 0;
function makeChat({ allowReset = false } = {}) {
  const store = newShopStore();
  const contact = { profile: { name: "Emma" } };
  const from = "447700900001";
  return {
    store,
    async say(text, now) {
      const message = { from, id: `wamid.${++counter}`, type: "text", text: { body: text } };
      return handleIncoming({ message, contact, settings, store, now, deliveryLookups, options: { allowReset } });
    },
    async tap(id, title, now, kind = "list_reply") {
      const message = { from, id: `wamid.${++counter}`, type: "interactive", interactive: { type: kind, [kind]: { id, title } } };
      return handleIncoming({ message, contact, settings, store, now, deliveryLookups, options: { allowReset } });
    },
    async resend(message, now) {
      return handleIncoming({ message, contact, settings, store, now, deliveryLookups });
    },
  };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("menu fits WhatsApp's limits", () => {
  const menu = menuMessage(settings, "Hello");
  assert.ok(menu.button.length <= 20);
  const rows = menu.sections.flatMap((s) => s.rows);
  assert.ok(rows.length <= 10);
  for (const row of rows) {
    assert.ok(row.title.length <= 24, `title too long: ${row.title}`);
    assert.ok(row.description.length <= 72, `description too long: ${row.description}`);
  }
  assert.ok(menu.footer.length <= 60);
});

await test("first message while closed gets the closed greeting with the menu", async () => {
  const chat = makeChat();
  const [reply] = await chat.say("Hello", saturday6pm);
  assert.equal(reply.kind, "list");
  assert.match(reply.body, /closed right now/);
  assert.match(reply.body, /on Tuesday at 8:30am/);
});

await test("first message while open gets the open greeting with the menu", async () => {
  const chat = makeChat();
  const [reply] = await chat.say("Hi there", tuesday10am);
  assert.equal(reply.kind, "list");
  assert.ok(reply.body.includes(settings.usualReplyTime));
});

await test("a follow-up message is left for the team", async () => {
  const chat = makeChat();
  await chat.say("Hello", tuesday10am);
  const replies = await chat.say("I'd like something for my mum", tuesday10am);
  assert.deepEqual(replies, []);
});

await test("tapping Opening hours lists the hours and address", async () => {
  const chat = makeChat();
  const [reply] = await chat.tap("hours", "Opening hours", saturday6pm);
  assert.match(reply.body, /Tuesday to Saturday: 8:30am to 5:30pm/);
  assert.match(reply.body, /Closed: Monday and Sunday/);
  assert.match(reply.body, /closed right now/);
  assert.ok(reply.body.includes(settings.collectionAddress));
});

await test("typing 'are you open tomorrow?' answers with the hours", async () => {
  const chat = makeChat();
  const [reply] = await chat.say("Are you open tomorrow?", tuesday10am);
  assert.match(reply.body, /We're open now/);
});

await test("tapping Delivery asks for the postcode, then checks it", async () => {
  const chat = makeChat();
  const [ask] = await chat.tap("delivery", "Delivery question", tuesday10am);
  assert.match(ask.body, /What's the delivery postcode/);
  const [answer] = await chat.say("rh131ee", tuesday10am);
  assert.match(answer.body, /£5\.00/);
  assert.match(answer.body, /delivery today/);
});

await test("wedding enquiry hands over to the team and goes quiet", async () => {
  const chat = makeChat();
  const [reply] = await chat.say("Do you do weddings?", tuesday10am);
  assert.match(reply.body, /Congratulations/);
  assert.equal(chat.store.getState("447700900001").handover_reason, "wedding");
  const details = await chat.say("It's on 14 June at Leonardslee", tuesday10am);
  assert.deepEqual(details, []);
});

await test("funeral choice replies gently and hands over", async () => {
  const chat = makeChat();
  const [reply] = await chat.tap("funeral", "Funeral flowers", tuesday10am);
  assert.match(reply.body, /sorry for your loss/);
  assert.equal(chat.store.getState("447700900001").handover_reason, "funeral");
});

await test("'menu' brings the menu back and ends the handover", async () => {
  const chat = makeChat();
  await chat.tap("florist", "Talk to the florist", tuesday10am);
  const [reply] = await chat.say("menu", tuesday10am);
  assert.equal(reply.kind, "list");
  assert.equal(chat.store.getState("447700900001").handover_until, null);
});

await test("Talk to the florist while closed says when they'll reply", async () => {
  const chat = makeChat();
  const [reply] = await chat.tap("florist", "Talk to the florist", saturday6pm);
  assert.match(reply.body, /we'll reply when we open on Tuesday at 8:30am/);
});

await test("handover lasts 24 hours, then the bot can greet again", async () => {
  const chat = makeChat();
  await chat.tap("florist", "Talk to the florist", tuesday10am);
  const nextDay = new Date(tuesday10am.getTime() + 25 * 60 * 60 * 1000);
  const [reply] = await chat.say("Hello again", nextDay);
  assert.equal(reply.kind, "list");
});

await test("a message from an 'Ask on WhatsApp' link answers about that bouquet", async () => {
  const chat = makeChat();
  const [reply] = await chat.say("Hi! I'd like to ask about the Pastel Hand-Tied (£45).", tuesday10am);
  assert.equal(reply.kind, "buttons");
  assert.match(reply.body, /Pastel Hand-Tied is £45/);
  assert.deepEqual(reply.buttons.map((b) => b.id), ["delivery", "florist", "menu"]);
  assert.ok(reply.buttons.every((b) => b.title.length <= 20));
});

await test("tapping a reply button works like a menu choice", async () => {
  const chat = makeChat();
  const [reply] = await chat.tap("delivery", "Check delivery", tuesday10am, "button_reply");
  assert.match(reply.body, /What's the delivery postcode/);
});

await test("Bouquets and prices lists the products", async () => {
  const chat = makeChat();
  const [reply] = await chat.tap("products", "Bouquets and prices", tuesday10am);
  assert.match(reply.body, /Florist's Choice: £40/);
});

await test("duplicate webhooks are ignored", async () => {
  const chat = makeChat();
  const message = { from: "447700900001", id: "wamid.same", type: "text", text: { body: "Hello" } };
  assert.equal((await chat.resend(message, tuesday10am)).length, 1);
  assert.deepEqual(await chat.resend(message, tuesday10am), []);
});

await test("'reset' only works in test mode", async () => {
  const normal = makeChat();
  await normal.say("Hello", tuesday10am);
  assert.deepEqual(await normal.say("reset", tuesday10am), []);

  const testing = makeChat({ allowReset: true });
  await testing.say("Hello", tuesday10am);
  const [confirm] = await testing.say("reset", tuesday10am);
  assert.match(confirm.body, /Conversation reset/);
  const [again] = await testing.say("Hello", tuesday10am);
  assert.equal(again.kind, "list");
});

await test("keywords map to the right choices", () => {
  assert.equal(detectIntent("Can I speak to someone?"), "florist");
  assert.equal(detectIntent("I need a funeral wreath"), "funeral");
  assert.equal(detectIntent("what's your address"), "hours");
  assert.equal(detectIntent("do you have orange roses"), null);
  assert.equal(findProductMention("is the florists choice nice?", settings)?.id, "florists-choice");
});

await test("opening hours are grouped neatly", () => {
  assert.equal(
    formatOpeningHours(settings),
    "Tuesday to Saturday: 8:30am to 5:30pm\nClosed: Monday and Sunday"
  );
  const shortSaturday = { ...settings, openingHours: { ...settings.openingHours, Saturday: { open: "08:30", close: "17:00" } } };
  assert.equal(
    formatOpeningHours(shortSaturday),
    "Tuesday to Friday: 8:30am to 5:30pm\nSaturday: 8:30am to 5pm\nClosed: Monday and Sunday"
  );
});

console.log(`\n${passed} tests passed`);
