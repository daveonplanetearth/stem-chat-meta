// Offline tests for the shared inbox: conversation list and detail, the reply/photo/follow-up
// actions, WhatsApp Business app echoes, and the page. Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import { parseSettingsForm } from "./admin.js";
import { handleIncoming } from "./conversation.js";
import { conversationDetail, conversationList, handleInbox, recordAppEcho, renderInboxPage, unreadCount, waitingCount, windowInfo } from "./inbox.js";
import { newShopStore } from "./test-helpers.js";

const settings = JSON.parse(fs.readFileSync(new URL("./test-settings.json", import.meta.url), "utf8"));
const CUSTOMER = "447700900301";
const OTHER = "447700900302";
const FLORIST = "447700900999";
const tuesday10am = new Date("2026-10-20T09:00:00Z");
const HOUR = 60 * 60 * 1000;

let counter = 0;
async function customerSays(store, waId, text, now, name = "Emma Brown") {
  const message = { from: waId, id: `wamid.in${++counter}`, type: "text", text: { body: text } };
  return handleIncoming({ message, contact: { profile: { name } }, settings, store, now, options: {} });
}

// A pretend server: records what the inbox asks it to send.
function fakeCtx(store, extra = {}) {
  const sent = [];
  const uploads = [];
  return {
    sent,
    uploads,
    ctx: {
      store,
      floristId: FLORIST,
      getSettings: () => settings,
      followUpTemplate: null,
      templateLanguage: "en_GB",
      sendToCustomer: async (waId, reply) => {
        sent.push({ waId, ...reply });
        return { ok: true, id: `wamid.out${sent.length}` };
      },
      uploadMedia: async (bytes, mimeType) => {
        uploads.push({ size: bytes.length, mimeType });
        return "uploaded.1";
      },
      fetchMedia: async (id) => (id === "media.ok" ? { mimeType: "image/jpeg", bytes: Buffer.from([1, 2, 3]) } : null),
      ...extra,
    },
  };
}

