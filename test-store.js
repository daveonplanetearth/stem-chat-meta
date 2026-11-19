// Offline tests for the database. Uses an in-memory database. Run: npm test

import assert from "node:assert/strict";
import { openDatabase } from "./store.js";
import { newShopStore } from "./test-helpers.js";

const store = newShopStore();
let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("saves and updates customers", () => {
  store.upsertCustomer("447700900001", "Emma", new Date("2026-10-20T09:00:00Z"));
  store.upsertCustomer("447700900001", "Emma B", new Date("2026-10-21T09:00:00Z"));
  store.saveMessage({ id: "m1", waId: "447700900001", direction: "in", type: "text", body: "Hello" });
  assert.equal(store.recentMessages(1)[0].name, "Emma B");
});

test("saves messages in order and ignores duplicates from Meta retries", () => {
  assert.equal(store.saveMessage({ id: "m2", waId: "447700900001", direction: "out", type: "text", body: "Hi Emma!" }), true);
  assert.equal(store.saveMessage({ id: "m2", waId: "447700900001", direction: "out", type: "text", body: "Hi Emma!" }), false);
  const rows = store.recentMessages(10);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].body, "Hi Emma!");
  assert.equal(rows[0].direction, "out");
});

test("conversation state starts empty", () => {
  assert.deepEqual(store.getState("447700900099"), {
    awaiting: null,
    last_greeting_at: null,
    handover_until: null,
    handover_reason: null,
  });
});

test("handover can be set, cleared and reset", () => {
  store.setHandover("447700900004", "wedding", new Date("2026-10-21T09:00:00Z"));
  assert.equal(store.getState("447700900004").handover_reason, "wedding");
  assert.equal(store.getState("447700900004").handover_until, "2026-10-21T09:00:00.000Z");
  store.clearHandover("447700900004");
  assert.equal(store.getState("447700900004").handover_until, null);
  store.setAwaiting("447700900004", "postcode");
  store.resetConversation("447700900004");
  assert.equal(store.getState("447700900004").awaiting, null);
});

test("remembers what we're waiting for", () => {
  store.setAwaiting("447700900001", "postcode");
  assert.equal(store.getState("447700900001").awaiting, "postcode");
  store.setAwaiting("447700900001", null);
  assert.equal(store.getState("447700900001").awaiting, null);
});

test("greeting time and awaiting are kept independently", () => {
  store.setAwaiting("447700900002", "postcode");
  store.markGreeted("447700900002", new Date("2026-10-20T09:00:00Z"));
  const state = store.getState("447700900002");
  assert.equal(state.awaiting, "postcode");
  assert.equal(state.last_greeting_at, "2026-10-20T09:00:00.000Z");
});

test("deletes old messages only", () => {
  store.saveMessage({ id: "old", waId: "447700900003", direction: "in", type: "text", body: "Old", at: new Date("2026-08-01T09:00:00Z") });
  const removed = store.deleteMessagesOlderThan(30, new Date("2026-10-24T09:00:00Z"));
  assert.equal(removed, 1);
  assert.ok(store.recentMessages(10).every((row) => row.body !== "Old"));
});

store.close();

test("two shops with the same customer never see each other's data", () => {
  const database = openDatabase(":memory:");
  const a = database.forShop(database.createShop({ name: "Petal & Stem" }));
  const b = database.forShop(database.createShop({ name: "Boulevard" }));
  const emma = "447700900001";

  a.upsertCustomer(emma, "Emma at A");
  a.saveMessage({ id: "wamid.same", waId: emma, direction: "in", type: "text", body: "For A" });
  a.setAwaiting(emma, "postcode");
  a.setKv("whatsapp_enabled", "false");
  const enquiryId = a.createEnquiry({ waId: emma, type: "wedding" });
  a.saveRelay("alert.1", emma, enquiryId);

  // The same message ID from Meta can arrive for both shops.
  assert.equal(b.saveMessage({ id: "wamid.same", waId: emma, direction: "in", type: "text", body: "For B" }), true);
  assert.equal(b.customerName(emma), null);
  assert.deepEqual(b.conversationMessages(emma).map((m) => m.body), ["For B"]);
  assert.equal(b.getState(emma).awaiting, null);
  assert.equal(b.getKv("whatsapp_enabled"), null);
  assert.equal(b.getEnquiry(enquiryId), null);
  assert.equal(b.openEnquiries().length, 0);
  assert.equal(b.findRelay("alert.1"), null);

  b.deleteCustomer(emma);
  assert.deepEqual(a.conversationMessages(emma).map((m) => m.body), ["For A"]);
  assert.equal(a.customerName(emma), "Emma at A");
  database.close();
});

