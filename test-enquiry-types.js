// Offline tests for florists' own enquiry types and questions (the Enquiry questions PRD): checking
// them, the menu and keywords, must-answer questions, the enquiry's own copy of its questions, and
// labels for the florist. Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import { detectIntent, handleIncoming, menuMessage } from "./conversation.js";
import { DEFAULT_ENQUIRY_TYPES, checkEnquiryTypes, enquiryTypesFor, matchEnquiryType, newTypeId } from "./enquiry-types.js";
import { describeEnquiry, enquiryLabel, shortSummary } from "./flows.js";
import { runScheduledChecks } from "./scheduler.js";
import { newShopStore } from "./test-helpers.js";

const base = JSON.parse(fs.readFileSync(new URL("./test-settings.json", import.meta.url), "utf8"));
const tuesday10am = new Date("2026-10-20T09:00:00Z");

const corporate = {
  id: "corporate",
  menuTitle: "Corporate flowers",
  menuDescription: "Offices, receptions and events",
  keywords: ["corporate", "office", "reception"],
  intro: "Thanks for thinking of us for your business.",
  thanks: "Thanks {name}, we'll be in touch {when}.",
  questions: [
    { id: "company", label: "Company", ask: "What's the company called?", kind: "text", required: true },
    { id: "often", label: "How often", ask: "How often would you like flowers?", kind: "choice", options: ["Weekly", "Fortnightly", "Monthly"], required: false },
  ],
};

