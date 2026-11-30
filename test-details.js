// Offline tests for the Shop details page: reading each section's form, the shop's own greeting,
// and the reply when a shop hasn't listed any bouquets. Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import { handleIncoming } from "./conversation.js";
import { detailsComplete, normalisePhone, parseMessagesForm, renderDetails } from "./details.js";
import { closedMessage, openMessage } from "./hours.js";
import { esc } from "./layout.js";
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

await test("what the assistant says: the greeting is kept, an empty one cleared; there's no never-say field", async () => {
  const { settings: updated, errors } = parseMessagesForm(
    form({ greeting: "  Hello {name}, welcome to Boulevard!  ", quickReplies: "Thanks!\n\n We'll call you. " }),
    settings
  );
  assert.deepEqual(errors, []);
  assert.equal(updated.greeting, "Hello {name}, welcome to Boulevard!");
  assert.deepEqual(updated.quickReplies, ["Thanks!", "We'll call you."]);
  const cleared = parseMessagesForm(form({ greeting: " ", quickReplies: "" }), updated).settings;
  assert.equal(cleared.greeting, null);
  assert.match(parseMessagesForm(form({ greeting: "x".repeat(301) }), settings).errors.join(), /up to 300/);
  assert.doesNotMatch(renderDetails({ settings }), /neverSay|must never say/);
});

await test("there's no bouquets, quiet time, alert mobile, reply time or delivery areas on the page", async () => {
  const html = renderDetails({ settings: { ...settings, floristAlertPhone: "447700900999" } });
  assert.doesNotMatch(html, /floristAlertPhone|Your own mobile|quietHoursAfterReply|Quiet time|bouquet_name_|<h2>Bouquets|usualReplyTime|We usually reply|becomes your usual reply time|Delivery areas|zone_name_|delivery area/);
});

await test("the open-and-reply-time line can be turned off: the box saves, and the greeting leaves it out, open or closed", async () => {
  assert.equal(parseMessagesForm(form({ greeting: "", showOpenStatus: "on" }), settings).settings.showOpenStatus, true);
  assert.equal(parseMessagesForm(form({ greeting: "" }), settings).settings.showOpenStatus, false, "an unticked box isn't sent");

  const off = { ...settings, showOpenStatus: false };
  assert.equal(openMessage(off, "Emma"), "Hi Emma! Thanks for messaging Petal & Stem. Choose an option below, or just type your message.");
  assert.equal(closedMessage(off, "Emma", sunday11am), openMessage(off, "Emma"), "the same whether open or closed");
  assert.equal(openMessage({ ...off, greeting: "Hello {name}!" }, "Emma"), "Hello Emma! Choose an option below, or just type your message.");
  assert.match(openMessage(settings, "Emma"), /One of the team will reply/, "on unless turned off");

  const store = newShopStore();
  const message = { from: "447700900302", id: "wamid.g1", type: "text", text: { body: "Hi" } };
  const [menu] = await handleIncoming({ message, contact: { profile: { name: "Emma" } }, settings: off, store, now: sunday11am, options: {} });
  assert.equal(menu.kind, "list");
  assert.doesNotMatch(menu.body, /closed|reply/);
});