test("shop settings are saved whole, keep unknown fields, and rename the shop", () => {
  const database = openDatabase(":memory:");
  const store = database.forShop(database.createShop({ name: "Petal & Stem" }));
  assert.equal(store.getSettings(), null);
  const settings = {
    shopName: "Petal and Stem",
    town: "Horsham",
    openingHours: { Monday: null, Tuesday: { open: "08:30", close: "17:30" } },
    closedDays: ["Monday"],
    deliveryZones: [{ name: "Horsham", outcodes: ["RH12"], charge: 5 }],
    quickReplies: ["Thanks!"],
    products: [{ name: "Hand-tied bouquet", from: 35 }],
    quietHoursAfterReply: 6,
  };
  store.saveSettings(settings);
  assert.deepEqual(store.getSettings(), settings);
  assert.equal(database.getShop(store.shopId).name, "Petal and Stem");
  store.saveSettings({ ...settings, quickReplies: [] });
  assert.deepEqual(store.getSettings().quickReplies, []);
  database.close();
});

test("a store can only be opened for a shop that exists", () => {
  const database = openDatabase(":memory:");
  assert.throws(() => database.forShop(1), /No shop with id 1/);
  assert.equal(database.firstShopId("Petal & Stem"), 1);
  assert.equal(database.firstShopId("Ignored"), 1);
  assert.equal(database.getShop(1).name, "Petal & Stem");
  database.close();
});

test("connections: one active per shop, found by phone number ID, token removed on disconnect", () => {
  const database = openDatabase(":memory:");
  const shop = database.createShop({ name: "Petal & Stem" });
  const other = database.createShop({ name: "Boulevard" });
  const connection = { wabaId: "waba.1", phoneNumberId: "pn.1", tokenEncrypted: "sealed", keyId: "k1" };

  database.saveConnection({ shopId: shop, ...connection });
  assert.equal(database.connectionForNumber("pn.1").shop_id, shop);
  assert.throws(() => database.saveConnection({ shopId: other, ...connection }), /UNIQUE/);

  assert.equal(database.disconnect(shop), true);
  assert.equal(database.activeConnection(shop), null);
  assert.equal(database.connectionForNumber("pn.1"), null);
  database.saveConnection({ shopId: other, ...connection });
  assert.equal(database.connectionForNumber("pn.1").shop_id, other);
  database.close();
});

const t = (iso) => new Date(`2026-11-19T${iso}Z`);

test("people: emails are matched in lower case and can only be used once", () => {
  const database = openDatabase(":memory:");
  const shopId = database.createShop({ name: "Petal & Stem" });
  const id = database.createUser({ shopId, email: " Sally@Example.co.uk ", role: "owner" });
  assert.equal(database.userByEmail("sally@example.CO.UK").id, id);
  assert.throws(() => database.createUser({ shopId, email: "sally@example.co.uk", role: "staff" }), /UNIQUE/);
  const admin = database.createUser({ email: "david@example.com", role: "super_admin" });
  assert.equal(database.getUser(admin).shop_id, null);
  assert.throws(() => database.createUser({ email: "x@example.com", role: "boss" }), /CHECK/);
  database.close();
});

