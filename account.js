// Sign-in pages and the super-admin's shops page (the rules are in auth.js).
//   GET/POST /login                   ask for a sign-in link
//   GET/POST /login/verify?token=…    the link's page; pressing Sign in uses the link
//   GET/POST /invite?token=…          an invited owner gives their name and accepts the terms
//   GET/POST /account/code            enter a code from the authenticator app
//   GET/POST /account/authenticator   set up an authenticator app
//   GET/POST /account/terms           accept new terms
//   GET      /account                 your account; POST /account/sign-out-everywhere
//   POST     /logout
//   GET/POST /review/…                a reviewer link (Meta's App Review); pressing Sign in uses it
//   GET      /super                   the super-admin's shops: invite, resend, revoke, open a shop,
//                                     and reviewer links (POST /super/review-links, …/revoke)
// The link pages only use a link when the button is pressed, so email scanners that open links
// can't use them up.

import { REVIEW_LINK_DAYS, REVIEW_LINK_MAX_DAYS, isReviewer } from "./auth.js";
import { features } from "./features.js";
import { PRODUCT, brand, esc, footer, loginBrand, page } from "./layout.js";
import { qrSvg } from "./qr.js";

export const SESSION_COOKIE = "sc_session";
const SITE = "https://stemchat.co.uk";
const TERMS_LINKS = `the <a href="${SITE}/terms" target="_blank" rel="noopener">terms</a>,
  <a href="${SITE}/privacy" target="_blank" rel="noopener">privacy notice</a> and
  <a href="${SITE}/dpa" target="_blank" rel="noopener">data processing agreement</a>`;

