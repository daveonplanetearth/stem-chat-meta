// Sign-in for shop owners and the super-admin: emailed sign-in links (no passwords), invitations,
// server-side sessions, terms acceptance and authenticator-app codes. This module holds the rules;
// the pages and cookies that use it are in account.js.
// Only hashes of links and session IDs are stored, so a copy of the database can't be used to sign in.

import { channelsName } from "./features.js";
import crypto from "node:crypto";
import { decryptToken, encryptToken } from "./tokens.js";
import { newTotpSecret, otpauthUrl, verifyTotp } from "./totp.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export const LINK_MINUTES = 15;
export const INVITE_DAYS = 7;
export const OWNER_SESSION_DAYS = 30;
export const ADMIN_SESSION_HOURS = 12;
// Reviewer links (for Meta's App Review): how long one works by default and at most, and how long
// each session it starts lasts. Reviewer users have an address that can't receive email.
export const REVIEW_LINK_DAYS = 14;
export const REVIEW_LINK_MAX_DAYS = 90;
export const REVIEW_SESSION_HOURS = 12;
export const REVIEWER_DOMAIN = "reviewers.invalid";
export const isReviewer = (user) => Boolean(user?.email?.endsWith(`@${REVIEWER_DOMAIN}`));

export const hashSecret = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");
const newSecret = () => crypto.randomBytes(32).toString("base64url");
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const normalise = (email) => String(email ?? "").trim().toLowerCase();

// Counts attempts per key over a sliding window, in memory (the app runs as one server).
export function createRateLimiter({ limit, windowMs, now }) {
  const hits = new Map();
  return function allow(key) {
    const t = now().getTime();
    const recent = (hits.get(key) ?? []).filter((at) => t - at < windowMs);
    const allowed = recent.length < limit;
    if (allowed) recent.push(t);
    hits.set(key, recent);
    return allowed;
  };
}

