// Connecting a shop's Instagram account with Meta's Unified Login (the Instagram PRD's BI1 and BI5).
// The owner is sent to Meta's login (Instagram or Facebook; they choose their business portfolio and
// Instagram account) and comes back to /connect/instagram/callback, where the code becomes the
// client's token (stored encrypted; it belongs to their business portfolio), the account is looked up
// and Stem Chat is subscribed to its messages. It takes a few seconds, so it happens in the callback.
//
//   GET  /api/instagram/connect          the Connect Instagram button: off to Instagram's login page
//   GET  /connect/instagram/callback     back from Instagram: link the account, then the Channels page
//   POST /api/instagram/disconnect       the owner (or super-admin) disconnects Instagram
//   POST /instagram/deauthorize          Meta: someone removed Stem Chat (signed with the Meta app secret)
//   POST /instagram/data-deletion        Meta: someone asked for their data to be deleted
//   GET  /instagram/deletion?code=...    the status page Meta links people to after a deletion request

import crypto from "node:crypto";
import { POST_PERMISSIONS } from "./instagram.js";
import { encryptToken, decryptToken } from "./tokens.js";

const STATE_MINUTES = 15;
const WARN_BEFORE_DAYS = 7;
const DAY = 24 * 60 * 60 * 1000;

const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");
const tokenContext = (shopId) => `instagram:${shopId}`;

// What the Channels page says after coming back from Instagram (?instagram=...).
export const INSTAGRAM_OUTCOMES = {
  connected: { ok: true, text: "Instagram is connected. Send the shop a message from your own Instagram to try it." },
  disconnected: { ok: true, text: "Instagram is disconnected. Your inbox is kept." },
  cancelled: { ok: true, text: "No problem, you can connect Instagram any time." },
  expired: { ok: false, text: "That took too long. Please press Connect Instagram again." },
  failed: { ok: false, text: "Instagram couldn't finish connecting. Please try again; we've told the Stem Chat team." },
  taken: { ok: false, text: "This Instagram account is already connected to another Stem Chat shop. We've told David and he'll be in touch." },
  no_account: {
    ok: false,
    text: "Meta didn't share an Instagram professional account. The shop's Instagram must be a professional account (in the Instagram app: Settings → Account type and tools → Switch to professional account → Business; it's free) in a business portfolio you manage. Then connect again and choose it.",
  },
  not_configured: { ok: false, text: "Connecting Instagram isn't set up on this server yet." },
  owners_only: { ok: false, text: "Only the shop's owner can connect Instagram." },
};

// --- Can Stem Chat see the account's DMs? ---

// Under the wrong business portfolio, Meta lets the token send, but lists no conversations, so no DMs
// ever reach Stem Chat (the Instagram PRD's open question 12). Checked straight after connecting and on
// start-up; the fallback that fetches messages (instagram-poll.js) clears it once it sees conversations.
// Saved in the shop's kv as { kind, at }, kind "no_conversations" or "access_off" (the owner has turned
// off "Allow access to messages" in the Instagram app). The Channels card shows it.
export const MESSAGES_PROBLEM_KEY = "instagram_messages_problem";
export const ACCESS_OFF = /disabled access to Instagram Direct/i;

export function messagesProblem(store) {
  try {
    return JSON.parse(store.getKv(MESSAGES_PROBLEM_KEY) ?? "null");
  } catch {
    return null;
  }
}

export function setMessagesProblem(store, kind, at = new Date()) {
  const current = messagesProblem(store);
  if (!kind) {
    if (current) store.setKv(MESSAGES_PROBLEM_KEY, null);
    return;
  }
  if (current?.kind !== kind) store.setKv(MESSAGES_PROBLEM_KEY, JSON.stringify({ kind, at: at.toISOString() }));
}

// Asks Meta for the account's conversations. Returns the problem's kind, or null if Stem Chat can see
// them (or Meta's answer doesn't say either way, e.g. it was busy: nothing is changed then).
export async function checkMessagesVisible({ database, client, shopId, igUserId, token, now = () => new Date() }) {
  if (!client.conversations) return null;
  const store = database.forShop(shopId);
  const reply = await client.conversations(igUserId, token).catch((err) => ({ ok: false, error: err.message }));
  let kind = null;
  if (reply.ok) kind = (reply.data?.data ?? []).length ? null : "no_conversations";
  else if (ACCESS_OFF.test(reply.error ?? "")) kind = "access_off";
  else return null;
  setMessagesProblem(store, kind, now());
  return kind;
}

