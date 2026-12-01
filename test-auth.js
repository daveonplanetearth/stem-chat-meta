// Offline tests for sign-in: sign-in links, invitations, sessions, terms and authenticator codes.
// Uses a pretend clock and a pretend mailbox. Run: npm test

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createAuth } from "./auth.js";
import { openDatabase } from "./store.js";
import { newTokenKey, parseTokenKeys } from "./tokens.js";
import { base32Decode, stepAt, totpCode } from "./totp.js";

const ADMIN = "david@example.com";
const keys = parseTokenKeys(`k1:${newTokenKey()}`);

// A fresh database, mailbox and clock. clock.advance(ms) moves time on.
function setup({ termsVersion = "2026-11", superAdminEmail = ADMIN } = {}) {
  const database = openDatabase(":memory:");
  const mailbox = [];
  const clock = { now: new Date("2026-11-19T10:00:00Z"), advance(ms) { this.now = new Date(this.now.getTime() + ms); } };
  const auth = createAuth({
    database,
    keys,
    publicUrl: "https://app.stemchat.co.uk/",
    superAdminEmail,
    termsVersion,
    now: () => clock.now,
    sendEmail: async (email) => {
      mailbox.push(email);
      return { ok: true };
    },
  });
  // The token from the last email's link.
  const lastToken = () => new URL(mailbox.at(-1).text.match(/https:\S+/)[0]).searchParams.get("token");
  return { database, auth, mailbox, clock, lastToken };
}

const MINUTE = 60 * 1000;
const quiet = async (fn) => {
  const error = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = error;
  }
};

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("the super-admin's first sign-in link creates their account", async () => {
  const { database, auth, mailbox, lastToken } = setup();
  assert.deepEqual(await auth.requestSignIn("  David@Example.com ", "1.1.1.1"), { ok: true });
  assert.equal(mailbox.length, 1);
  assert.equal(mailbox[0].to, ADMIN);
  assert.match(mailbox[0].text, /https:\/\/app\.stemchat\.co\.uk\/login\/verify\?token=/);
  assert.equal(database.userByEmail(ADMIN).role, "super_admin");

  const token = lastToken();
  assert.equal(auth.checkSignInLink(token), true);
  const signedIn = auth.useSignInLink(token);
  assert.equal(signedIn.user.email, ADMIN);
  assert.equal(auth.readSession(signedIn.sessionId).user.email, ADMIN);
});

await test("unknown addresses get the same answer and no email", async () => {
  const { auth, mailbox } = setup();
  assert.deepEqual(await auth.requestSignIn("nobody@example.com", "1.1.1.1"), { ok: true });
  assert.equal(mailbox.length, 0);
  assert.deepEqual(await auth.requestSignIn("not an email", "1.1.1.1"), { ok: false, reason: "invalid_email" });
});

await test("sign-in links work once, for 15 minutes, and a new one replaces the old", async () => {
  const { auth, clock, lastToken } = setup();
  await auth.requestSignIn(ADMIN, "1.1.1.1");
  const first = lastToken();
  await auth.requestSignIn(ADMIN, "1.1.1.1");
  const second = lastToken();
  assert.equal(auth.checkSignInLink(first), false);
  assert.equal(auth.useSignInLink(first), null);

  // Opening the page doesn't use the link up; pressing Sign in does.
  assert.equal(auth.checkSignInLink(second), true);
  assert.equal(auth.checkSignInLink(second), true);
  assert.ok(auth.useSignInLink(second));
  assert.equal(auth.useSignInLink(second), null);

  await auth.requestSignIn(ADMIN, "1.1.1.1");
  const third = lastToken();
  clock.advance(15 * MINUTE);
  assert.equal(auth.useSignInLink(third), null);
});

await test("too many link requests are refused, per address and per network address", async () => {
  const { auth, clock } = setup();
  for (let i = 0; i < 5; i++) assert.equal((await auth.requestSignIn(ADMIN, "1.1.1.1")).ok, true);
  assert.deepEqual(await auth.requestSignIn(ADMIN, "1.1.1.1"), { ok: false, reason: "too_many" });
  for (let i = 0; i < 19; i++) await auth.requestSignIn(`person${i}@example.com`, "2.2.2.2");
  assert.deepEqual(await auth.requestSignIn("another@example.com", "2.2.2.2"), { ok: true });
  assert.equal((await auth.requestSignIn("onemore@example.com", "2.2.2.2")).reason, "too_many");
  clock.advance(61 * MINUTE);
  assert.equal((await auth.requestSignIn(ADMIN, "1.1.1.1")).ok, true);
});