// publicUrl: where the app is reached, for links in emails. superAdminEmail: SUPER_ADMIN_EMAIL.
// termsVersion: TERMS_VERSION; invitations can't be sent until it's set.
// newShopSettings(name): the settings an invited shop starts with (see shop-defaults.js).
export function createAuth({ database, sendEmail, keys, publicUrl, superAdminEmail = "", termsVersion = "", newShopSettings = null, now = () => new Date() }) {
  const base = String(publicUrl).replace(/\/+$/, "");
  const adminEmail = normalise(superAdminEmail);
  const linkLimitPerEmail = createRateLimiter({ limit: 5, windowMs: HOUR, now });
  const linkLimitPerIp = createRateLimiter({ limit: 20, windowMs: HOUR, now });
  const codeLimit = createRateLimiter({ limit: 5, windowMs: 10 * MINUTE, now });
  const reviewLinkLimit = createRateLimiter({ limit: 30, windowMs: HOUR, now });
  const later = (ms) => new Date(now().getTime() + ms);

  // A person can use their account if it's an owner's, or the super-admin's while it's still the
  // address in SUPER_ADMIN_EMAIL (changing that setting removes the old address's access).
  const mayUse = (user) => user && (user.role !== "super_admin" || (adminEmail && user.email === adminEmail));

  // --- Sign-in links ---

  // Always answers the same way for known and unknown addresses, so nobody can find out who has an
  // account. Returns { ok: true }, or { ok: false, reason: "invalid_email" | "too_many" }.
  async function requestSignIn(email, ip = "") {
    const address = normalise(email);
    if (!EMAIL.test(address)) return { ok: false, reason: "invalid_email" };
    if (!linkLimitPerIp(ip) || !linkLimitPerEmail(address)) return { ok: false, reason: "too_many" };

    let user = database.userByEmail(address);
    if (!user && adminEmail && address === adminEmail) {
      const id = database.createUser({ email: address, role: "super_admin", at: now() });
      database.audit({ userId: id, action: "super_admin_created", at: now() });
      user = database.getUser(id);
    }
    // Reviewer users sign in with their reviewer link; their address can't receive email anyway.
    if (!mayUse(user) || isReviewer(user)) return { ok: true };

    const token = newSecret();
    database.saveLoginToken({
      tokenHash: hashSecret(token), purpose: "sign_in", userId: user.id, expiresAt: later(LINK_MINUTES * MINUTE), at: now(),
    });
    const link = `${base}/login/verify?token=${token}`;
    const sent = await sendEmail({
      to: address,
      subject: "Your Stem Chat sign-in link",
      text:
        `Open this link on this phone or computer to sign in to Stem Chat:\n\n${link}\n\n` +
        `It works once, for ${LINK_MINUTES} minutes. If you didn't ask to sign in, you can ignore this email.`,
      html: linkEmail("Sign in to Stem Chat", "Sign in", link, `It works once, for ${LINK_MINUTES} minutes. If you didn't ask to sign in, you can ignore this email.`),
    });
    if (!sent.ok) console.error(`Sign-in email for user ${user.id} wasn't sent: ${sent.error}`);
    return { ok: true };
  }

  // Whether a sign-in link is still good, without using it (for the page with the Sign in button).
  function checkSignInLink(token) {
    const link = database.peekLoginToken(hashSecret(token), now());
    return Boolean(link && link.purpose === "sign_in" && mayUse(database.getUser(link.user_id)));
  }

  // Uses the link and starts a session. Returns { sessionId, expiresAt, user } or null.
  function useSignInLink(token) {
    const link = database.useLoginToken(hashSecret(token), now());
    if (!link || link.purpose !== "sign_in") return null;
    const user = database.getUser(link.user_id);
    if (!mayUse(user)) return null;
    database.audit({ userId: user.id, shopId: user.shop_id, action: "signed_in", at: now() });
    return { ...startSession(user), user };
  }

  // --- Invitations ---

  async function sendInviteEmail(invite) {
    const token = newSecret();
    database.saveLoginToken({ tokenHash: hashSecret(token), purpose: "invite", inviteId: invite.id, expiresAt: new Date(invite.expires_at), at: now() });
    const shop = database.getShop(invite.shop_id);
    const link = `${base}/invite?token=${token}`;
    const sent = await sendEmail({
      to: invite.email,
      subject: `You're invited to set up Stem Chat for ${shop.name}`,
      text:
        `You've been invited to set up Stem Chat, the ${channelsName()} assistant, for ${shop.name}.\n\n` +
        `Open this link to start:\n\n${link}\n\nIt works until ${new Date(invite.expires_at).toUTCString()}.`,
      html: linkEmail(`Set up Stem Chat for ${shop.name}`, "Get started", link, `This invitation works for ${INVITE_DAYS} days.`),
    });
    if (!sent.ok) console.error(`Invitation email ${invite.id} wasn't sent: ${sent.error}`);
    return sent.ok;
  }

  // David invites a florist: creates the shop (status "invited") and emails its owner a link.
  // Returns { shopId, inviteId, emailed }.
  async function invite({ shopName, email, createdBy = null }) {
    if (!termsVersion) {
      throw new Error("Set TERMS_VERSION first: owners must accept the terms, privacy notice and data processing agreement");
    }
    const address = normalise(email);
    const name = String(shopName ?? "").trim();
    if (!name || name.length > 60) throw new Error("Enter the shop's name (up to 60 characters)");
    if (!EMAIL.test(address)) throw new Error("Enter a valid email address");
    if (database.userByEmail(address)) throw new Error("That email address already has a Stem Chat account");

    const { shopId, inviteId } = database.transaction(() => {
      const shopId = database.createShop({ name, status: "invited", at: now() });
      const inviteId = database.createInvite({ shopId, email: address, createdBy, expiresAt: later(INVITE_DAYS * DAY), at: now() });
      database.audit({ userId: createdBy, shopId, action: "invite_created", detail: `invite ${inviteId}`, at: now() });
      return { shopId, inviteId };
    });
    if (newShopSettings) database.forShop(shopId).saveSettings(newShopSettings(name), now());
    const emailed = await sendInviteEmail(database.getInvite(inviteId));
    return { shopId, inviteId, emailed };
  }

  // Invites an owner for a shop that already exists but has none (e.g. the demo shop). The shop's data,
  // settings and WhatsApp number stay as they are. Returns { inviteId, emailed }.
  async function inviteOwner({ shopId, email, createdBy = null }) {
    if (!termsVersion) {
      throw new Error("Set TERMS_VERSION first: owners must accept the terms, privacy notice and data processing agreement");
    }
    const address = normalise(email);
    if (!database.getShop(shopId)) throw new Error("There's no such shop");
    if (!EMAIL.test(address)) throw new Error("Enter a valid email address");
    if (database.usersForShop(shopId).some((u) => u.role === "owner")) throw new Error("That shop already has an owner");
    if (database.invitesForShop(shopId).some((i) => !i.accepted_at && !i.revoked_at && i.expires_at > now().toISOString())) {
      throw new Error("That shop already has an invitation waiting: resend or revoke it instead");
    }
    if (database.userByEmail(address)) throw new Error("That email address already has a Stem Chat account");
    const inviteId = database.createInvite({ shopId, email: address, createdBy, expiresAt: later(INVITE_DAYS * DAY), at: now() });
    database.audit({ userId: createdBy, shopId, action: "invite_created", detail: `invite ${inviteId}`, at: now() });
    return { inviteId, emailed: await sendInviteEmail(database.getInvite(inviteId)) };
  }

  // Sends a fresh link (the old one stops working) and restarts the 7 days. Returns false if the
  // invitation was already accepted or revoked.
  async function resendInvite(inviteId, by = null) {
    if (!database.extendInvite(inviteId, later(INVITE_DAYS * DAY))) return false;
    database.audit({ userId: by, shopId: database.getInvite(inviteId).shop_id, action: "invite_resent", detail: `invite ${inviteId}`, at: now() });
    return sendInviteEmail(database.getInvite(inviteId));
  }

  function revokeInvite(inviteId, by = null) {
    const revoked = database.revokeInvite(inviteId, now());
    if (revoked) database.audit({ userId: by, shopId: database.getInvite(inviteId).shop_id, action: "invite_revoked", detail: `invite ${inviteId}`, at: now() });
    return revoked;
  }

  // The invitation and shop behind a link, if it's still good, without using it.
  function checkInviteLink(token) {
    const link = database.peekLoginToken(hashSecret(token), now());
    if (!link || link.purpose !== "invite") return null;
    const invite = database.getInvite(link.invite_id);
    if (!invite || invite.accepted_at || invite.revoked_at || invite.expires_at <= now().toISOString()) return null;
    return { invite, shop: database.getShop(invite.shop_id) };
  }

  // The owner gives their name and accepts the terms. Creates their account, marks the shop
  // "signed up" and starts a session. Returns { sessionId, expiresAt, user } or { error }.
  function acceptInvite(token, { name, acceptedTerms }) {
    const ownerName = String(name ?? "").trim();
    if (!ownerName || ownerName.length > 80) return { error: "Enter your name (up to 80 characters)." };
    if (!acceptedTerms) return { error: "Please tick the box to accept the terms, privacy notice and data processing agreement." };
    if (!checkInviteLink(token)) return { error: "This invitation has expired or has already been used. Ask for a new one." };

    let user;
    try {
      user = database.transaction(() => {
        const link = database.useLoginToken(hashSecret(token), now());
        if (!link) throw new Error("used");
        const invite = database.getInvite(link.invite_id);
        if (!database.acceptInvite(invite.id, now())) throw new Error("used");
        const userId = database.createUser({ shopId: invite.shop_id, email: invite.email, name: ownerName, role: "owner", at: now() });
        database.recordAcceptance(userId, termsVersion, now());
        // A new shop moves on from "invited"; an existing shop getting its first owner keeps its stage.
        if (database.getShop(invite.shop_id).status === "invited") database.setShopStatus(invite.shop_id, "signed_up");
        database.shopEvent(invite.shop_id, "invite_accepted", now());
        database.audit({ userId, shopId: invite.shop_id, action: "invite_accepted", detail: `invite ${invite.id}`, at: now() });
        return database.getUser(userId);
      });
    } catch (err) {
      if (err.message === "used" || /UNIQUE/.test(err.message)) {
        return { error: "This invitation has expired or has already been used. Ask for a new one." };
      }
      throw err;
    }
    return { ...startSession(user), user };
  }

  // --- Terms ---

  // Owners accept the current TERMS_VERSION; a new version asks them again.
  // Meta's reviewers aren't the shop's people, so they aren't asked to accept its terms.
  const needsTerms = (user) => Boolean(termsVersion && user.role !== "super_admin" && !isReviewer(user) && !database.hasAccepted(user.id, termsVersion));

  function acceptTerms(userId) {
    database.recordAcceptance(userId, termsVersion, now());
  }

  // --- Sessions ---

  // until: when a reviewer link's session must end (see useReviewLink).
  function startSession(user, { reviewLinkId = null, until = null } = {}) {
    const sessionId = newSecret();
    const length = user.role === "super_admin" ? ADMIN_SESSION_HOURS * HOUR : OWNER_SESSION_DAYS * DAY;
    const expiresAt = until ?? later(length);
    database.createSession({ idHash: hashSecret(sessionId), userId: user.id, expiresAt, reviewLinkId, at: now() });
    database.touchSignIn(user.id, now());
    return { sessionId, expiresAt };
  }

  // The session for a cookie, with its user, or null. Owners' sessions move forward while they're
  // used (checked at most hourly); the super-admin's always end 12 hours after signing in.
  function readSession(sessionId) {
    if (!sessionId) return null;
    const idHash = hashSecret(sessionId);
    const session = database.getSession(idHash, now());
    if (!session || !mayUse(session.user)) return null;
    if (session.review_link_id) {
      // A reviewer's session ends when its link is revoked or expires, and never moves forward.
      if (!reviewLinkWorks(database.getReviewLink(session.review_link_id))) {
        database.deleteSession(idHash);
        return null;
      }
      return session;
    }
    if (session.user.role !== "super_admin" && now().getTime() - new Date(session.last_seen_at).getTime() > HOUR) {
      const expiresAt = later(OWNER_SESSION_DAYS * DAY);
      database.touchSession(idHash, expiresAt, now());
      return { ...session, expires_at: expiresAt.toISOString(), refreshed: expiresAt };
    }
    return session;
  }

  function endSession(sessionId) {
    if (sessionId) database.deleteSession(hashSecret(sessionId));
  }

  function endAllSessions(userId) {
    database.audit({ userId, action: "signed_out_everywhere", at: now() });
    return database.deleteUserSessions(userId);
  }

  // --- Authenticator app ---

  // What the session still needs before it can be used: "setup" (the super-admin must set up an
  // authenticator), "code" (enter a code from it), or null.
  function secondFactorNeeded(session) {
    const { user } = session;
    if (user.totp_enabled_at) return session.second_factor_at ? null : "code";
    return user.role === "super_admin" ? "setup" : null;
  }

  // Makes a new secret (replacing any not yet confirmed). Returns { secret, url } to show the person.
  function startTotpSetup(userId) {
    if (!keys) throw new Error("Set TOKEN_KEYS: authenticator secrets are stored encrypted with it");
    const user = database.getUser(userId);
    if (user.totp_enabled_at) throw new Error("An authenticator app is already set up");
    const secret = newTotpSecret();
    const { tokenEncrypted, keyId } = encryptToken(secret, keys, `user:${userId}`);
    database.setTotpSecret(userId, { secretEncrypted: tokenEncrypted, keyId });
    return { secret, url: otpauthUrl(secret, user.email) };
  }

  function storedSecret(user) {
    return decryptToken({ tokenEncrypted: user.totp_secret_encrypted, keyId: user.totp_key_id }, keys, `user:${user.id}`);
  }

  // Checks a code. Returns "ok", "wrong" or "too_many".
  function checkCode(user, code) {
    if (!codeLimit(`user:${user.id}`)) return { result: "too_many" };
    if (!user.totp_secret_encrypted || !keys) return { result: "wrong" };
    const step = verifyTotp(storedSecret(user), code, { now: now(), lastUsedStep: user.totp_last_step });
    return step === null ? { result: "wrong" } : { result: "ok", step };
  }

  // The first code from a newly set-up app switches it on for this account and this session.
  function confirmTotpSetup(sessionId, code) {
    const session = readSession(sessionId);
    if (!session || session.user.totp_enabled_at) return "wrong";
    const { result, step } = checkCode(session.user, code);
    if (result !== "ok") return result;
    database.enableTotp(session.user.id, step, now());
    database.markSecondFactor(hashSecret(sessionId), now());
    database.audit({ userId: session.user.id, action: "authenticator_added", at: now() });
    return "ok";
  }

  function checkSecondFactor(sessionId, code) {
    const session = readSession(sessionId);
    if (!session || !session.user.totp_enabled_at) return "wrong";
    const { result, step } = checkCode(session.user, code);
    if (result !== "ok") return result;
    database.setTotpLastStep(session.user.id, step);
    database.markSecondFactor(hashSecret(sessionId), now());
    return "ok";
  }

  // --- Which shop a session works on ---

  // Owners work on their own shop; the super-admin on the shop they've opened (or none).
  function shopForSession(session) {
    return session.user.role === "super_admin" ? session.acting_shop_id : session.user.shop_id;
  }

  // The super-admin opens a shop's console and inbox. Every opening is in the audit log.
  function openShopAsAdmin(sessionId, shopId) {
    const session = readSession(sessionId);
    if (!session || session.user.role !== "super_admin" || secondFactorNeeded(session)) return false;
    if (!database.getShop(shopId)) return false;
    database.setActingShop(hashSecret(sessionId), shopId);
    database.audit({ userId: session.user.id, shopId, action: "opened_shop", at: now() });
    return true;
  }

  function closeShopAsAdmin(sessionId) {
    database.setActingShop(hashSecret(sessionId), null);
  }

  // --- Reviewer links (Meta's App Review) ---
  // Meta's reviewers have no email address to sign in with, so the super-admin gives them a secret link
  // to one test shop. It signs in as the shop's reviewer user, a member of staff: they see the shop but
  // can't connect or disconnect its accounts. Only a hash of the link is kept; it works for several
  // reviewers until it expires or is revoked, and each session lasts at most 12 hours.

  const reviewLinkWorks = (link) =>
    Boolean(link && !link.revoked_at && link.expires_at > now().toISOString() && reviewerMayUse(database.getUser(link.user_id)));
  // An authenticator would lock the other reviewers out, so a reviewer user with one can't use links.
  const reviewerMayUse = (user) => Boolean(user && isReviewer(user) && mayUse(user) && !user.totp_enabled_at);

  function reviewerFor(shopId) {
    const email = `meta-reviewer-${shopId}@${REVIEWER_DOMAIN}`;
    const existing = database.userByEmail(email);
    if (existing) return existing;
    const id = database.createUser({ shopId, email, name: "Meta reviewer", role: "staff", at: now() });
    return database.getUser(id);
  }

  // Returns { id, link, expiresAt }. The link is shown once; only its hash is stored.
  function createReviewLink({ shopId, days = REVIEW_LINK_DAYS, createdBy = null }) {
    const shop = database.getShop(Number(shopId));
    if (!shop) throw new Error("There's no such shop");
    const length = Number(days);
    if (!Number.isInteger(length) || length < 1 || length > REVIEW_LINK_MAX_DAYS) {
      throw new Error(`A reviewer link can work for 1 to ${REVIEW_LINK_MAX_DAYS} days`);
    }
    const token = newSecret();
    const expiresAt = later(length * DAY);
    const id = database.transaction(() => {
      const user = reviewerFor(shop.id);
      if (!reviewerMayUse(user)) throw new Error("The shop's reviewer user can't use links (it has an authenticator app)");
      const id = database.createReviewLink({ tokenHash: hashSecret(token), userId: user.id, createdBy, expiresAt, at: now() });
      database.audit({ userId: createdBy, shopId: shop.id, action: "review_link_created", detail: `link ${id}, ${length} days`, at: now() });
      return id;
    });
    return { id, link: `${base}/review/${token}`, expiresAt };
  }

  // Whether a link still works, without using it. ip: for the rate limit, so links can't be guessed.
  // Returns "ok", "expired" or "too_many".
  function checkReviewLink(token, ip = "") {
    if (!reviewLinkLimit(`ip:${ip}`)) return "too_many";
    return reviewLinkWorks(database.findReviewLink(hashSecret(token))) ? "ok" : "expired";
  }

  // Starts a reviewer's session. Returns { sessionId, expiresAt, user }, or null if the link doesn't work.
  function useReviewLink(token, ip = "") {
    if (checkReviewLink(token, ip) !== "ok") return null;
    const link = database.findReviewLink(hashSecret(token));
    if (!database.useReviewLink(link.id, now())) return null;
    const user = database.getUser(link.user_id);
    const until = new Date(Math.min(later(REVIEW_SESSION_HOURS * HOUR).getTime(), new Date(link.expires_at).getTime()));
    database.audit({ userId: user.id, shopId: user.shop_id, action: "review_link_used", detail: `link ${link.id}`, at: now() });
    return { ...startSession(user, { reviewLinkId: link.id, until }), user };
  }

  // Ends the link and every session it started.
  function revokeReviewLink(id, by = null) {
    const link = database.getReviewLink(Number(id));
    if (!link) return false;
    const revoked = database.revokeReviewLink(link.id, now());
    if (revoked) database.audit({ userId: by, shopId: database.getUser(link.user_id)?.shop_id ?? null, action: "review_link_revoked", detail: `link ${link.id}`, at: now() });
    return revoked;
  }

  return {
    requestSignIn, checkSignInLink, useSignInLink,
    invite, inviteOwner, resendInvite, revokeInvite, checkInviteLink, acceptInvite,
    needsTerms, acceptTerms,
    readSession, endSession, endAllSessions,
    secondFactorNeeded, startTotpSetup, confirmTotpSetup, checkSecondFactor,
    shopForSession, openShopAsAdmin, closeShopAsAdmin,
    createReviewLink, checkReviewLink, useReviewLink, revokeReviewLink,
    termsVersion,
  };
}

// A short HTML email with one button. Plain text is always sent alongside.
function linkEmail(heading, button, link, note) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  return `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#1f2a24;max-width:520px;margin:0 auto;padding:24px">
<h1 style="font-size:20px">${esc(heading)}</h1>
<p><a href="${esc(link)}" style="display:inline-block;background:#2f6b4f;color:#fff;padding:12px 20px;border-radius:6px;text-decoration:none">${esc(button)}</a></p>
<p style="color:#5b6660;font-size:14px">${esc(note)}</p>
<p style="color:#5b6660;font-size:12px">Or copy this link: ${esc(link)}</p>
</body></html>`;
}