export function readCookie(req, name) {
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

const sessionCookie = (sessionId, expiresAt, secure) =>
  `${SESSION_COOKIE}=${encodeURIComponent(sessionId)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.max(
    0,
    Math.floor((expiresAt.getTime() - Date.now()) / 1000)
  )}${secure ? "; Secure" : ""}`;
const clearedCookie = (secure) => `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;

function sendHtml(res, status, html, headers = {}) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    // Keeps link URLs (with their tokens) from being sent to other sites. Not "no-referrer": with that,
    // browsers send "Origin: null" on this page's forms, and the server refuses forms from other origins.
    "Referrer-Policy": "same-origin",
    ...headers,
  });
  res.end(html);
}

function redirect(res, to, headers = {}) {
  res.writeHead(303, { Location: to, "Cache-Control": "no-store", ...headers });
  res.end();
}

const isApi = (path) => path.startsWith("/admin/api/") || path.startsWith("/admin/media/") || path.startsWith("/api/");

// Checks the request's session. Returns { session, sessionId } if it can be used, or sends the
// person where they need to go (sign in, authenticator, terms) and returns null.
// allow: a step this page itself handles ("code", "setup" or "terms"), so it isn't redirected away.
export function requireAccount({ req, res, url, auth, secure, allow = null }) {
  const sessionId = readCookie(req, SESSION_COOKIE);
  const session = auth.readSession(sessionId);
  const away = (to) => {
    if (isApi(url.pathname)) {
      res.writeHead(401, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ error: "logged_out" }));
    } else {
      redirect(res, to, session ? {} : { "Set-Cookie": clearedCookie(secure) });
    }
    return null;
  };
  if (!session) return away("/login");
  if (session.refreshed) res.setHeader("Set-Cookie", sessionCookie(sessionId, session.refreshed, secure));

  const needed = auth.secondFactorNeeded(session);
  if (needed === "code" && allow !== "code") return away("/account/code");
  if (needed === "setup" && allow !== "setup") return away("/account/authenticator");
  if (!needed && auth.needsTerms(session.user) && allow !== "terms") return away("/account/terms");
  return { session, sessionId };
}

// --- Pages ---

function card(title, body) {
  return page(
    `${PRODUCT} – ${title}`,
    `<main class="wrap login"><div class="card">${loginBrand()}${body}</div></main>${footer()}`
  );
}

const notice = (text, kind = "err") => (text ? `<div class="notice ${kind}">${esc(text)}</div>` : "");

export function renderSignIn({ error = null, email = "" } = {}) {
  return card(
    "sign in",
    `<p class="muted">Enter your email address and we'll send you a link to sign in. No password needed.</p>
    ${notice(error)}
    <form method="post" action="/login">
      <label for="email">Email address</label>
      <input id="email" name="email" type="email" autocomplete="email" inputmode="email" value="${esc(email)}" required>
      <p><button type="submit">Send me a sign-in link</button></p>
    </form>`
  );
}

// again: the person pressed "send another", so say a new link went.
export function renderCheckEmail(email, { again = false } = {}) {
  return card(
    "check your email",
    `<h1 style="font-size:24px">Check your email</h1>
    ${again ? notice("We've sent another link. Use the newest one.", "ok") : ""}
    <p>If <strong>${esc(email)}</strong> has a ${PRODUCT} account, a sign-in link is on its way. It works once, for 15 minutes.</p>
    <form method="post" action="/login" class="muted">
      <input type="hidden" name="email" value="${esc(email)}">
      <input type="hidden" name="again" value="1">
      Open it on this phone or computer, in your usual browser. Nothing there? Check your spam folder, <button type="submit" class="link">send another</button> or <a href="/login">use a different address</a>.
    </form>`
  );
}

function renderLinkButton({ action, token, heading, button }) {
  return card(
    "sign in",
    `<h1 style="font-size:24px">${esc(heading)}</h1>
    <form method="post" action="${action}">
      <input type="hidden" name="token" value="${esc(token)}">
      <p><button type="submit">${esc(button)}</button></p>
    </form>`
  );
}

function renderLinkExpired(what = "sign-in link") {
  return card(
    "link expired",
    `<h1 style="font-size:24px">This link has expired</h1>
    <p>The ${esc(what)} has already been used or is too old.</p>
    <p><a href="/login">Get a new sign-in link</a></p>`
  );
}

export function renderInvite({ token, shopName, email, error = null, name = "" }) {
  return card(
    "set up your account",
    `<h1 style="font-size:24px">Set up ${esc(PRODUCT)} for ${esc(shopName)}</h1>
    <p class="muted">You'll sign in with <strong>${esc(email)}</strong>. There's no password: we email you a link each time.</p>
    ${notice(error)}
    <form method="post" action="/invite">
      <input type="hidden" name="token" value="${esc(token)}">
      <label for="name">Your name</label>
      <input id="name" name="name" type="text" autocomplete="name" maxlength="80" value="${esc(name)}" required>
      <div class="terms"><input id="accept" name="accept" type="checkbox" value="yes" required>
        <label for="accept">I agree to ${TERMS_LINKS}.</label></div>
      <p><button type="submit">Continue</button></p>
    </form>`
  );
}

function renderCode({ error = null } = {}) {
  return card(
    "enter your code",
    `<h1 style="font-size:24px">Enter your code</h1>
    <p class="muted">Open your authenticator app and type the 6-digit code for ${PRODUCT}.</p>
    ${notice(error)}
    <form method="post" action="/account/code">
      <label for="code">Code</label>
      <input id="code" name="code" class="code-input" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" required autofocus>
      <p><button type="submit">Continue</button></p>
    </form>
    <form method="post" action="/logout"><button class="secondary" type="submit">Sign out</button></form>`
  );
}

function renderSetup({ secret, url, required, error = null }) {
  const grouped = secret.replace(/(.{4})/g, "$1 ").trim();
  return card(
    "set up an authenticator",
    `<h1 style="font-size:24px">Set up an authenticator app</h1>
    <p class="muted">${required ? "Your account needs one." : "Optional, but it keeps your account safer."}
      Use Google Authenticator, Microsoft Authenticator, 1Password or similar.</p>
    ${notice(error)}
    <p>In the app on your phone, tap <strong>+</strong> and scan this code:</p>
    <div class="qr">${qrSvg(url, { label: `QR code to add ${PRODUCT} to an authenticator app` })}</div>
    <details class="setup-fallback"><summary>Can't scan the code?</summary>
      <p>Choose <strong>Enter a setup key</strong> in the app, give it any name, and type this key
        (spaces don't matter, keep "Time based"):</p>
      <p class="setup-key">${esc(grouped)}</p>
      <p>Reading this on the phone with your authenticator app? <a href="${esc(url)}">Add ${PRODUCT} to it directly</a>.</p>
    </details>
    <form method="post" action="/account/authenticator">
      <label for="code">Then enter the 6-digit code it shows</label>
      <input id="code" name="code" class="code-input" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" required>
      <p><button type="submit">Turn it on</button></p>
    </form>
    ${required ? `<form method="post" action="/logout"><button class="secondary" type="submit">Sign out</button></form>` : `<p><a href="/account">Not now</a></p>`}`
  );
}

function renderTerms({ error = null } = {}) {
  return card(
    "updated terms",
    `<h1 style="font-size:24px">We've updated our terms</h1>
    ${notice(error)}
    <form method="post" action="/account/terms">
      <div class="terms"><input id="accept" name="accept" type="checkbox" value="yes" required>
        <label for="accept">I agree to ${TERMS_LINKS}.</label></div>
      <p><button type="submit">Continue</button></p>
    </form>`
  );
}

function renderAccount({ user, notice: message = null }) {
  const authenticator = isReviewer(user)
    ? `<p class="muted">You're signed in with a reviewer link, so there's no authenticator app.</p>`
    : user.totp_enabled_at
      ? `<p>Authenticator app: <strong>on</strong>.</p>`
      : `<p>Authenticator app: off. <a href="/account/authenticator">Set one up</a></p>`;
  return page(
    `${PRODUCT} – your account`,
    `<main class="wrap" style="max-width:640px">
      <p><a href="${user.role === "super_admin" ? "/super" : "/admin"}">← Back</a></p>
      <h1>Your account</h1>
      ${notice(message, "ok")}
      <div class="card">
        <p><strong>${esc(user.name ?? "")}</strong><br>${esc(user.email)}</p>
        ${authenticator}
        <form method="post" action="/account/sign-out-everywhere">
          <p class="muted">Lost a phone, or signed in on a shared computer? Sign out everywhere ends every session, including this one.</p>
          <button class="secondary" type="submit">Sign out everywhere</button>
        </form>
      </div>
    </main>${footer()}`
  );
}

const STATUS_LABELS = {
  invited: "Invited", signed_up: "Signed up", details_done: "Details done", connecting: "Connecting",
  connected: "Connected", live: "Live", disconnected: "Disconnected",
};
const shortDate = (iso) => (iso ? new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Europe/London" }) : "");

const dateTime = (iso) => (iso ? new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" }) : "");

// Reviewer links for Meta's App Review: create one for a shop (shown once), see their use, revoke.
function reviewLinksCard({ shops, reviewLinks, newReviewLink, now }) {
  const status = (l) => (l.revoked_at ? `revoked ${dateTime(l.revoked_at)}` : l.expires_at <= now.toISOString() ? "expired" : `works until ${dateTime(l.expires_at)}`);
  const rows = reviewLinks
    .map(
      (l) => `<tr><td>#${l.id}</td><td>${esc(l.shop_name ?? `#${l.shop_id}`)}</td><td>${esc(dateTime(l.created_at))}</td><td>${esc(status(l))}</td>
        <td>${l.uses}${l.last_used_at ? `<br><span class="muted">last ${esc(dateTime(l.last_used_at))}</span>` : ""}</td>
        <td>${!l.revoked_at && l.expires_at > now.toISOString() ? `<form method="post" action="/super/review-links/${l.id}/revoke"><button class="secondary" type="submit">Revoke</button></form>` : ""}</td></tr>`
    )
    .join("");
  const shown = newReviewLink
    ? `<div class="notice ok"><p>Reviewer link #${newReviewLink.id}, working until ${esc(dateTime(newReviewLink.expiresAt.toISOString()))}. Copy it now: it isn't shown again.</p>
        <p><input type="text" readonly value="${esc(newReviewLink.link)}" aria-label="Reviewer link" onclick="this.select()"></p></div>`
    : "";
  return `<div class="card" style="overflow-x:auto">
    <h2>Reviewer links</h2>
    <p class="muted">For Meta's App Review: a secret link that signs reviewers in to a test shop as staff, without email. They can see the shop but can't connect or disconnect its accounts. Put it in the reviewer instructions only, and revoke it when the review is over.</p>
    ${shown}
    <form method="post" action="/super/review-links" class="invite-owner">
      <select name="shopId" aria-label="Shop for the reviewer link" required>${shops.map(({ shop }) => `<option value="${shop.id}">${esc(shop.name)} (#${shop.id})</option>`).join("")}</select>
      <input name="days" type="number" min="1" max="${REVIEW_LINK_MAX_DAYS}" value="${REVIEW_LINK_DAYS}" aria-label="Days the link works" style="width:5em"> days
      <button class="secondary" type="submit">Create reviewer link</button>
    </form>
    ${rows ? `<table class="shops"><thead><tr><th>Link</th><th>Shop</th><th>Created</th><th>Status</th><th>Uses</th><th></th></tr></thead><tbody>${rows}</tbody></table>` : ""}
  </div>`;
}

export function renderSuper({ shops, termsReady, error = null, message = null, form = {}, audit = [], reviewLinks = [], newReviewLink = null, now = new Date() }) {
  const rows = shops
    .map(({ shop, owner, connection, instagram = null, invites }) => {
      const open = invites.filter((i) => !i.accepted_at && !i.revoked_at);
      const inviteCells = open
        .map(
          (i) => `<div>${esc(i.email)} · until ${esc(shortDate(i.expires_at))}
            <form method="post" action="/super/invites/${i.id}/resend"><button class="secondary" type="submit">Resend</button></form>
            <form method="post" action="/super/invites/${i.id}/revoke"><button class="secondary" type="submit">Revoke</button></form></div>`
        )
        .join("");
      return `<tr>
        <td><strong>${esc(shop.name)}</strong><br><span class="muted">#${shop.id} · joined ${esc(shortDate(shop.created_at))}</span></td>
        <td>${esc(STATUS_LABELS[shop.status] ?? shop.status)}${shop.approved_at ? "" : '<br><span class="muted">not approved</span>'}</td>
        <td>${owner ? esc(owner.email) : '<span class="muted">none yet</span>'}${inviteCells}${
          !owner && open.length === 0 && termsReady
            ? `<form method="post" action="/super/shops/${shop.id}/invite-owner" class="invite-owner">
                <input name="email" type="email" placeholder="Owner's email" aria-label="Owner's email for ${esc(shop.name)}" required>
                <button class="secondary" type="submit">Invite owner</button></form>`
            : ""
        }</td>
        ${features.whatsapp ? `<td>${connection ? `+${esc(connection.display_number ?? connection.phone_number_id)}` : '<span class="muted">not connected</span>'}</td>` : ""}
        <td>${instagram ? `@${esc(instagram.username ?? instagram.ig_user_id)}${instagram.health === "red" ? ' <span class="muted">(disconnected)</span>' : ""}` : '<span class="muted">not connected</span>'}</td>
        <td><form method="post" action="/super/shops/${shop.id}/open"><button type="submit">Open</button></form></td>
      </tr>`;
    })
    .join("");
  const auditRows = audit
    .map((a) => `<tr><td>${esc(new Date(a.at).toLocaleString("en-GB", { timeZone: "Europe/London" }))}</td><td>${esc(a.action)}</td><td>${a.shop_id ? `#${a.shop_id}` : ""}</td><td>${a.user_id ? `user ${a.user_id}` : ""}</td><td>${esc(a.detail ?? "")}</td></tr>`)
    .join("");
  return page(
    `${PRODUCT} – all shops`,
    `<header class="top"><div class="wrap">
      ${brand("Super-admin")}
      <nav class="tabs"><a href="/super" aria-current="page">All shops</a><a href="/account">Account</a>
        <form method="post" action="/logout" style="margin:0"><button class="secondary" type="submit">Sign out</button></form></nav>
    </div></header>
    <main class="wrap">
      <h1>All shops</h1>
      ${notice(error)}${notice(message, "ok")}
      <div class="card">
        <h2>Invite a florist</h2>
        ${termsReady ? "" : `<div class="notice err">Set TERMS_VERSION before inviting anyone: owners must accept the terms, privacy notice and data processing agreement.</div>`}
        <form method="post" action="/super/invite">
          <label for="shopName">Shop name</label>
          <input id="shopName" name="shopName" type="text" maxlength="60" value="${esc(form.shopName ?? "")}" required>
          <label for="email">Owner's email address</label>
          <input id="email" name="email" type="email" value="${esc(form.email ?? "")}" required>
          <p><button type="submit"${termsReady ? "" : " disabled"}>Send invitation</button></p>
        </form>
      </div>
      <div class="card" style="overflow-x:auto">
        <table class="shops"><thead><tr><th>Shop</th><th>Stage</th><th>Owner</th>${features.whatsapp ? "<th>WhatsApp</th>" : ""}<th>Instagram</th><th></th></tr></thead>
        <tbody>${rows || '<tr><td colspan="6" class="muted">No shops yet.</td></tr>'}</tbody></table>
      </div>
      ${reviewLinksCard({ shops, reviewLinks, newReviewLink, now })}
      <div class="card" style="overflow-x:auto">
        <h2>Recent activity</h2>
        <table class="shops"><thead><tr><th>When</th><th>What</th><th>Shop</th><th>Who</th><th>Detail</th></tr></thead>
        <tbody>${auditRows || '<tr><td colspan="5" class="muted">Nothing yet.</td></tr>'}</tbody></table>
      </div>
    </main>${footer()}`
  );
}

// --- Routes ---

const ACCOUNT_PATHS = /^\/(login(\/verify)?|invite|logout|review(\/[A-Za-z0-9_-]{1,100})?|account(\/.*)?|super(\/.*)?)$/;

// ctx: { auth, database, secure(req), clientIp(req) }. Returns true if it handled the request.
export async function handleAccount({ req, res, url, readBody, ctx }) {
  const p = url.pathname;
  if (!ACCOUNT_PATHS.test(p)) return false;
  const { auth, database } = ctx;
  const secure = ctx.secure(req);
  const form = async () => new URLSearchParams((await readBody(req)).toString("utf8"));
  const signedInCookie = (signed) => ({ "Set-Cookie": sessionCookie(signed.sessionId, signed.expiresAt, secure) });

  // Ask for a sign-in link.
  if (p === "/login") {
    if (req.method === "POST") {
      const data = await form();
      const email = String(data.get("email") ?? "").trim();
      const result = await auth.requestSignIn(email, ctx.clientIp(req));
      if (!result.ok) {
        const error = result.reason === "too_many" ? "Too many sign-in links asked for. Please wait a while and try again." : "Enter a valid email address.";
        sendHtml(res, result.reason === "too_many" ? 429 : 400, renderSignIn({ error, email }));
      } else {
        sendHtml(res, 200, renderCheckEmail(email, { again: data.get("again") === "1" }));
      }
      return true;
    }
    sendHtml(res, 200, renderSignIn());
    return true;
  }

  // The link from the email.
  if (p === "/login/verify") {
    if (req.method === "POST") {
      const signed = auth.useSignInLink(String((await form()).get("token") ?? ""));
      if (!signed) {
        sendHtml(res, 410, renderLinkExpired());
        return true;
      }
      redirect(res, signed.user.role === "super_admin" ? "/super" : "/admin", signedInCookie(signed));
      return true;
    }
    const token = url.searchParams.get("token") ?? "";
    if (!auth.checkSignInLink(token)) {
      sendHtml(res, 410, renderLinkExpired());
      return true;
    }
    sendHtml(res, 200, renderLinkButton({ action: "/login/verify", token, heading: `Sign in to ${PRODUCT}`, button: "Sign in" }));
    return true;
  }

  // An invitation.
  if (p === "/invite") {
    if (req.method === "POST") {
      const data = await form();
      const token = String(data.get("token") ?? "");
      const found = auth.checkInviteLink(token);
      if (!found) {
        sendHtml(res, 410, renderLinkExpired("invitation"));
        return true;
      }
      const name = String(data.get("name") ?? "");
      const result = auth.acceptInvite(token, { name, acceptedTerms: data.get("accept") === "yes" });
      if (result.error) {
        sendHtml(res, 400, renderInvite({ token, shopName: found.shop.name, email: found.invite.email, error: result.error, name }));
        return true;
      }
      redirect(res, "/admin/details", signedInCookie(result));
      return true;
    }
    const token = url.searchParams.get("token") ?? "";
    const found = auth.checkInviteLink(token);
    if (!found) {
      sendHtml(res, 410, renderLinkExpired("invitation"));
      return true;
    }
    sendHtml(res, 200, renderInvite({ token, shopName: found.shop.name, email: found.invite.email }));
    return true;
  }

  // A reviewer link (Meta's App Review). Like the emailed links, it's only used when the button is
  // pressed, so link checkers don't start sessions.
  if (p === "/review" || p.startsWith("/review/")) {
    const token = req.method === "POST" ? String((await form()).get("token") ?? "") : p.slice("/review/".length);
    const checked = token ? auth.checkReviewLink(token, ctx.clientIp(req)) : "expired";
    if (checked === "too_many") {
      sendHtml(res, 429, card("try later", `<h1 style="font-size:24px">Too many tries</h1><p>Please wait a while and try again.</p>`));
      return true;
    }
    if (checked !== "ok") {
      sendHtml(res, 410, renderLinkExpired("reviewer link"));
      return true;
    }
    if (req.method === "POST") {
      const signed = auth.useReviewLink(token, ctx.clientIp(req));
      if (!signed) sendHtml(res, 410, renderLinkExpired("reviewer link"));
      else redirect(res, "/admin", signedInCookie(signed));
      return true;
    }
    sendHtml(res, 200, renderLinkButton({ action: "/review", token, heading: `Sign in to ${PRODUCT} for App Review`, button: "Sign in" }));
    return true;
  }

  if (p === "/logout") {
    if (req.method !== "POST") {
      redirect(res, "/login");
      return true;
    }
    auth.endSession(readCookie(req, SESSION_COOKIE));
    redirect(res, "/login", { "Set-Cookie": clearedCookie(secure) });
    return true;
  }

  // Everything below needs a session.
  const allow = { "/account/code": "code", "/account/authenticator": "setup", "/account/terms": "terms" }[p] ?? null;
  const signedIn = requireAccount({ req, res, url, auth, secure, allow });
  if (!signedIn) return true;
  const { session, sessionId } = signedIn;
  const { user } = session;
  const home = user.role === "super_admin" ? "/super" : "/admin";

  if (p === "/account/code") {
    if (auth.secondFactorNeeded(session) !== "code") {
      redirect(res, home);
      return true;
    }
    if (req.method === "POST") {
      const result = auth.checkSecondFactor(sessionId, (await form()).get("code"));
      if (result === "ok") {
        redirect(res, home);
        return true;
      }
      const error = result === "too_many" ? "Too many wrong codes. Wait 10 minutes and try again." : "That code isn't right. Try the newest one.";
      sendHtml(res, result === "too_many" ? 429 : 400, renderCode({ error }));
      return true;
    }
    sendHtml(res, 200, renderCode());
    return true;
  }

  if (p === "/account/authenticator") {
    // A reviewer's authenticator would lock the other reviewers out.
    if (user.totp_enabled_at || isReviewer(user)) {
      redirect(res, "/account");
      return true;
    }
    const required = user.role === "super_admin";
    if (req.method === "POST") {
      const result = auth.confirmTotpSetup(sessionId, (await form()).get("code"));
      if (result === "ok") {
        redirect(res, required ? "/super" : "/account?notice=authenticator");
        return true;
      }
      // A fresh key each time the page is shown, so show a new one with the error.
      const setup = auth.startTotpSetup(user.id);
      const error = result === "too_many" ? "Too many wrong codes. Wait 10 minutes and try again." : "That code isn't right. Add the new key below and try again.";
      sendHtml(res, 400, renderSetup({ ...setup, required, error }));
      return true;
    }
    sendHtml(res, 200, renderSetup({ ...auth.startTotpSetup(user.id), required }));
    return true;
  }

  if (p === "/account/terms") {
    if (!auth.needsTerms(user)) {
      redirect(res, home);
      return true;
    }
    if (req.method === "POST") {
      if ((await form()).get("accept") !== "yes") {
        sendHtml(res, 400, renderTerms({ error: "Please tick the box to continue." }));
        return true;
      }
      auth.acceptTerms(user.id);
      redirect(res, home);
      return true;
    }
    sendHtml(res, 200, renderTerms());
    return true;
  }

  if (p === "/account") {
    const message = url.searchParams.get("notice") === "authenticator" ? "Your authenticator app is on." : null;
    sendHtml(res, 200, renderAccount({ user, notice: message }));
    return true;
  }

  if (p === "/account/sign-out-everywhere" && req.method === "POST") {
    auth.endAllSessions(user.id);
    redirect(res, "/login", { "Set-Cookie": clearedCookie(secure) });
    return true;
  }

  // --- The super-admin's pages ---
  if (p.startsWith("/super")) {
    if (user.role !== "super_admin") {
      sendHtml(res, 403, card("not allowed", `<p>This page is for the ${PRODUCT} team.</p><p><a href="/admin">Back</a></p>`));
      return true;
    }
    const show = (status, extra = {}) =>
      sendHtml(
        res,
        status,
        renderSuper({
          shops: database.listShops().map((shop) => ({
            shop,
            owner: database.usersForShop(shop.id).find((u) => u.role === "owner") ?? null,
            connection: database.activeConnection(shop.id),
            instagram: database.activeInstagram(shop.id),
            invites: database.invitesForShop(shop.id),
          })),
          termsReady: Boolean(auth.termsVersion),
          audit: database.auditLog(25),
          reviewLinks: database.listReviewLinks(20),
          now: new Date(),
          ...extra,
        })
      );

    if (p === "/super" && req.method === "GET") {
      const notices = { invited: "Invitation sent.", resent: "Invitation sent again.", revoked: "Invitation revoked.", not_emailed: "The invitation was created, but the email couldn't be sent. Try Resend.", review_link_revoked: "Reviewer link revoked, and its sessions ended." };
      show(200, { message: notices[url.searchParams.get("notice")] ?? null });
      return true;
    }

    if (p === "/super/invite" && req.method === "POST") {
      const data = await form();
      const shopName = String(data.get("shopName") ?? "");
      const email = String(data.get("email") ?? "");
      try {
        const { emailed } = await auth.invite({ shopName, email, createdBy: user.id });
        redirect(res, `/super?notice=${emailed ? "invited" : "not_emailed"}`);
      } catch (err) {
        show(400, { error: err.message, form: { shopName, email } });
      }
      return true;
    }

    const inviteAction = p.match(/^\/super\/invites\/(\d+)\/(resend|revoke)$/);
    if (inviteAction && req.method === "POST") {
      const id = Number(inviteAction[1]);
      if (inviteAction[2] === "resend") {
        const sent = await auth.resendInvite(id, user.id);
        if (sent) redirect(res, "/super?notice=resent");
        else show(400, { error: "That invitation can't be resent: it's been accepted or revoked, or the email failed." });
      } else {
        auth.revokeInvite(id, user.id);
        redirect(res, "/super?notice=revoked");
      }
      return true;
    }

    // The new link is shown on this page once, never in a redirect's address.
    if (p === "/super/review-links" && req.method === "POST") {
      const data = await form();
      try {
        const created = auth.createReviewLink({ shopId: data.get("shopId"), days: data.get("days") || REVIEW_LINK_DAYS, createdBy: user.id });
        show(200, { newReviewLink: created });
      } catch (err) {
        show(400, { error: err.message });
      }
      return true;
    }

    const reviewRevoke = p.match(/^\/super\/review-links\/(\d+)\/revoke$/);
    if (reviewRevoke && req.method === "POST") {
      auth.revokeReviewLink(Number(reviewRevoke[1]), user.id);
      redirect(res, "/super?notice=review_link_revoked");
      return true;
    }

    const ownerInvite = p.match(/^\/super\/shops\/(\d+)\/invite-owner$/);
    if (ownerInvite && req.method === "POST") {
      try {
        const { emailed } = await auth.inviteOwner({ shopId: Number(ownerInvite[1]), email: String((await form()).get("email") ?? ""), createdBy: user.id });
        redirect(res, `/super?notice=${emailed ? "invited" : "not_emailed"}`);
      } catch (err) {
        show(400, { error: err.message });
      }
      return true;
    }

    const openShop = p.match(/^\/super\/shops\/(\d+)\/open$/);
    if (openShop && req.method === "POST") {
      if (auth.openShopAsAdmin(sessionId, Number(openShop[1]))) redirect(res, "/admin");
      else show(400, { error: "That shop couldn't be opened." });
      return true;
    }

    if (p === "/super/close" && req.method === "POST") {
      auth.closeShopAsAdmin(sessionId);
      redirect(res, "/super");
      return true;
    }
  }

  sendHtml(res, 404, card("not found", `<p>Not found. <a href="${home}">Back</a></p>`));
  return true;
}