// Meta's signed_request (deauthorize and data deletion): "<signature>.<payload>", both base64url,
// signed with the Meta app secret. Returns the payload, or null if the signature is wrong.
export function parseSignedRequest(signedRequest, appSecret) {
  const [signature, payload] = String(signedRequest ?? "").split(".");
  if (!signature || !payload || !appSecret) return null;
  const expected = crypto.createHmac("sha256", appSecret).update(payload).digest("base64url");
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

// ctx: { database, keys, client (createInstagramClient or createInstagramLoginClient), appSecret (the Meta
// app's), instagramAppSecret (Instagram Login's, if used), publicUrl,
// alert(kind, shopId, detail), onChanged(shopId), now() }. signedIn: { session, shopId, isOwner, superAdmin } for the routes that
// need someone signed in, or null. Returns true if it handled the request.
export async function handleInstagramConnect({ req, res, url, readBody, signedIn, ctx }) {
  const p = url.pathname;
  const isOurs =
    p === "/api/instagram/connect" || p === "/api/instagram/disconnect" || p === "/connect/instagram/callback" || p.startsWith("/instagram/");
  if (!isOurs) return false;

  const { database, client } = ctx;
  const now = () => ctx.now?.() ?? new Date();
  const redirect = (location) => {
    res.writeHead(303, { Location: location, "Cache-Control": "no-store" });
    res.end();
    return true;
  };
  const back = (outcome) => redirect(`/admin/connect?instagram=${outcome}`);
  const json = (status, body) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
    return true;
  };
  const text = (status, body) => {
    res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(body);
    return true;
  };
  const redirectUri = `${String(ctx.publicUrl ?? "").replace(/\/$/, "")}/connect/instagram/callback`;
  const configured = Boolean(client?.configured && ctx.keys && ctx.publicUrl);

  // --- Meta's callbacks: no one signed in, checked by the signed request instead ---

  if (p === "/instagram/deletion" && req.method === "GET") {
    const code = String(url.searchParams.get("code") ?? "").replace(/[^a-f0-9]/g, "").slice(0, 32);
    return text(200, `Stem Chat received your data deletion request${code ? ` (${code})` : ""}. Your Instagram messages and details are deleted from Stem Chat within 30 days.`);
  }
  if ((p === "/instagram/deauthorize" || p === "/instagram/data-deletion") && req.method === "POST") {
    const form = new URLSearchParams((await readBody(req)).toString("utf8"));
    // Signed with the Meta app's secret, or with Instagram Login the Instagram app's.
    const payload = [ctx.appSecret, ctx.instagramAppSecret].filter(Boolean).map((secret) => parseSignedRequest(form.get("signed_request"), secret)).find(Boolean);
    if (!payload?.user_id) return text(400, "Bad signed request");
    const connection = database.instagramForAccount(String(payload.user_id));
    if (p === "/instagram/deauthorize") {
      if (connection) {
        database.transaction(() => {
          database.disconnectInstagram(connection.shop_id, now());
          database.audit({ shopId: connection.shop_id, action: "instagram_disconnected", detail: "removed in Instagram", at: now() });
          database.shopEvent(connection.shop_id, "instagram_disconnected", now());
        });
        ctx.onChanged?.(connection.shop_id);
        ctx.alert?.("instagram_deauthorized", connection.shop_id, `@${connection.username ?? payload.user_id} removed Stem Chat`);
      } else {
        // With Unified Login this is usually the person's Facebook ID, not an Instagram account.
        ctx.alert?.("instagram_deauthorized", null, `Meta user ${payload.user_id} removed Stem Chat; check which shop`);
      }
      return text(200, "OK");
    }
    const code = crypto.randomBytes(8).toString("hex");
    database.audit({ shopId: connection?.shop_id ?? null, action: "instagram_data_deletion_requested", detail: `user ${payload.user_id}, code ${code}`, at: now() });
    ctx.alert?.("instagram_data_deletion", connection?.shop_id ?? null, `Instagram user ${payload.user_id} asked for their data to be deleted (code ${code})`);
    return json(200, { url: `${String(ctx.publicUrl ?? "").replace(/\/$/, "")}/instagram/deletion?code=${code}`, confirmation_code: code });
  }
  if (p.startsWith("/instagram/")) return text(404, "Not found");

  // --- The shop's own pages: someone must be signed in ---

  if (!signedIn) return text(401, "Sign in first");
  const { shopId } = signedIn;
  const store = database.forShop(shopId);

  if (p === "/api/instagram/connect" && req.method === "GET") {
    if (!signedIn.isOwner) return back("owners_only");
    if (!configured) return back("not_configured");
    const state = crypto.randomBytes(24).toString("base64url");
    store.setKv("instagram_state", JSON.stringify({ hash: sha256(state), at: now().toISOString(), userId: signedIn.session.user.id }));
    database.shopEvent(shopId, "instagram_connect_started", now());
    return redirect(client.authorizeUrl({ redirectUri, state }));
  }

  if (p === "/connect/instagram/callback" && req.method === "GET") {
    if (!signedIn.isOwner) return back("owners_only");
    if (url.searchParams.get("error")) {
      store.setKv("instagram_state", null);
      return back(url.searchParams.get("error") === "access_denied" ? "cancelled" : "failed");
    }
    // The state must be the one we just made for this owner, and is used once.
    let saved = null;
    try {
      saved = JSON.parse(store.getKv("instagram_state") ?? "null");
    } catch {
      saved = null;
    }
    store.setKv("instagram_state", null);
    const state = String(url.searchParams.get("state") ?? "");
    const fresh = saved && now() - new Date(saved.at) < STATE_MINUTES * 60 * 1000;
    if (!saved || !state || sha256(state) !== saved.hash || saved.userId !== signedIn.session.user.id) return back("expired");
    if (!fresh) return back("expired");
    const code = String(url.searchParams.get("code") ?? "").replace(/#_$/, "");
    if (!code) return back("failed");

    const fail = (step, reply) => {
      const detail = `${step}: ${reply?.error ?? "no reply"}${reply?.requestId ? ` [trace ${reply.requestId}]` : ""}`;
      database.audit({ shopId, action: "instagram_connect_failed", detail, at: now() });
      database.shopEvent(shopId, "instagram_connect_failed", now());
      ctx.alert?.("instagram_connect_failed", shopId, detail);
      return back("failed");
    };

    const exchanged = await client.exchangeCode(code, redirectUri);
    if (!exchanged.ok || !exchanged.data?.access_token) return fail("exchange_code", exchanged);
    const token = exchanged.data.access_token;
    // The configuration decides whether the token expires; Meta may not say.
    const expiresAt = Number(exchanged.data.expires_in) > 0 ? new Date(now().getTime() + Number(exchanged.data.expires_in) * 1000) : null;

    const accounts = await client.accounts(token);
    if (!accounts.ok) return fail("find_account", accounts);
    const shared = accounts.data.data ?? [];
    if (!shared.length) return back("no_account");
    if (shared.length > 1) console.warn(`Shop ${shopId} shared ${shared.length} Instagram accounts; using @${shared[0].username ?? shared[0].id}`);
    const igUserId = String(shared[0].id);
    const details = await client.account(igUserId, token);
    const info = { username: shared[0].username ?? null, ...(details.ok ? details.data : {}) };
    const business = await client.business(token);
    const clientBusinessId = business.ok ? (business.data.client_business_id ?? null) : null;

    const elsewhere = database.instagramForAccount(igUserId);
    if (elsewhere && elsewhere.shop_id !== shopId) {
      database.audit({ shopId, action: "instagram_connect_failed", detail: `account ${igUserId} is active for shop ${elsewhere.shop_id}`, at: now() });
      ctx.alert?.("instagram_account_taken", shopId, `@${info.username ?? igUserId} is already connected to shop ${elsewhere.shop_id}`);
      return back("taken");
    }

    const subscribed = await client.subscribe(igUserId, token);
    if (!subscribed.ok) return fail("subscribe_app", subscribed);

    database.transaction(() => {
      database.disconnectInstagram(shopId, now()); // reconnecting replaces the old connection
      database.saveInstagramConnection({
        shopId,
        igUserId,
        username: info.username ?? null,
        name: info.name ?? null,
        profilePictureUrl: info.profile_picture_url ?? null,
        ...encryptToken(token, ctx.keys, tokenContext(shopId)),
        tokenExpiresAt: expiresAt,
        clientBusinessId,
        at: now(),
      });
      database.audit({ shopId, action: "instagram_connected", detail: `@${info.username ?? igUserId}${clientBusinessId ? ` (business ${clientBusinessId})` : ""}`, at: now() });
      database.shopEvent(shopId, "instagram_connect_finished", now());
    });
    // Instagram Login says what was granted in its answer; Unified Login's token is asked about.
    if (Array.isArray(exchanged.data.permissions)) database.setInstagramPermissions(shopId, exchanged.data.permissions);
    else await savePermissions(database, client, shopId, token);
    const hidden = await checkMessagesVisible({ database, client, shopId, igUserId, token, now });
    ctx.onChanged?.(shopId);
    ctx.alert?.("instagram_connected", shopId, `@${info.username ?? igUserId} connected`);
    if (hidden) ctx.alert?.("instagram_messages_hidden", shopId, `@${info.username ?? igUserId}: ${hidden === "access_off" ? "message access is off" : "Meta lists no conversations"} (business ${clientBusinessId ?? "unknown"})`);
    return back("connected");
  }

  if (p === "/api/instagram/disconnect" && req.method === "POST") {
    if (!signedIn.isOwner && !signedIn.superAdmin) return back("owners_only");
    const connection = database.activeInstagram(shopId);
    if (connection?.token_encrypted && ctx.keys && client) {
      try {
        const token = decryptToken({ tokenEncrypted: connection.token_encrypted, keyId: connection.key_id }, ctx.keys, tokenContext(shopId));
        const reply = await client.unsubscribe(connection.ig_user_id, token);
        if (!reply.ok) console.warn(`Couldn't unsubscribe from Instagram for shop ${shopId}: ${reply.error}`);
      } catch (err) {
        console.warn(`Couldn't unsubscribe from Instagram for shop ${shopId}: ${err.message}`);
      }
    }
    database.transaction(() => {
      setMessagesProblem(database.forShop(shopId), null);
      database.disconnectInstagram(shopId, now());
      database.audit({ shopId, action: "instagram_disconnected", detail: signedIn.superAdmin ? "by the super-admin" : "by the owner", at: now() });
      database.shopEvent(shopId, "instagram_disconnected", now());
    });
    ctx.onChanged?.(shopId);
    return back("disconnected");
  }

  return text(405, "Method not allowed");
}

// Once a day: Unified Login tokens belong to the client's business portfolio and aren't refreshed
// (Instagram Login's are: refreshInstagramTokens). If a token expires, warn David in the last week, and turn the channel red once
// one has expired, so the owner sees Reconnect Instagram.
export function checkInstagramTokens({ database, alert = () => {}, onChanged = () => {}, now = () => new Date() }) {
  let expiring = 0;
  let expired = 0;
  for (const c of database.activeInstagrams()) {
    if (c.health === "red" || !c.token_expires_at) continue;
    const left = new Date(c.token_expires_at) - now();
    if (left <= 0) {
      database.setInstagramProblem(c.shop_id, { health: "red", problem: "TOKEN_EXPIRED", at: now() });
      database.shopEvent(c.shop_id, "instagram_token_expired", now());
      onChanged(c.shop_id);
      alert("instagram_token_expired", c.shop_id, `@${c.username ?? c.ig_user_id}'s access has expired: the owner must reconnect`);
      expired++;
    } else if (left <= WARN_BEFORE_DAYS * DAY) {
      alert("instagram_token_expiring", c.shop_id, `@${c.username ?? c.ig_user_id}'s access expires ${new Date(c.token_expires_at).toISOString().slice(0, 10)}`);
      expiring++;
    }
  }
  return { expiring, expired };
}

// Once a day, with Instagram Login (whose client can refreshToken): its long-lived tokens last 60 days,
// so each is refreshed once it has less than REFRESH_WITHIN left (Meta only refreshes a token at least a
// day old that hasn't expired). A failed refresh is logged; checkInstagramTokens warns David as it runs out.
export const REFRESH_WITHIN = 30 * DAY;
export async function refreshInstagramTokens({ database, keys, client, onChanged = () => {}, now = () => new Date() }) {
  let refreshed = 0;
  let failed = 0;
  if (!keys || !client?.refreshToken) return { refreshed, failed };
  for (const c of database.activeInstagrams()) {
    if (c.health === "red" || !c.token_encrypted || !c.token_expires_at) continue;
    const left = new Date(c.token_expires_at) - now();
    if (left <= 0 || left > REFRESH_WITHIN) continue;
    let reply;
    try {
      const token = decryptToken({ tokenEncrypted: c.token_encrypted, keyId: c.key_id }, keys, tokenContext(c.shop_id));
      reply = await client.refreshToken(token);
    } catch (err) {
      reply = { ok: false, error: err.message };
    }
    if (!reply.ok || !reply.data?.access_token) {
      failed++;
      console.warn(`Instagram: couldn't refresh @${c.username ?? c.ig_user_id}'s token (shop ${c.shop_id}): ${reply.error ?? "no token returned"}`);
      continue;
    }
    const seconds = Number(reply.data.expires_in);
    database.setInstagramToken(c.shop_id, {
      ...encryptToken(reply.data.access_token, keys, tokenContext(c.shop_id)),
      expiresAt: seconds > 0 ? new Date(now().getTime() + seconds * 1000) : null,
      at: now(),
    });
    onChanged(c.shop_id);
    refreshed++;
    console.log(`Instagram: refreshed @${c.username ?? c.ig_user_id}'s token (shop ${c.shop_id})`);
  }
  return { refreshed, failed };
}

// On start-up: subscribe every connected Instagram account to Stem Chat's message webhooks again, on the
// current API version. It's harmless to repeat, and puts right a subscription made on an older version
// or lost on Meta's side. A refusal is logged and David is told; the connection is left as it is.
export async function resubscribeInstagram({ database, keys, client, alert = () => {}, onChanged = () => {} }) {
  let subscribed = 0;
  let failed = 0;
  if (!keys || !client?.configured) return { subscribed, failed };
  for (const c of database.activeInstagrams()) {
    if (c.health === "red" || !c.token_encrypted) continue;
    let reply;
    try {
      const token = decryptToken({ tokenEncrypted: c.token_encrypted, keyId: c.key_id }, keys, tokenContext(c.shop_id));
      reply = await client.subscribe(c.ig_user_id, token);
    } catch (err) {
      reply = { ok: false, error: err.message };
    }
    if (reply.ok) {
      subscribed++;
      try {
        const token = decryptToken({ tokenEncrypted: c.token_encrypted, keyId: c.key_id }, keys, tokenContext(c.shop_id));
        const granted = await savePermissions(database, client, c.shop_id, token);
        const hidden = await checkMessagesVisible({ database, client, shopId: c.shop_id, igUserId: c.ig_user_id, token });
        if (hidden) console.warn(`Instagram: Stem Chat can't see @${c.username ?? c.ig_user_id}'s DMs (shop ${c.shop_id}): ${hidden === "access_off" ? "message access is off in the Instagram app" : "Meta lists no conversations; reconnect under the right business portfolio"}`);
        const missing = granted ? POST_PERMISSIONS.filter((p) => !granted.includes(p)) : [];
        if (missing.length) console.warn(`Instagram: @${c.username ?? c.ig_user_id} (shop ${c.shop_id}) hasn't granted ${missing.join(", ")}: reconnect for comment keywords`);
        onChanged(c.shop_id);
      } catch (err) {
        console.warn(`Instagram: couldn't check @${c.username ?? c.ig_user_id}'s permissions: ${err.message}`);
      }
      console.log(`Instagram: subscribed @${c.username ?? c.ig_user_id} (shop ${c.shop_id}) to message webhooks${reply.withoutComments ? " (not comments: reconnect to allow comment keywords)" : ""}`);
    } else {
      failed++;
      console.warn(`Instagram: couldn't subscribe @${c.username ?? c.ig_user_id} (shop ${c.shop_id}): ${reply.error}`);
      alert("instagram_subscribe_failed", c.shop_id, `@${c.username ?? c.ig_user_id}: ${reply.error}`);
    }
  }
  return { subscribed, failed };
}

// Asks Meta what the token was granted and keeps it on the connection, so the Posts tab knows whether
// comment keywords can work. Returns the list, or null if Meta wouldn't say (the old value is kept).
async function savePermissions(database, client, shopId, token) {
  if (!client.permissions) return null;
  const reply = await client.permissions(token).catch(() => ({ ok: false }));
  const scopes = reply.ok ? reply.data?.data?.scopes : null;
  if (!Array.isArray(scopes)) return null;
  database.setInstagramPermissions(shopId, scopes);
  return scopes;
}