test("sign-in links work once, expire, and a new one replaces the old", () => {
  const database = openDatabase(":memory:");
  const userId = database.createUser({ email: "david@example.com", role: "super_admin" });
  database.saveLoginToken({ tokenHash: "h1", purpose: "sign_in", userId, expiresAt: t("10:15:00"), at: t("10:00:00") });
  database.saveLoginToken({ tokenHash: "h2", purpose: "sign_in", userId, expiresAt: t("10:20:00"), at: t("10:05:00") });
  assert.equal(database.useLoginToken("h1", t("10:06:00")), null);
  assert.equal(database.useLoginToken("h2", t("10:06:00")).user_id, userId);
  assert.equal(database.useLoginToken("h2", t("10:07:00")), null);
  database.saveLoginToken({ tokenHash: "h3", purpose: "sign_in", userId, expiresAt: t("10:15:00"), at: t("10:00:00") });
  assert.equal(database.useLoginToken("h3", t("10:15:00")), null);
  assert.equal(database.useLoginToken("nope", t("10:00:00")), null);
  database.close();
});

test("invitations: revoking cancels the link, and an invitation is accepted once", () => {
  const database = openDatabase(":memory:");
  const shopId = database.createShop({ name: "Boulevard" });
  const inviteId = database.createInvite({ shopId, email: "Sally@Example.co.uk", expiresAt: t("23:00:00"), at: t("10:00:00") });
  assert.equal(database.getInvite(inviteId).email, "sally@example.co.uk");
  database.saveLoginToken({ tokenHash: "inv1", purpose: "invite", inviteId, expiresAt: t("23:00:00"), at: t("10:00:00") });
  assert.equal(database.revokeInvite(inviteId, t("11:00:00")), true);
  assert.equal(database.useLoginToken("inv1", t("11:30:00")), null);
  assert.equal(database.acceptInvite(inviteId), false);

  const second = database.createInvite({ shopId, email: "sally@example.co.uk", expiresAt: t("23:00:00") });
  assert.equal(database.acceptInvite(second), true);
  assert.equal(database.acceptInvite(second), false);
  assert.equal(database.revokeInvite(second), false);
  assert.equal(database.invitesForShop(shopId).length, 2);
  database.close();
});

test("sessions expire, slide forward, and can all be ended for one person", () => {
  const database = openDatabase(":memory:");
  const shopId = database.createShop({ name: "Petal & Stem" });
  const sally = database.createUser({ shopId, email: "sally@example.co.uk", role: "owner" });
  const david = database.createUser({ email: "david@example.com", role: "super_admin" });
  database.createSession({ idHash: "s1", userId: sally, expiresAt: t("12:00:00"), at: t("10:00:00") });
  database.createSession({ idHash: "s2", userId: sally, expiresAt: t("12:00:00"), at: t("10:00:00") });
  database.createSession({ idHash: "s3", userId: david, expiresAt: t("12:00:00"), at: t("10:00:00") });

  assert.equal(database.getSession("s1", t("11:00:00")).user.email, "sally@example.co.uk");
  assert.equal(database.getSession("s1", t("12:00:00")), null);
  database.touchSession("s1", t("14:00:00"), t("11:59:00"));
  assert.ok(database.getSession("s1", t("13:00:00")));

  database.markSecondFactor("s3", t("10:01:00"));
  database.setActingShop("s3", shopId);
  const s3 = database.getSession("s3", t("10:02:00"));
  assert.deepEqual([Boolean(s3.second_factor_at), s3.acting_shop_id], [true, shopId]);

  assert.equal(database.deleteUserSessions(sally), 2);
  assert.equal(database.getSession("s2", t("10:30:00")), null);
  assert.ok(database.getSession("s3", t("10:30:00")));
  assert.equal(database.deleteExpiredSessions(t("12:00:00")), 1);
  database.close();
});

test("terms acceptances, the audit log and shop events are recorded", () => {
  const database = openDatabase(":memory:");
  const shopId = database.createShop({ name: "Petal & Stem" });
  const sally = database.createUser({ shopId, email: "sally@example.co.uk", role: "owner" });
  assert.equal(database.hasAccepted(sally, "2026-11"), false);
  database.recordAcceptance(sally, "2026-11");
  database.recordAcceptance(sally, "2026-11");
  assert.equal(database.hasAccepted(sally, "2026-11"), true);
  assert.equal(database.hasAccepted(sally, "2027-01"), false);

  database.audit({ userId: sally, shopId, action: "invite_accepted", detail: "invite 1" });
  assert.equal(database.auditLog()[0].action, "invite_accepted");
  database.shopEvent(shopId, "invite_accepted", t("10:00:00"));
  database.shopEvent(shopId, "connect_started", t("10:05:00"));
  assert.deepEqual(database.shopEvents(shopId).map((e) => e.event), ["invite_accepted", "connect_started"]);
  database.setShopStatus(shopId, "signed_up");
  assert.equal(database.getShop(shopId).status, "signed_up");
  database.close();
});