await test("the florist's own words for when open and when closed, with the reply time and next opening filled in", async () => {
  const { settings: saved, errors } = parseMessagesForm(
    form({ showOpenStatus: "on", openLine: "  We're in the shop, {name}: expect a reply {reply time}. ", closedLine: "Shop's shut! Back {next opening}." }),
    settings
  );
  assert.deepEqual(errors, []);
  assert.equal(saved.openLine, "We're in the shop, {name}: expect a reply {reply time}.");
  assert.equal(
    openMessage(saved, "Emma"),
    `Hi Emma! Thanks for messaging Petal & Stem. We're in the shop, Emma: expect a reply soon. Choose an option below, or just type your message.`
  );
  assert.match(closedMessage(saved, "Emma", sunday11am), /^Thanks for your message, Emma! Shop's shut! Back (tomorrow|today|on \w+) at \d/);
  assert.doesNotMatch(closedMessage(saved, "Emma", sunday11am), /\{/);

  const cleared = parseMessagesForm(form({ showOpenStatus: "on", openLine: " ", closedLine: "" }), saved).settings;
  assert.deepEqual([cleared.openLine, cleared.closedLine], [null, null], "emptied: back to the standard words");
  assert.match(openMessage(cleared, "Emma"), /One of the team will reply/);
  assert.match(parseMessagesForm(form({ closedLine: "x".repeat(301) }), settings).errors.join(), /When you're closed: up to 300/);

  const unticked = parseMessagesForm(form({ openLine: "Kept" }), settings).settings;
  assert.equal(unticked.openLine, "Kept", "kept while turned off, for when it's turned back on");
  assert.doesNotMatch(openMessage(unticked, "Emma"), /Kept/);

  const html = renderDetails({ settings: saved });
  assert.ok(html.includes("We&#39;re in the shop, Emma: expect a reply") || html.includes("We're in the shop, Emma: expect a reply"), "the preview uses them");
  assert.ok(html.includes("Shop&#39;s shut! Back") || html.includes("Shop's shut! Back"));
  assert.match(html, /<textarea id="closedLine" name="closedLine"[^>]*>Shop(&#39;|')s shut! Back \{next opening\}\.<\/textarea>/);
});

await test("the messages section previews the greeting, open and closed, as customers get it", async () => {
  const own = { ...settings, greeting: "Hello {name} & welcome!" };
  const html = renderDetails({ settings: own });
  assert.match(html, /<input type="checkbox" id="showOpenStatus" name="showOpenStatus" checked>/);
  assert.ok(html.includes("When you&#39;re open") || html.includes("When you're open"));
  assert.ok(html.includes("Hello Emma &amp; welcome!"), "the shop's greeting, with the sample name, escaped");
  assert.ok(html.includes(esc("One of the team will reply soon.")), "the open status line");
  assert.ok(html.includes("is closed right now"), "the closed version too");
  assert.ok(html.includes('data-standard="Hi Emma! Thanks for messaging Petal &amp; Stem."'), "the standard greeting, for when the box is emptied");

  const options = (page) => [...page.matchAll(/<div class="greet-options"[^>]*>(.*?)<\/div>/g)].map((m) => [...m[1].matchAll(/<span class="greet-option">(.*?)<\/span>/g)].map((o) => o[1]));
  const titles = ["Wedding or event", "Funeral flowers", "Delivery question", "Opening hours", "Talk to the florist"];
  assert.deepEqual(options(renderDetails({ settings: { ...own, enquiryTypes: undefined } })), [titles, titles], "the menu under both bubbles");
  const corporate = { id: "corporate", menuTitle: "Office flowers & plants weekly", keywords: ["office"], questions: [] };
  const shopMenu = [{ id: "hours", action: "hours" }, corporate];
  assert.deepEqual(options(renderDetails({ settings: { ...own, enquiryTypes: shopMenu } }))[0], ["Opening hours", "Office flowers &amp; pl…"], "the shop's own menu, in its order, cut to Instagram's 20 characters");

  const off = renderDetails({ settings: { ...own, showOpenStatus: false } });
  assert.match(off, /<input type="checkbox" id="showOpenStatus" name="showOpenStatus">/);
  assert.match(off, /<span data-status="openLine" data-standard="[^"]*" hidden>/);
  assert.match(off, /<div class="status-lines" hidden>/);
  for (const bubble of html.match(/<div class="greet-bubble">.*?<\/div>/gs)) assert.doesNotMatch(bubble, /\n/, "no line breaks inside the bubbles");
  assert.match(off, /<div data-closed hidden>/);
  assert.ok(off.includes("Every conversation starts with"));
});

await test("the address field is just Address, with a tip about the postcode and the Maps link", () => {
  const html = renderDetails({ settings });
  assert.match(html, /<label for="collectionAddress">Address<\/label>/);
  assert.match(html, /<label>Opening hours<\/label>\s*<p class="muted small">The assistant uses these to tell customers whether you(&#39;|')re open/);
  assert.match(renderDetails({ settings: { ...settings, collectionAddress: "12 West Street\nHorsham" } }), /<textarea id="collectionAddress" name="collectionAddress" rows="5"[^>]*>12 West Street\nHorsham<\/textarea>/, "on several lines");
  assert.match(html, /Include the postcode, and the assistant can send customers a Google Maps link/);
});

await test("details are done once the address is in; there's no town", async () => {
  const fresh = newShopSettings("Boulevard");
  assert.equal(detailsComplete(fresh), false);
  assert.equal(detailsComplete({ ...fresh, collectionAddress: "1 West St" }), true);
  assert.ok(!("town" in fresh));
  assert.doesNotMatch(renderDetails({ settings }), /name="town"|>Town</);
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
    section: "about",
    errors: ["Address can't be empty."],
    formValues: { ...settings, collectionAddress: "Typed address" },
  });
  const titles = ["About the shop and opening hours", "What the assistant says"];
  for (const title of titles) assert.ok(html.includes(title), title);
  assert.deepEqual(titles.map((t) => html.indexOf(t)), titles.map((t) => html.indexOf(t)).toSorted((a, b) => a - b), "in this order");
  assert.ok(html.includes("Typed address"));
  assert.ok(html.includes("Not saved"));
  assert.ok(!html.includes("<b>Shop</b>"));
  assert.ok(html.includes('action="/admin/details/about#about"'));
});

console.log(`\n${passed} tests passed`);