await test("invitations need TERMS_VERSION, a valid name and email, and an address without an account", async () => {
  await assert.rejects(() => setup({ termsVersion: "" }).auth.invite({ shopName: "Boulevard", email: "sally@example.co.uk" }), /TERMS_VERSION/);
  const { auth } = setup();
  await assert.rejects(() => auth.invite({ shopName: "", email: "sally@example.co.uk" }), /shop's name/);
  await assert.rejects(() => auth.invite({ shopName: "Boulevard", email: "nope" }), /valid email/);
  await auth.requestSignIn(ADMIN, "1.1.1.1");
  await assert.rejects(() => auth.invite({ shopName: "Boulevard", email: ADMIN }), /already has a Stem Chat account/);
});

await test("an invited owner gives their name, accepts the terms and is signed in to their shop", async () => {
  const { database, auth, mailbox, lastToken } = setup();
  const { shopId, emailed } = await auth.invite({ shopName: "Boulevard Florists", email: "Sally@Example.co.uk" });
  assert.equal(emailed, true);
  assert.equal(database.getShop(shopId).status, "invited");
  assert.match(mailbox[0].subject, /Boulevard Florists/);
  assert.match(mailbox[0].text, /https:\/\/app\.stemchat\.co\.uk\/invite\?token=/);

  const token = lastToken();
  assert.equal(auth.checkInviteLink(token).shop.name, "Boulevard Florists");
  assert.match(auth.acceptInvite(token, { name: "Sally", acceptedTerms: false }).error, /tick the box/);
  assert.match(auth.acceptInvite(token, { name: " ", acceptedTerms: true }).error, /your name/);

  const accepted = auth.acceptInvite(token, { name: "Sally", acceptedTerms: true });
  assert.equal(accepted.user.shop_id, shopId);
  assert.equal(accepted.user.role, "owner");
  assert.equal(database.getShop(shopId).status, "signed_up");
  assert.equal(database.hasAccepted(accepted.user.id, "2026-11"), true);
  assert.deepEqual(database.shopEvents(shopId).map((e) => e.event), ["invite_accepted"]);
  assert.equal(auth.shopForSession(auth.readSession(accepted.sessionId)), shopId);

  assert.match(auth.acceptInvite(token, { name: "Sally", acceptedTerms: true }).error, /already been used/);
  assert.equal(auth.checkInviteLink(token), null);
});

await test("invitations expire after 7 days; resending gives a new link and 7 more days; revoking ends it", async () => {
  const { auth, clock, lastToken } = setup();
  const { inviteId } = await auth.invite({ shopName: "Boulevard", email: "sally@example.co.uk" });
  const first = lastToken();
  clock.advance(6 * 24 * 60 * MINUTE);
  assert.equal(await auth.resendInvite(inviteId), true);
  const second = lastToken();
  assert.equal(auth.checkInviteLink(first), null);
  clock.advance(3 * 24 * 60 * MINUTE);
  assert.ok(auth.checkInviteLink(second));
  clock.advance(5 * 24 * 60 * MINUTE);
  assert.equal(auth.checkInviteLink(second), null);

  const other = await auth.invite({ shopName: "Petal & Stem", email: "owner@example.com" });
  const token = lastToken();
  assert.equal(auth.revokeInvite(other.inviteId), true);
  assert.equal(auth.checkInviteLink(token), null);
  assert.equal(await auth.resendInvite(other.inviteId), false);
});

await test("a failed email is logged, and the answer is still the same", async () => {
  const database = openDatabase(":memory:");
  const auth = createAuth({
    database, keys, publicUrl: "https://app", superAdminEmail: ADMIN, termsVersion: "1",
    sendEmail: async () => ({ ok: false, error: "Azure said 500" }),
  });
  assert.deepEqual(await quiet(() => auth.requestSignIn(ADMIN, "1.1.1.1")), { ok: true });
  assert.equal((await quiet(() => auth.invite({ shopName: "B", email: "s@example.com" }))).emailed, false);
});

await test("owners' sessions last 30 days and move forward while used; the super-admin's end after 12 hours", async () => {
  const { auth, clock, lastToken } = setup();
  await auth.invite({ shopName: "Boulevard", email: "sally@example.co.uk" });
  const owner = auth.acceptInvite(lastToken(), { name: "Sally", acceptedTerms: true });
  await auth.requestSignIn(ADMIN, "1.1.1.1");
  const admin = auth.useSignInLink(lastToken());

  clock.advance(11 * 60 * MINUTE);
  assert.ok(auth.readSession(admin.sessionId));
  clock.advance(60 * MINUTE);
  assert.equal(auth.readSession(admin.sessionId), null);

  clock.advance(25 * 24 * 60 * MINUTE);
  assert.ok(auth.readSession(owner.sessionId).refreshed);
  clock.advance(25 * 24 * 60 * MINUTE);
  assert.ok(auth.readSession(owner.sessionId));
  clock.advance(31 * 24 * 60 * MINUTE);
  assert.equal(auth.readSession(owner.sessionId), null);
});

await test("signing out ends one session; signing out everywhere ends them all", async () => {
  const { auth, lastToken } = setup();
  await auth.requestSignIn(ADMIN, "1.1.1.1");
  const phone = auth.useSignInLink(lastToken());
  await auth.requestSignIn(ADMIN, "1.1.1.1");
  const laptop = auth.useSignInLink(lastToken());
  auth.endSession(phone.sessionId);
  assert.equal(auth.readSession(phone.sessionId), null);
  assert.ok(auth.readSession(laptop.sessionId));
  await auth.requestSignIn(ADMIN, "1.1.1.1");
  auth.useSignInLink(lastToken());
  assert.equal(auth.endAllSessions(laptop.user.id), 2);
  assert.equal(auth.readSession(laptop.sessionId), null);
  assert.equal(auth.readSession("made-up"), null);
});

await test("changing SUPER_ADMIN_EMAIL removes the old address's access", async () => {
  const before = setup();
  await before.auth.requestSignIn(ADMIN, "1.1.1.1");
  const session = before.auth.useSignInLink(before.lastToken());
  const after = createAuth({ database: before.database, keys, publicUrl: "https://app", superAdminEmail: "new@example.com", sendEmail: async () => ({ ok: true }) });
  assert.equal(after.readSession(session.sessionId), null);
  assert.deepEqual(await after.requestSignIn(ADMIN, "1.1.1.1"), { ok: true });
});

await test("owners accept the terms again when the version changes", async () => {
  const { database, auth, lastToken } = setup();
  await auth.invite({ shopName: "Boulevard", email: "sally@example.co.uk" });
  const { user } = auth.acceptInvite(lastToken(), { name: "Sally", acceptedTerms: true });
  assert.equal(auth.needsTerms(user), false);
  const updated = createAuth({ database, keys, publicUrl: "https://app", superAdminEmail: ADMIN, termsVersion: "2027-01", sendEmail: async () => ({ ok: true }) });
  assert.equal(updated.needsTerms(user), true);
  updated.acceptTerms(user.id);
  assert.equal(updated.needsTerms(user), false);
  assert.equal(updated.needsTerms(database.userByEmail(ADMIN) ?? { role: "super_admin", id: 0 }), false);
});

// Signs the super-admin in and returns their session ID.
async function adminSession(ctx) {
  await ctx.auth.requestSignIn(ADMIN, "1.1.1.1");
  return ctx.auth.useSignInLink(ctx.lastToken()).sessionId;
}

await test("the super-admin must set up an authenticator, and its first code switches it on", async () => {
  const ctx = setup();
  const sessionId = await adminSession(ctx);
  const read = () => ctx.auth.readSession(sessionId);
  assert.equal(ctx.auth.secondFactorNeeded(read()), "setup");

  const { secret, url } = ctx.auth.startTotpSetup(read().user.id);
  assert.match(url, /^otpauth:\/\/totp\/Stem%20Chat%3Adavid%40example\.com\?secret=/);
  assert.ok(!ctx.database.getUser(read().user.id).totp_secret_encrypted.includes(secret));
  assert.equal(base32Decode(secret).length, 20);

  assert.equal(ctx.auth.confirmTotpSetup(sessionId, "000000"), "wrong");
  assert.equal(ctx.auth.confirmTotpSetup(sessionId, totpCode(secret, stepAt(ctx.clock.now))), "ok");
  assert.equal(ctx.auth.secondFactorNeeded(read()), null);
  assert.throws(() => ctx.auth.startTotpSetup(read().user.id), /already set up/);
});

await test("after that, each new session needs a fresh code, and a code can't be reused", async () => {
  const ctx = setup();
  const first = await adminSession(ctx);
  const { secret } = ctx.auth.startTotpSetup(ctx.auth.readSession(first).user.id);
  const code = totpCode(secret, stepAt(ctx.clock.now));
  ctx.auth.confirmTotpSetup(first, code);

  const second = await adminSession(ctx);
  assert.equal(ctx.auth.secondFactorNeeded(ctx.auth.readSession(second)), "code");
  assert.equal(ctx.auth.checkSecondFactor(second, code), "wrong");
  ctx.clock.advance(30 * 1000);
  assert.equal(ctx.auth.checkSecondFactor(second, totpCode(secret, stepAt(ctx.clock.now))), "ok");
  assert.equal(ctx.auth.secondFactorNeeded(ctx.auth.readSession(second)), null);
});

await test("five wrong codes in ten minutes lock code entry for a while", async () => {
  const ctx = setup();
  const first = await adminSession(ctx);
  const { secret } = ctx.auth.startTotpSetup(ctx.auth.readSession(first).user.id);
  ctx.auth.confirmTotpSetup(first, totpCode(secret, stepAt(ctx.clock.now)));
  ctx.clock.advance(11 * MINUTE);
  const second = await adminSession(ctx);
  for (let i = 0; i < 4; i++) assert.equal(ctx.auth.checkSecondFactor(second, "111111"), "wrong");
  ctx.clock.advance(60 * 1000);
  assert.equal(ctx.auth.checkSecondFactor(second, "111111"), "wrong");
  assert.equal(ctx.auth.checkSecondFactor(second, totpCode(secret, stepAt(ctx.clock.now))), "too_many");
  ctx.clock.advance(10 * MINUTE);
  assert.equal(ctx.auth.checkSecondFactor(second, totpCode(secret, stepAt(ctx.clock.now))), "ok");
});

await test("owners don't need an authenticator, but once set up it's asked for", async () => {
  const ctx = setup();
  await ctx.auth.invite({ shopName: "Boulevard", email: "sally@example.co.uk" });
  const owner = ctx.auth.acceptInvite(ctx.lastToken(), { name: "Sally", acceptedTerms: true });
  assert.equal(ctx.auth.secondFactorNeeded(ctx.auth.readSession(owner.sessionId)), null);
  const { secret } = ctx.auth.startTotpSetup(owner.user.id);
  ctx.auth.confirmTotpSetup(owner.sessionId, totpCode(secret, stepAt(ctx.clock.now)));
  await ctx.auth.requestSignIn("sally@example.co.uk", "1.1.1.1");
  const next = ctx.auth.useSignInLink(ctx.lastToken());
  assert.equal(ctx.auth.secondFactorNeeded(ctx.auth.readSession(next.sessionId)), "code");
});

await test("the super-admin can open a shop only after their code, and it's logged", async () => {
  const ctx = setup();
  const { shopId } = await ctx.auth.invite({ shopName: "Boulevard", email: "sally@example.co.uk" });
  const sessionId = await adminSession(ctx);
  assert.equal(ctx.auth.openShopAsAdmin(sessionId, shopId), false);
  const { secret } = ctx.auth.startTotpSetup(ctx.auth.readSession(sessionId).user.id);
  ctx.auth.confirmTotpSetup(sessionId, totpCode(secret, stepAt(ctx.clock.now)));

  assert.equal(ctx.auth.openShopAsAdmin(sessionId, 999), false);
  assert.equal(ctx.auth.openShopAsAdmin(sessionId, shopId), true);
  assert.equal(ctx.auth.shopForSession(ctx.auth.readSession(sessionId)), shopId);
  assert.equal(ctx.database.auditLog()[0].action, "opened_shop");
  ctx.auth.closeShopAsAdmin(sessionId);
  assert.equal(ctx.auth.shopForSession(ctx.auth.readSession(sessionId)), null);
});

await test("an owner can't open another shop", async () => {
  const ctx = setup();
  const other = await ctx.auth.invite({ shopName: "Petal & Stem", email: "p@example.com" });
  await ctx.auth.invite({ shopName: "Boulevard", email: "sally@example.co.uk" });
  const owner = ctx.auth.acceptInvite(ctx.lastToken(), { name: "Sally", acceptedTerms: true });
  assert.equal(ctx.auth.openShopAsAdmin(owner.sessionId, other.shopId), false);
  assert.notEqual(ctx.auth.shopForSession(ctx.auth.readSession(owner.sessionId)), other.shopId);
});

await test("an existing shop with no owner can get one, keeping its stage and data", async () => {
  const { database, auth, lastToken } = setup();
  const demo = database.createShop({ name: "My Florist", status: "live", approvedAt: new Date() });
  database.forShop(demo).saveMessage({ id: "m1", waId: "447700900001", direction: "in", type: "text", body: "Hi" });

  const { emailed } = await auth.inviteOwner({ shopId: demo, email: "Dave+MyFlorist@example.com" });
  assert.equal(emailed, true);
  await assert.rejects(() => auth.inviteOwner({ shopId: demo, email: "other@example.com" }), /invitation waiting/);
  const accepted = auth.acceptInvite(lastToken(), { name: "Dave", acceptedTerms: true });
  assert.equal(accepted.user.shop_id, demo);
  assert.equal(accepted.user.email, "dave+myflorist@example.com");
  assert.equal(database.getShop(demo).status, "live");
  assert.equal(database.forShop(demo).conversationMessages("447700900001").length, 1);
  await assert.rejects(() => auth.inviteOwner({ shopId: demo, email: "another@example.com" }), /already has an owner/);
});

await test("inviting an owner needs TERMS_VERSION, a real shop and an unused address", async () => {
  await assert.rejects(() => setup({ termsVersion: "" }).auth.inviteOwner({ shopId: 1, email: "a@example.com" }), /TERMS_VERSION/);
  const { database, auth } = setup();
  await assert.rejects(() => auth.inviteOwner({ shopId: 99, email: "a@example.com" }), /no such shop/);
  const shopId = database.createShop({ name: "My Florist", status: "live" });
  await auth.requestSignIn(ADMIN, "1.1.1.1");
  await assert.rejects(() => auth.inviteOwner({ shopId, email: ADMIN }), /already has a Stem Chat account/);
  await assert.rejects(() => auth.inviteOwner({ shopId, email: "nope" }), /valid email/);
});

await test("a lost phone: resetting the authenticator ends every session and asks for a new one", async () => {
  const { resetAuthenticator } = await import("./reset-authenticator.js");
  const ctx = setup();
  const sessionId = await adminSession(ctx);
  const userId = ctx.auth.readSession(sessionId).user.id;
  const { secret } = ctx.auth.startTotpSetup(userId);
  ctx.auth.confirmTotpSetup(sessionId, totpCode(secret, stepAt(ctx.clock.now)));

  assert.deepEqual(resetAuthenticator(ctx.database, "DAVID@example.com"), { found: true, sessionsEnded: 1 });
  assert.equal(ctx.auth.readSession(sessionId), null);
  assert.equal(ctx.database.getUser(userId).totp_secret_encrypted, null);
  assert.equal(ctx.database.auditLog()[0].action, "authenticator_reset");

  const next = await adminSession(ctx);
  assert.equal(ctx.auth.secondFactorNeeded(ctx.auth.readSession(next)), "setup");
  assert.deepEqual(resetAuthenticator(ctx.database, "nobody@example.com"), { found: false, sessionsEnded: 0 });
});

await test("reviewer links: one secret link signs several reviewers in to the test shop as staff, without email", async () => {
  const { auth, database, mailbox } = setup();
  const shopId = database.createShop({ name: "Test Florist", status: "live" });
  assert.throws(() => auth.createReviewLink({ shopId: 999 }), /no such shop/);
  assert.throws(() => auth.createReviewLink({ shopId, days: 91 }), /1 to 90 days/);
  assert.ok(auth.createReviewLink({ shopId, days: 90 }).link);
  assert.throws(() => auth.createReviewLink({ shopId, days: 0 }), /1 to 90 days/);

  const created = auth.createReviewLink({ shopId, days: 14, createdBy: null });
  const token = created.link.match(/^https:\/\/app\.stemchat\.co\.uk\/review\/([\w-]{43})$/)?.[1];
  assert.ok(token, created.link);
  assert.equal(database.findReviewLink(token), null, "only a hash is stored");
  assert.equal(auth.checkReviewLink(token, "1.1.1.1"), "ok");
  assert.equal(auth.checkReviewLink("made-up", "1.1.1.1"), "expired");

  const first = auth.useReviewLink(token, "1.1.1.1");
  const second = auth.useReviewLink(token, "2.2.2.2");
  assert.deepEqual([first.user.role, first.user.shop_id, first.user.name], ["staff", shopId, "Meta reviewer"]);
  assert.equal(second.user.id, first.user.id, "the same reviewer user each time");
  assert.equal(auth.shopForSession(auth.readSession(first.sessionId)), shopId);
  assert.equal(auth.needsTerms(first.user), false, "reviewers don't accept the shop's terms");
  assert.equal(auth.secondFactorNeeded(auth.readSession(first.sessionId)), null);
  assert.equal(database.listReviewLinks()[0].uses, 2);
  assert.equal(database.auditLog()[0].action, "review_link_used");

  // The reviewer's address can't be used to ask for an emailed link.
  await auth.requestSignIn(first.user.email, "1.1.1.1");
  assert.equal(mailbox.length, 0);

  // A second link for the same shop uses the same reviewer user.
  const again = auth.createReviewLink({ shopId, days: 1 });
  assert.equal(auth.useReviewLink(again.link.split("/").at(-1), "1.1.1.1").user.id, first.user.id);
});

await test("reviewer sessions last until the link expires, and end when it's revoked or expires", async () => {
  const { auth, database, clock } = setup();
  const shopId = database.createShop({ name: "Test Florist", status: "live" });
  const first = auth.createReviewLink({ shopId, days: 3 });
  const s0 = auth.useReviewLink(first.link.split("/").at(-1), "1.1.1.1");
  assert.equal(s0.expiresAt.getTime(), new Date(first.expiresAt).getTime(), "ends with the link");
  clock.advance(13 * 60 * MINUTE);
  assert.ok(auth.readSession(s0.sessionId), "still signed in after 13 hours");
  assert.equal(auth.readSession(s0.sessionId).refreshed, undefined, "never moves forward");
  clock.advance(2 * 24 * 60 * MINUTE);
  assert.ok(auth.readSession(s0.sessionId), "still signed in on day 3");
  clock.advance(12 * 60 * MINUTE);
  assert.equal(auth.readSession(s0.sessionId), null, "over when the link expires");

  const long = auth.createReviewLink({ shopId, days: 14 });
  const token = long.link.split("/").at(-1);

  const s2 = auth.useReviewLink(token, "1.1.1.1");
  const s3 = auth.useReviewLink(token, "2.2.2.2");
  assert.equal(auth.revokeReviewLink(long.id), true);
  assert.equal(auth.readSession(s2.sessionId), null, "revoking ends its sessions");
  assert.equal(auth.readSession(s3.sessionId), null);
  assert.equal(auth.checkReviewLink(token, "1.1.1.1"), "expired");
  assert.equal(auth.useReviewLink(token, "1.1.1.1"), null);
  assert.equal(auth.revokeReviewLink(long.id), false, "already revoked");
  assert.equal(database.auditLog()[0].action, "review_link_revoked");

  // A one-day link: a session started 20 hours in ends when the link does, 4 hours later.
  const short = auth.createReviewLink({ shopId, days: 1 });
  const shortToken = short.link.split("/").at(-1);
  clock.advance(20 * 60 * MINUTE);
  const s4 = auth.useReviewLink(shortToken, "1.1.1.1");
  assert.equal(new Date(database.getSession(crypto.createHash("sha256").update(s4.sessionId).digest("hex"), clock.now).expires_at).getTime(), new Date(short.expiresAt).getTime());
  clock.advance(5 * 60 * MINUTE);
  assert.equal(auth.readSession(s4.sessionId), null);
  assert.equal(auth.checkReviewLink(shortToken, "1.1.1.1"), "expired");
});

await test("reviewer links: guessing is rate-limited, and an authenticator on the reviewer user stops its links", async () => {
  const { auth, database, clock } = setup();
  const shopId = database.createShop({ name: "Test Florist", status: "live" });
  const created = auth.createReviewLink({ shopId });
  const token = created.link.split("/").at(-1);
  for (let i = 0; i < 30; i++) auth.checkReviewLink(`guess-${i}`, "6.6.6.6");
  assert.equal(auth.checkReviewLink(token, "6.6.6.6"), "too_many");
  assert.equal(auth.useReviewLink(token, "6.6.6.6"), null);
  assert.equal(auth.checkReviewLink(token, "1.1.1.1"), "ok", "other addresses still work");

  // The account page doesn't offer reviewers an authenticator, but if one were set up anyway, it
  // would lock the other reviewers out, so the links stop instead.
  const { sessionId, user } = auth.useReviewLink(token, "1.1.1.1");
  const { secret } = auth.startTotpSetup(user.id);
  assert.equal(auth.confirmTotpSetup(sessionId, totpCode(secret, stepAt(clock.now))), "ok");
  assert.equal(auth.checkReviewLink(token, "1.1.1.1"), "expired");
  assert.throws(() => auth.createReviewLink({ shopId }), /authenticator/);
});

console.log(`\n${passed} tests passed`);