// Calls the inbox routes with a pretend request and response.
async function call(ctx, method, path, body, headers = { "x-requested-with": "inbox" }) {
  const req = { method, headers };
  const res = {
    status: null,
    headers: null,
    body: null,
    writeHead(status, h) {
      this.status = status;
      this.headers = h;
    },
    end(b) {
      this.body = b;
    },
  };
  const url = new URL(`http://localhost${path}`);
  const readBody = async () => Buffer.from(body ? JSON.stringify(body) : "");
  const handled = await handleInbox({ req, res, url, readBody, ctx });
  const isJson = res.headers?.["Content-Type"] === "application/json";
  return { handled, status: res.status, headers: res.headers, json: isJson ? JSON.parse(res.body) : null, body: res.body };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("reply window: open for 24 hours after the customer's last message", () => {
  assert.deepEqual(windowInfo(null), { open: false, remainingMinutes: 0 });
  assert.deepEqual(windowInfo(tuesday10am, new Date(tuesday10am.getTime() + 2 * HOUR)), { open: true, remainingMinutes: 22 * 60 });
  assert.equal(windowInfo(tuesday10am, new Date(tuesday10am.getTime() + 25 * HOUR)).open, false);
});

await test("handing over creates an enquiry even without the phone relay, so it shows as waiting", async () => {
  const store = newShopStore();
  await customerSays(store, CUSTOMER, "Can I speak to someone?", tuesday10am);
  assert.equal(waitingCount(store), 1);
  const [c] = conversationList(store, { now: tuesday10am });
  assert.equal(c.needsReply, true);
  assert.equal(c.type, "florist");
  assert.equal(c.assistantPaused, true);
});

await test("list puts waiting conversations first, hides the florist, and labels who spoke last", async () => {
  const store = newShopStore();
  await customerSays(store, OTHER, "Hello", tuesday10am, "Ann Lee"); // assistant greets; nothing waiting
  await customerSays(store, CUSTOMER, "Do you do weddings?", new Date(tuesday10am.getTime() - HOUR)); // waiting
  store.saveMessage({ id: "f1", waId: FLORIST, direction: "in", type: "text", body: "list", at: tuesday10am, sender: "florist" });
  const list = conversationList(store, { now: tuesday10am, floristId: FLORIST });
  assert.deepEqual(list.map((c) => c.waId), [CUSTOMER, OTHER]);
  assert.equal(list[0].waitingMinutes, 60);
  assert.equal(list[1].needsReply, false);
  assert.equal(list[1].previewFrom, "customer");
});

await test("a new customer is tagged for 3 days and highlighted until the team replies; a regular from before Stem Chat isn't new", async () => {
  const store = newShopStore();
  await customerSays(store, CUSTOMER, "Hello, first time here", tuesday10am);
  // A regular whose past chats were imported when the shop connected.
  store.saveMessage({ id: "h1", waId: OTHER, direction: "in", type: "text", body: "Thanks for the roses!", at: new Date(tuesday10am.getTime() - 60 * 24 * HOUR), sender: "customer", origin: "history" });
  await customerSays(store, OTHER, "Hi again", tuesday10am, "Ann Lee");
  const flags = () => Object.fromEntries(conversationList(store, { now: tuesday10am }).map((c) => [c.waId, [c.newCustomer, c.highlight]]));
  assert.deepEqual(flags(), { [CUSTOMER]: [true, true], [OTHER]: [false, false] });

  store.saveMessage({ id: "t1", waId: CUSTOMER, direction: "out", type: "text", body: "Welcome!", at: tuesday10am, sender: "team" });
  assert.deepEqual(flags()[CUSTOMER], [true, false], "still new, no longer highlighted once replied to");
  const [c] = conversationList(store, { now: new Date(tuesday10am.getTime() + 4 * 24 * HOUR), days: 30 }).filter((x) => x.waId === CUSTOMER);
  assert.equal(c.newCustomer, false, "after 3 days they're not new");
});

await test("unread: customer messages since the shop last had the conversation open or replied; the super-admin looking doesn't count", async () => {
  const store = newShopStore();
  // The inbox marks it read at the real time, so these are around now.
  const start = Date.now() - 60 * 60 * 1000;
  const at = (minutes) => new Date(start + minutes * 60 * 1000);
  // Imported past chats are never unread.
  store.saveMessage({ id: "h1", waId: CUSTOMER, direction: "in", type: "text", body: "Old", at: at(-60 * 24 * 30), sender: "customer", origin: "history" });
  await customerSays(store, CUSTOMER, "Hello", at(0));
  await customerSays(store, CUSTOMER, "Do you have tulips?", at(1));
  const unread = () => conversationList(store, { now: at(10) }).find((c) => c.waId === CUSTOMER).unread;
  assert.equal(unread(), 2, "the assistant's replies don't mark it read");

  const { ctx } = fakeCtx(store);
  await call({ ...ctx, account: { superAdmin: true } }, "GET", `/admin/api/conversations/${CUSTOMER}?seen=1`);
  assert.equal(unread(), 2, "the super-admin looking in");
  await call(ctx, "GET", `/admin/api/conversations/${CUSTOMER}`);
  assert.equal(unread(), 2, "loaded in a hidden tab");
  await call(ctx, "GET", `/admin/api/conversations/${CUSTOMER}?seen=1`);
  assert.equal(unread(), 0);

  await customerSays(store, CUSTOMER, "Also roses?", at(70));
  assert.equal(conversationList(store, { now: at(71) })[0].unread, 1);
  store.saveMessage({ id: "app1", waId: CUSTOMER, direction: "out", type: "text", body: "Yes!", at: at(72), sender: "team", origin: "app" });
  assert.equal(conversationList(store, { now: at(73) })[0].unread, 0, "replied from the WhatsApp Business app");
});

await test("unread messages are counted for the dashboard, each one, until the conversation is opened", async () => {
  const store = newShopStore();
  const at = (minutes) => new Date(Date.now() - 60 * 60 * 1000 + minutes * 60 * 1000);
  await customerSays(store, CUSTOMER, "Hello", at(0));
  assert.equal(waitingCount(store), 0, "the assistant answered, no enquiry: not waiting for a reply…");
  assert.equal(unreadCount(store), 1, "…but unread, so the dashboard says so");
  assert.equal(unreadCount(store, { floristId: CUSTOMER }), 0, "the florist's own chat doesn't count");
  await customerSays(store, CUSTOMER, "Are you open Sunday?", at(1));
  assert.equal(unreadCount(store), 2, "messaging again counts again");
  await customerSays(store, OTHER, "Do you have tulips?", at(2));
  assert.equal(waitingCount(store), 1, "the question goes to the florist: waiting for a reply");
  assert.equal(unreadCount(store), 3, "and its message is unread too");
  const { ctx } = fakeCtx(store);
  await call(ctx, "GET", `/admin/api/conversations/${CUSTOMER}?seen=1`);
  assert.equal(unreadCount(store), 1, "opened in the inbox: its messages are read");
  await customerSays(store, CUSTOMER, "Hello again", new Date(Date.now() + 60 * 1000));
  assert.equal(unreadCount(store, { now: new Date(Date.now() + 2 * 60 * 1000) }), 2, "a new message after it was opened is unread");
});

await test("waiting conversations preview what the customer said, not the assistant's reply", async () => {
  const store = newShopStore();
  await customerSays(store, CUSTOMER, "Hi, do you have sunflowers this week?", tuesday10am);
  store.saveMessage({ id: "out1", waId: CUSTOMER, direction: "out", type: "list", body: "Thanks for your message!", at: new Date(tuesday10am.getTime() + 1000) });
  const [c] = conversationList(store, { now: tuesday10am });
  assert.equal(c.needsReply, true);
  assert.equal(c.preview, "Hi, do you have sunflowers this week?");
  assert.equal(c.previewFrom, "customer");
});

await test("conversation detail has messages with senders, photos and the enquiry details", async () => {
  const store = newShopStore();
  await customerSays(store, CUSTOMER, "Hello", tuesday10am);
  await handleIncoming({
    message: {
      from: CUSTOMER,
      id: "wamid.form",
      type: "interactive",
      interactive: { type: "nfm_reply", nfm_reply: { response_json: JSON.stringify({ enquiry_type: "wedding", event_date: "2027-06-14", venue: "Leonardslee" }) } },
    },
    contact: { profile: { name: "Emma Brown" } },
    settings,
    store,
    now: tuesday10am,
  });
  await handleIncoming({
    message: { from: CUSTOMER, id: "wamid.pic", type: "image", image: { id: "media.ok", caption: "Like this" } },
    contact: { profile: { name: "Emma Brown" } },
    settings,
    store,
    now: tuesday10am,
  });
  const d = conversationDetail(store, CUSTOMER, { now: tuesday10am });
  assert.equal(d.customer.name, "Emma Brown");
  assert.equal(d.messages[0].sender, "customer");
  assert.ok(d.messages.some((m) => m.body === "Sent the enquiry form"));
  assert.ok(d.messages.some((m) => m.mediaId === "media.ok" && m.body === "Like this"));
  assert.equal(d.enquiry.label, "Wedding enquiry");
  assert.ok(d.enquiry.lines.includes("Venue: Leonardslee"));
  assert.equal(d.needsReply, true);
  assert.equal(conversationDetail(store, "447700900399"), null);
});

await test("replying sends from the shop, marks it answered and pauses the assistant", async () => {
  const store = newShopStore();
  await customerSays(store, CUSTOMER, "Can I speak to someone?", new Date(Date.now() - HOUR));
  const { ctx, sent } = fakeCtx(store);
  const r = await call(ctx, "POST", `/admin/api/conversations/${CUSTOMER}/reply`, { text: "  Hi Emma!  " });
  assert.equal(r.status, 200);
  assert.deepEqual(sent, [{ waId: CUSTOMER, kind: "text", body: "Hi Emma!", sender: "team" }]);
  assert.equal(waitingCount(store), 0);
  assert.equal(store.getState(CUSTOMER).handover_reason, "team_replied");
});

await test("after an inbox reply the assistant stays quiet, even when the customer asks for the menu, until it's handed back", async () => {
  const store = newShopStore();
  await customerSays(store, CUSTOMER, "Can I speak to someone?", new Date(Date.now() - HOUR));
  const { ctx } = fakeCtx(store);
  await call(ctx, "POST", `/admin/api/conversations/${CUSTOMER}/reply`, { text: "On it!" });
  assert.equal(store.getState(CUSTOMER).handover_until, "9999-12-31T23:59:59.000Z");

  const nextYear = new Date(Date.now() + 365 * 24 * HOUR);
  for (const text of ["Thanks!", "menu"]) {
    const message = { from: CUSTOMER, id: `wamid.${text}`, type: "text", text: { body: text } };
    const replies = await handleIncoming({ message, contact: { profile: { name: "Emma" } }, settings, store, now: nextYear, options: {} });
    assert.ok(!replies.some((r) => r.to !== "florist"), `the assistant answered "${text}"`);
  }
  assert.equal(store.getState(CUSTOMER).handover_reason, "team_replied");

  await call(ctx, "POST", `/admin/api/conversations/${CUSTOMER}/hand-back`);
  const message = { from: CUSTOMER, id: "wamid.after", type: "text", text: { body: "menu" } };
  const replies = await handleIncoming({ message, contact: { profile: { name: "Emma" } }, settings, store, now: nextYear, options: {} });
  assert.ok(replies.some((r) => r.to !== "florist"), "the assistant answers again once handed back");
});

await test("replies are refused when empty, when the window has closed, or without the inbox header", async () => {
  const store = newShopStore();
  await customerSays(store, CUSTOMER, "Hello", new Date(Date.now() - 25 * HOUR));
  const { ctx, sent } = fakeCtx(store);
  assert.equal((await call(ctx, "POST", `/admin/api/conversations/${CUSTOMER}/reply`, { text: " " })).json.error, "empty");
  assert.equal((await call(ctx, "POST", `/admin/api/conversations/${CUSTOMER}/reply`, { text: "Hi" })).json.error, "window_closed");
  assert.equal((await call(ctx, "POST", `/admin/api/conversations/${CUSTOMER}/reply`, { text: "Hi" }, {})).status, 403);
  assert.equal((await call(ctx, "POST", `/admin/api/conversations/447700900399/reply`, { text: "Hi" })).status, 404);
  assert.equal(sent.length, 0);
});

await test("photos: checks type and size, uploads, then sends", async () => {
  const store = newShopStore();
  await customerSays(store, CUSTOMER, "Hello", new Date(Date.now() - HOUR));
  const { ctx, sent, uploads } = fakeCtx(store);
  const path = `/admin/api/conversations/${CUSTOMER}/photo`;
  assert.equal((await call(ctx, "POST", path, { data: "aGk=", mimeType: "image/gif" })).json.error, "bad_photo");
  const big = Buffer.alloc(5 * 1024 * 1024 + 1).toString("base64");
  assert.equal((await call(ctx, "POST", path, { data: big, mimeType: "image/jpeg" })).json.error, "photo_too_big");
  const ok = await call(ctx, "POST", path, { data: Buffer.from("photo").toString("base64"), mimeType: "image/png", caption: "Your bouquet" });
  assert.equal(ok.status, 200);
  assert.deepEqual(uploads, [{ size: 5, mimeType: "image/png" }]);
  assert.deepEqual(sent[0], { waId: CUSTOMER, kind: "image", uploadedMediaId: "uploaded.1", caption: "Your bouquet", sender: "team" });
});

await test("follow-up template, hand back and mark as done", async () => {
  const store = newShopStore();
  await customerSays(store, CUSTOMER, "Can I speak to someone?", new Date(Date.now() - HOUR));
  const none = fakeCtx(store);
  assert.equal((await call(none.ctx, "POST", `/admin/api/conversations/${CUSTOMER}/follow-up`)).json.error, "no_template");

  const { ctx, sent } = fakeCtx(store, { followUpTemplate: "customer_follow_up" });
  assert.equal((await call(ctx, "POST", `/admin/api/conversations/${CUSTOMER}/follow-up`)).status, 200);
  assert.deepEqual(sent[0].params, ["Emma", settings.shopName]);
  assert.equal(sent[0].kind, "template");

  await call(ctx, "POST", `/admin/api/conversations/${CUSTOMER}/hand-back`);
  assert.equal(store.getState(CUSTOMER).handover_until, null);
  await call(ctx, "POST", `/admin/api/conversations/${CUSTOMER}/done`);
  assert.equal(waitingCount(store), 0);
});

await test("deleting a conversation removes only that customer", async () => {
  const store = newShopStore();
  await customerSays(store, CUSTOMER, "Can I speak to someone?", new Date(Date.now() - HOUR));
  await customerSays(store, OTHER, "Hello", new Date(Date.now() - HOUR), "Ann Lee");
  const { ctx } = fakeCtx(store);
  assert.equal((await call(ctx, "POST", `/admin/api/conversations/${CUSTOMER}/delete`, null, {})).status, 403);
  assert.equal((await call(ctx, "POST", `/admin/api/conversations/${CUSTOMER}/delete`)).status, 200);
  assert.equal(conversationDetail(store, CUSTOMER), null);
  assert.equal(waitingCount(store), 0);
  assert.deepEqual(conversationList(store).map((c) => c.waId), [OTHER]);
  assert.equal((await call(ctx, "POST", `/admin/api/conversations/${CUSTOMER}/delete`)).status, 404);
});

await test("the conversation list and detail are available as data", async () => {
  const store = newShopStore();
  await customerSays(store, CUSTOMER, "Can I speak to someone?", new Date(Date.now() - HOUR));
  const { ctx } = fakeCtx(store);
  const list = await call(ctx, "GET", "/admin/api/conversations", null, {});
  assert.equal(list.json.waiting, 1);
  assert.equal(list.json.conversations[0].waId, CUSTOMER);
  const detail = await call(ctx, "GET", `/admin/api/conversations/${CUSTOMER}`, null, {});
  assert.equal(detail.json.customer.waId, CUSTOMER);
});

await test("photos are shown through the server, and missing ones give a 404", async () => {
  const { ctx } = fakeCtx(newShopStore());
  const ok = await call(ctx, "GET", "/admin/media/media.ok", null, {});
  assert.equal(ok.status, 200);
  assert.equal(ok.headers["Content-Type"], "image/jpeg");
  assert.equal((await call(ctx, "GET", "/admin/media/media.missing", null, {})).status, 404);
  assert.equal((await call(ctx, "GET", "/admin/media/a%2Fb", null, {})).status, 404, "odd IDs are refused");
  assert.equal((await call(ctx, "GET", "/admin/media/../secret", null, {})).handled, false, "paths outside /admin/media aren't served");
});

await test("the conversation says which messages came from the app or from history", async () => {
  const store = newShopStore();
  store.saveMessage({ id: "h1", waId: CUSTOMER, direction: "in", type: "text", body: "Old", at: new Date(Date.now() - 48 * HOUR), origin: "history" });
  recordAppEcho(store, { to: CUSTOMER, id: "e1", type: "text", text: { body: "From the phone" } });
  const detail = conversationDetail(store, CUSTOMER);
  assert.deepEqual(detail.messages.map((m) => m.origin), ["history", "app"]);
});

await test("replies typed in the WhatsApp Business app are recorded once, as the team", async () => {
  const store = newShopStore();
  await customerSays(store, CUSTOMER, "Can I speak to someone?", tuesday10am);
  const echo = { from: "15551234567", to: CUSTOMER, id: "wamid.echo1", type: "text", text: { body: "Hi from the shop" } };
  assert.equal(recordAppEcho(store, echo, tuesday10am), true);
  assert.equal(recordAppEcho(store, echo, tuesday10am), false);
  const d = conversationDetail(store, CUSTOMER, { now: tuesday10am });
  assert.equal(d.messages.at(-1).sender, "team");
  assert.equal(d.needsReply, false);
});

await test("the inbox page is served with its script, and its settings can't break out of the script tag", async () => {
  const html = renderInboxPage({
    settings: { ...settings, shopName: "</script><b>x" , quickReplies: ["</script>"] },
    waiting: 2,
    followUp: false,
    selected: CUSTOMER,
  });
  assert.ok(!html.includes("</script><b>x"));
  assert.match(html, /class="inbox has-selection"/);
  assert.match(html, /aria-current="page">Inbox/);
  const { ctx } = fakeCtx(newShopStore());
  const script = await call(ctx, "GET", "/admin/inbox.js", null, {});
  assert.match(script.headers["Content-Type"], /javascript/);
  const pageRes = await call(ctx, "GET", `/admin/inbox/${CUSTOMER}`, null, {});
  assert.equal(pageRes.status, 200);
  assert.equal((await call(ctx, "GET", "/admin/settings", null, {})).handled, false, "other admin pages aren't the inbox's");
});

await test("quick replies can be edited in the settings form", () => {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries({ shopName: "Petal & Stem", collectionAddress: "1 Example Lane" })) {
    form.set(k, v);
  }
  for (const day of ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]) {
    form.set(`open_${day}`, "09:00");
    form.set(`close_${day}`, "17:00");
  }
  form.set("quickReplies", "Thanks!\n\n  We'll call you shortly.  \n");
  const { settings: updated, errors } = parseSettingsForm(form, settings);
  assert.deepEqual(errors, []);
  assert.deepEqual(updated.quickReplies, ["Thanks!", "We'll call you shortly."]);
});

console.log(`\n${passed} tests passed`);
