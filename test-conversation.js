// Offline tests for the whole conversation. Uses an in-memory database.
// Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import { detectIntent, handleIncoming, menuMessage } from "./conversation.js";
import { formatOpeningHours } from "./hours.js";
import { DEFAULT_ENQUIRY_TYPES } from "./enquiry-types.js";
import { questionMessage } from "./questions.js";
import { newShopStore } from "./test-helpers.js";

const settings = JSON.parse(fs.readFileSync(new URL("./test-settings.json", import.meta.url), "utf8"));

// UK times in October 2026 (BST = UTC+1)
const tuesday10am = new Date("2026-10-20T09:00:00Z");
const saturday6pm = new Date("2026-10-24T17:00:00Z");

let counter = 0;
function makeChat({ allowReset = false, floristEnabled = false, name = "Emma" } = {}) {
  const store = newShopStore();
  const contact = { profile: { name } };
  const from = "447700900001";
  const options = { allowReset, floristEnabled };
  return {
    store,
    async say(text, now) {
      const message = { from, id: `wamid.${++counter}`, type: "text", text: { body: text } };
      return handleIncoming({ message, contact, settings, store, now, options });
    },
    async tap(id, title, now, kind = "list_reply") {
      const message = { from, id: `wamid.${++counter}`, type: "interactive", interactive: { type: kind, [kind]: { id, title } } };
      return handleIncoming({ message, contact, settings, store, now, options });
    },
    async photo(caption, now) {
      const message = { from, id: `wamid.${++counter}`, type: "image", image: { id: "media-1", caption } };
      return handleIncoming({ message, contact, settings, store, now, options });
    },
    async resend(message, now) {
      return handleIncoming({ message, contact, settings, store, now });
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

await test("with no name (an Instagram account without one), the greeting and thanks leave it out", async () => {
  const closed = await makeChat({ name: null }).say("Hello", saturday6pm);
  assert.match(closed[0].body, /^Thanks for your message! Petal & Stem is closed/);
  assert.doesNotMatch(closed[0].body, /there|null|undefined|\{name\}/);
  assert.ok(closed[0].sections[0].rows.length > 0, "with the menu's options");
  const open = await makeChat({ name: "  " }).say("Hello", tuesday10am);
  assert.match(open[0].body, /^Hi! Thanks for messaging/, "a blank name counts as none");
  const named = await makeChat().say("Hello", saturday6pm);
  assert.match(named[0].body, /^Thanks for your message, Emma!/);
});

await test("first message while open gets the open greeting with the menu", async () => {
  const chat = makeChat();
  const [reply] = await chat.say("Hi there", tuesday10am);
  assert.equal(reply.kind, "list");
  assert.ok(reply.body.includes("will reply soon"));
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

await test("tapping Delivery sends the shop's delivery information; a postcode isn't checked, it goes to the team", async () => {
  const chat = makeChat({ floristEnabled: true });
  const [info, ...more] = await chat.tap("delivery", "Delivery question", tuesday10am);
  assert.equal(info.kind, "text");
  assert.match(info.body, /^Flower Delivery Service\n\nSame Day Delivery\nOrder by 1pm/);
  assert.match(info.body, /Please note: We can't guarantee delivery to Gatwick Airport, so please call us to check\.$/);
  assert.deepEqual(more, [], "nothing else, and nothing waits for a postcode");
  assert.equal(chat.store.getState("447700900001").awaiting, null);
  const replies = await chat.say("rh131ee", tuesday10am);
  assert.ok(replies.some((r) => r.to === "florist" && /rh131ee/.test(r.body)), "passed to the team");
  assert.ok(!replies.some((r) => /£|deliver to|isn't a UK postcode/i.test(r.body ?? "")), "not checked");
});

const later = (minutes) => new Date(tuesday10am.getTime() + minutes * 60 * 1000);
const enquiryOf = (chat) => chat.store.openEnquiries()[0];

await test("without a Flow, a wedding enquiry is asked one question at a time, then handed to the team with the answers", async () => {
  const chat = makeChat({ floristEnabled: true });
  const [first] = await chat.say("Do you do weddings?", tuesday10am);
  assert.equal(first.kind, "list");
  assert.match(first.body, /^Congratulations![\s\S]*What's the occasion\?$/);
  assert.equal(enquiryOf(chat).type, "wedding", "the inbox shows it straight away");
  assert.equal(chat.store.getState("447700900001").handover_until, null, "still answering, not handed over");

  const [date] = await chat.tap("q:occasion:0", "Wedding", tuesday10am);
  assert.match(date.body, /What's the date/);
  assert.deepEqual(date.buttons, [{ id: "q:skip", title: "Not sure yet" }]);
  const [venue] = await chat.say("Saturday 14 June 2027", tuesday10am);
  assert.match(venue.body, /venue/);
  const [budget] = await chat.say("Leonardslee", tuesday10am);
  assert.equal(budget.kind, "list");
  const [ideas] = await chat.say("£500 to £1,000", tuesday10am); // typed, matching an option
  assert.match(ideas.body, /colours/);
  const [thanks, alert, ...rest] = await chat.say("Blush pinks and lots of greenery", tuesday10am);
  assert.match(thanks.body, /Thank you, Emma! We've got your details/);
  assert.equal(alert.to, "florist");
  assert.match(alert.body, /Wedding or event[\s\S]*Event: Wedding\nDate: Saturday 14 June 2027\nVenue: Leonardslee\nBudget: £500 to £1,000\nIdeas: Blush pinks and lots of greenery/);
  assert.deepEqual(rest, []);
  assert.deepEqual(enquiryOf(chat).details.answers, { occasion: "Wedding", date: "Saturday 14 June 2027", venue: "Leonardslee", budget: "£500 to £1,000", ideas: "Blush pinks and lots of greenery" });
  assert.equal(enquiryOf(chat).details.title, "Wedding or event", "the enquiry keeps the type's title");
  assert.equal(chat.store.getState("447700900001").handover_reason, "wedding");
  const after = await chat.say("Thanks!", tuesday10am);
  assert.deepEqual(after.map((m) => m.to), ["florist"], "then the team takes over: passed on, no automatic reply");
});

await test("funeral questions are gentle, can be skipped, and a typed answer that isn't an option is kept as typed", async () => {
  const chat = makeChat();
  const [first] = await chat.tap("funeral", "Funeral flowers", tuesday10am);
  assert.match(first.body, /^We're so sorry for your loss[\s\S]*When is the funeral\?$/);
  await chat.tap("q:skip", "Not sure yet", tuesday10am);
  const [tribute] = await chat.say("Co-op Funeralcare", tuesday10am);
  assert.equal(tribute.kind, "list");
  assert.ok(tribute.sections[0].rows.some((r) => r.title === "Flowers for the home"), "row titles fit WhatsApp's 24 characters");
  await chat.tap("q:tribute:0", "Wreath", tuesday10am);
  await chat.say("about £80", tuesday10am);
  const [thanks] = await chat.tap("q:skip", "Later", tuesday10am, "button_reply");
  assert.match(thanks.body, /Thank you, Emma\. We've got everything we need for now/);
  assert.deepEqual(enquiryOf(chat).details.answers, { date: null, director: "Co-op Funeralcare", tribute: "Wreath", budget: "about £80", card: null });
  assert.equal(chat.store.getState("447700900001").handover_reason, "funeral");
});

await test("a tap on an earlier question's options changes that answer, and the current question is asked again", async () => {
  const chat = makeChat();
  await chat.say("Do you do weddings?", tuesday10am);
  await chat.tap("q:occasion:0", "Wedding", tuesday10am);
  const [again] = await chat.tap("q:occasion:1", "Engagement or party", tuesday10am);
  assert.match(again.body, /What's the date/);
  assert.deepEqual(enquiryOf(chat).details.answers, { occasion: "Engagement or party" });
});

await test("off script, the questions stop and what they've said so far goes to the team", async () => {
  // Asking for a person.
  const person = makeChat({ floristEnabled: true });
  await person.say("Do you do weddings?", tuesday10am);
  await person.tap("q:occasion:0", "Wedding", tuesday10am);
  const [handed, alert] = await person.say("Can I just speak to someone?", tuesday10am);
  assert.match(handed.body, /^Thanks, Emma\. I've passed this on/);
  assert.match(alert.body, /Event: Wedding[\s\S]*They stopped part-way through the questions/);
  assert.equal(person.store.getState("447700900001").handover_reason, "wedding");

  // Everything in one long message.
  const long = makeChat();
  await long.say("Do you do weddings?", tuesday10am);
  const story = "Hi! We're getting married on 14 June 2027 at Leonardslee, about 80 guests, budget around a thousand pounds, and we love blush pinks with lots of greenery and some white roses.";
  await long.say(story, tuesday10am);
  assert.equal(enquiryOf(long).details.message, story);
  assert.deepEqual(enquiryOf(long).details.answers, {});

  // A photo, except at the ideas question, where it's the answer.
  const photo = makeChat({ floristEnabled: true });
  await photo.tap("funeral", "Funeral flowers", tuesday10am);
  const [, , forwarded] = await photo.photo("", tuesday10am);
  assert.equal(forwarded.to, "florist", "the photo is passed on");
  const ideas = makeChat({ floristEnabled: true });
  await ideas.say("Do you do weddings?", tuesday10am);
  await ideas.tap("q:occasion:0", "Wedding", tuesday10am);
  await ideas.tap("q:skip", "Not sure yet", tuesday10am);
  await ideas.tap("q:skip", "Not decided yet", tuesday10am);
  await ideas.tap("q:budget:4", "Not sure yet", tuesday10am);
  const [thanks, alert2, photoOn] = await ideas.photo("Like this", tuesday10am);
  assert.match(thanks.body, /We've got your details/);
  assert.match(alert2.body, /Ideas: Like this/);
  assert.equal(photoOn.to, "florist");
});

await test("'menu' ends the questions; a day later, or once the team has answered, they're over", async () => {
  const chat = makeChat();
  await chat.say("Do you do weddings?", tuesday10am);
  const [menu] = await chat.say("menu", tuesday10am);
  assert.equal(menu.kind, "list");
  assert.equal(chat.store.getState("447700900001").awaiting, null);

  const old = makeChat();
  await old.say("Do you do weddings?", tuesday10am);
  const replies = await old.say("Are you open tomorrow?", later(25 * 60));
  assert.match(replies[0].body, /Our opening hours/, "not taken as the occasion");

  const answered = makeChat();
  await answered.say("Do you do weddings?", tuesday10am);
  answered.store.markAnswered("447700900001", later(1));
  const [hours] = await answered.say("Are you open tomorrow?", later(2));
  assert.match(hours.body, /Our opening hours/);
});

await test("every question fits WhatsApp's limits", () => {
  for (const type of DEFAULT_ENQUIRY_TYPES.filter((t) => !t.action)) {
    type.questions.forEach((step, i) => {
      const m = questionMessage(step, { intro: i === 0 ? type.intro : null });
      if (m.kind === "buttons") {
        assert.ok(m.buttons.length <= 3);
        for (const b of m.buttons) assert.ok(b.title.length <= 20, `button too long: ${b.title}`);
      } else {
        assert.ok(m.button.length <= 20);
        const rows = m.sections.flatMap((s) => s.rows);
        assert.ok(rows.length <= 10);
        for (const r of rows) assert.ok(r.title.length <= 24 && r.id.length <= 200, `row too long: ${r.title}`);
      }
      assert.ok(m.body.length <= 1024);
    });
  }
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

await test("tapping a reply button works like a menu choice", async () => {
  const chat = makeChat();
  const [reply] = await chat.tap("delivery", "Check delivery", tuesday10am, "button_reply");
  assert.match(reply.body, /^Flower Delivery Service/);
});

await test("bouquets and prices aren't on the menu; asking about them, or an old menu's tap, gets the made-to-order reply", async () => {
  const chat = makeChat();
  const [menu] = await chat.say("Hello", tuesday10am);
  assert.ok(!menu.sections[0].rows.some((r) => r.id === "products"));
  const [asked] = await chat.say("How much are your bouquets?", tuesday10am);
  assert.match(asked.body, /Every bouquet is made to order/);
  assert.doesNotMatch(asked.body, /Florist's Choice|£/);
  const [tapped] = await chat.tap("products", "Bouquets and prices", tuesday10am);
  assert.match(tapped.body, /Every bouquet is made to order/);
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
  assert.equal(detectIntent("what are your prices?"), "products");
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