test("connect attempts are used once, within 30 minutes, and drop their token when they end", () => {
  const database = openDatabase(":memory:");
  const shopId = database.createShop({ name: "Boulevard" });
  database.createAttempt({ idHash: "a1", shopId, at: t("10:00:00") });
  database.createAttempt({ idHash: "a2", shopId, at: t("10:00:00") });
  assert.equal(database.useAttempt("a1", { status: "running", wabaId: "waba.1", at: t("10:31:00") }), null, "too old");
  const used = database.useAttempt("a2", { status: "running", wabaId: "waba.1", sessionEvent: "{}", at: t("10:05:00") });
  assert.deepEqual([used.status, used.waba_id], ["running", "waba.1"]);
  assert.equal(database.useAttempt("a2", { status: "running", at: t("10:06:00") }), null, "only once");

  database.setAttemptToken("a2", { tokenEncrypted: "sealed", keyId: "k1" });
  assert.equal(database.getAttempt("a2").token_encrypted, "sealed");
  database.finishAttempt("a2", "finished", { at: t("10:10:00") });
  const finished = database.getAttempt("a2");
  assert.deepEqual([finished.status, finished.token_encrypted, finished.key_id], ["finished", null, null]);
  assert.equal(database.latestAttempt(shopId).id_hash, "a2");
  database.close();
});

test("set-up steps run in order, one at a time, and can retry, fail and recover after a restart", () => {
  const database = openDatabase(":memory:");
  const shopId = database.createShop({ name: "Boulevard" });
  database.createAttempt({ idHash: "a1", shopId, at: t("10:00:00") });
  database.addSetupSteps("a1", shopId, ["first", "second", "third"], t("10:00:00"));

  const first = database.dueStep(t("10:00:00"));
  assert.equal(first.step, "first");
  assert.ok(database.claimStep(first.id, t("10:00:01")));
  assert.equal(database.claimStep(first.id, t("10:00:01")), null, "can't be claimed twice");
  assert.equal(database.dueStep(t("10:00:02")), null, "the second waits for the first");
  database.completeStep(database.stepsForAttempt("a1")[0], { requestId: "req-1", result: { ok: 1 }, at: t("10:00:02") });

  const second = database.dueStep(t("10:00:03"));
  assert.equal(second.step, "second");
  database.claimStep(second.id, t("10:00:03"));
  database.retryStep(database.stepsForAttempt("a1")[1], { retryAt: t("10:01:00"), error: "Meta said 500", at: t("10:00:04") });
  assert.equal(database.dueStep(t("10:00:30")), null, "waits until its retry time");
  assert.equal(database.dueStep(t("10:01:00")).step, "second");

  database.claimStep(second.id, t("10:01:00"));
  assert.equal(database.recoverRunningSteps(t("10:02:00")), 1, "a crash mid-step leaves it to run again");
  database.claimStep(second.id, t("10:02:00"));
  database.failStep(database.stepsForAttempt("a1")[1], { error: "gave up", at: t("10:02:01") });

  const steps = database.stepsForAttempt("a1");
  assert.deepEqual(steps.map((s) => [s.step, s.status, s.attempts]), [["first", "done", 1], ["second", "failed", 3], ["third", "pending", 0]]);
  assert.deepEqual(steps[0].result, { ok: 1 });
  assert.equal(steps[0].meta_request_id, "req-1");
  assert.equal(database.dueStep(t("11:00:00")), null, "nothing runs after a failure");
  database.close();
});

console.log(`\n${passed} tests passed`);