function makeChat(settings, { floristEnabled = false } = {}) {
  const store = newShopStore();
  let n = 0;
  const from = "447700900001";
  const send = (message) => handleIncoming({ message: { from, id: `m${++n}`, ...message }, contact: { profile: { name: "Emma" } }, settings, store, now: tuesday10am, options: { floristEnabled } });
  return {
    store,
    say: (body) => send({ type: "text", text: { body } }),
    tap: (id, title) => send({ type: "interactive", interactive: { type: "button_reply", button_reply: { id, title } } }),
    enquiry: () => store.openEnquiries()[0],
  };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("without its own types, a shop has Stem Chat's wedding and funeral, which pass every check", () => {
  assert.deepEqual(enquiryTypesFor(base).map((t) => t.id), ["wedding", "funeral"]);
  assert.deepEqual(checkEnquiryTypes(DEFAULT_ENQUIRY_TYPES), []);
  const copy = enquiryTypesFor(base);
  copy[0].menuTitle = "changed";
  assert.equal(enquiryTypesFor(base)[0].menuTitle, "Wedding or event", "callers get a copy");
});

await test("checks: limits, missing parts, keywords used twice or clashing with the menu, options that don't fit", () => {
  const bad = [
    { ...corporate, menuTitle: "A title far too long for a WhatsApp list row", keywords: ["office", "delivery"], questions: [] },
    { ...corporate, id: "c2", menuTitle: "Second", thanks: "", keywords: ["Office"], questions: [{ id: "q", label: "", ask: "", kind: "choice", options: ["Only one option that is far too long"], required: false }] },
  ];
  const errors = checkEnquiryTypes(bad).join("\n");
  assert.match(errors, /menu title can be up to 24 characters/);
  assert.match(errors, /"delivery" already means Delivery question in the menu/);
  assert.match(errors, /add at least one question/);
  assert.match(errors, /Second: "Office" is already a keyword for A title far too long/);
  assert.match(errors, /Second: add a thank-you message/);
  assert.match(errors, /question 1: type the question/);
  assert.match(errors, /give the answer a short label/);
  assert.match(errors, /give at least 2 options to tap/);
  assert.match(errors, /options can be up to 20 characters/);
  assert.match(checkEnquiryTypes(Array.from({ length: 7 }, (_, i) => ({ ...corporate, id: `t${i}`, keywords: [] }))).join(), /up to 6 enquiry types/);
  assert.equal(newTypeId("Delivery"), "delivery-2", "never one of the menu's own ids");
  assert.equal(newTypeId("Corporate flowers!", ["corporate-flowers"]), "corporate-flowers-2");
});

await test("the menu lists the shop's types, then the four it always has; keywords start a type, whole words only", () => {
  const settings = { ...base, enquiryTypes: [corporate, DEFAULT_ENQUIRY_TYPES[1]] };
  const rows = menuMessage(settings, "Hi").sections[0].rows;
  assert.deepEqual(rows.map((r) => r.id), ["corporate", "funeral", "delivery", "products", "hours", "florist"]);
  assert.equal(detectIntent("Do you do office flowers?", settings), "corporate");
  assert.equal(detectIntent("I need a funeral wreath", settings), "funeral");
  assert.equal(detectIntent("Do you do weddings?", settings), null, "wedding was removed");
  assert.equal(matchEnquiryType("officer", settings), null, "whole words only");
  assert.equal(detectIntent("Can I talk to someone about an office order?", settings), "florist", "asking for a person comes first");
  assert.equal(detectIntent("Do you deliver?", settings), "delivery");
  assert.deepEqual(menuMessage({ ...base, enquiryTypes: [] }, "Hi").sections[0].rows.map((r) => r.id), ["delivery", "products", "hours", "florist"]);
});

await test("a florist's own type: its opening message, a must-answer question asked again once, tap-to-choose, its thank-you, its title on the alert", async () => {
  const chat = makeChat({ ...base, enquiryTypes: [corporate] }, { floristEnabled: true });
  const [first] = await chat.say("Do you do office flowers?");
  assert.equal(first.kind, "text", "must answer: no skip button");
  assert.match(first.body, /^Thanks for thinking of us for your business\.\n\nWhat's the company called\?$/);
  const [again] = await chat.say("skip");
  assert.match(again.body, /^This one really helps the team\. What's the company called\?/);
  const [often] = await chat.say("Acme Ltd");
  assert.deepEqual(often.buttons.map((b) => [b.id, b.title]), [["q:often:0", "Weekly"], ["q:often:1", "Fortnightly"], ["q:often:2", "Monthly"]]);
  const [thanks, alert] = await chat.tap("q:often:1", "Fortnightly");
  assert.equal(thanks.body, "Thanks Emma, we'll be in touch the same day.");
  assert.match(alert.body, /^🔔 Corporate flowers\nFrom: Emma[\s\S]*Company: Acme Ltd\nHow often: Fortnightly/);
  assert.equal(chat.store.getState("447700900001").handover_reason, "corporate");
});

await test("a must-answer question skipped twice takes whatever they say; a typed 'skip' skips an ordinary question", async () => {
  const chat = makeChat({ ...base, enquiryTypes: [corporate] });
  await chat.say("office flowers please");
  await chat.say("skip");
  await chat.say("not sure");
  assert.equal(chat.enquiry().details.answers.company, "not sure");
  const plain = makeChat(base);
  await plain.say("Do you do weddings?");
  await plain.tap("q:occasion:0", "Wedding");
  await plain.say("skip");
  assert.equal(plain.enquiry().details.answers.date, null);
});

await test("editing or removing a type mid-chat changes nothing for that customer; their enquiry keeps its title", async () => {
  const settings = { ...base, enquiryTypes: [corporate] };
  const chat = makeChat(settings);
  await chat.say("office flowers");
  settings.enquiryTypes = [{ ...corporate, menuTitle: "Business", questions: [{ id: "x", label: "X", ask: "A new question?", kind: "text", required: false }] }];
  const [next] = await chat.say("Acme Ltd");
  assert.match(next.body, /How often would you like flowers\?/, "the questions they started with");
  settings.enquiryTypes = [];
  const [done] = await chat.tap("q:often:2", "Monthly");
  assert.match(done.body, /Thanks Emma/);
  const e = chat.store.getEnquiry(chat.enquiry().id);
  assert.equal(enquiryLabel(e.type, e.details), "Corporate flowers");
  assert.deepEqual(describeEnquiry(e.details), ["Company: Acme Ltd", "How often: Monthly"]);
  assert.equal(shortSummary(e.type, e.details), "Acme Ltd, Monthly");
});

await test("labels: old enquiries read as before; unknown types get a tidy name; the morning summary uses the enquiry's title", () => {
  assert.equal(enquiryLabel("wedding", { date: "x" }), "Wedding enquiry");
  assert.deepEqual(describeEnquiry({ eventType: "Wedding", venue: "Leonardslee" }), ["Event: Wedding", "Venue: Leonardslee"]);
  assert.equal(shortSummary("wedding", { date: "14 June", venue: "Leonardslee" }), "14 June, Leonardslee");
  assert.equal(enquiryLabel("sympathy-at-home"), "Sympathy at home");
  assert.deepEqual(describeEnquiry({ title: "T", questions: [{ id: "a", label: "A" }], answers: { a: null }, message: "All in one go" }), ["Their message: All in one go"]);

  const store = newShopStore();
  const at = new Date("2026-10-20T06:00:00Z"); // before opening
  store.upsertCustomer("447700900002", "Ann", at);
  store.createEnquiry({ waId: "447700900002", type: "corporate", details: { title: "Corporate flowers", questions: [{ id: "company", label: "Company" }], answers: { company: "Acme" } }, at });
  const [digest] = runScheduledChecks({ store, settings: base, now: tuesday10am, options: { floristEnabled: true } });
  assert.match(digest.body, /1\. Corporate flowers: Ann – Acme/);
});

console.log(`\n${passed} tests passed`);
