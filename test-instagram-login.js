// Offline tests for connecting with Instagram Login instead of Unified Login (instagram-login.js,
// INSTAGRAM_LOGIN=instagram): the requests on graph.instagram.com, connecting a shop, refreshing its
// 60-day token, and accepting what the Instagram app's secret signs. Run: npm test

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { INSTAGRAM_LOGIN_SCOPES, createInstagramLoginClient, unifiedScope } from "./instagram-login.js";
import { checkInstagramTokens, handleInstagramConnect, refreshInstagramTokens } from "./instagram-connect.js";
import { checkInstagram } from "./instagram-check.js";
import { openDatabase } from "./store.js";
import { decryptToken, encryptToken, newTokenKey, parseTokenKeys } from "./tokens.js";
import { handleWebhook } from "./webhook.js";

const keys = parseTokenKeys(`k1:${newTokenKey()}`);
const IG_ACCOUNT = "17841400000000001";
const APP_SECRET = "meta-app-secret";
const IG_APP_SECRET = "instagram-app-secret";
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-11-25T12:00:00Z");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

// A fake Meta: answers by URL (host and path, without the version), and records every request.
function fakeMeta(answers = {}) {
  const requests = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const key = `${init.method ?? "GET"} ${u.host}${u.pathname.replace(/^\/v[\d.]+/, "")}`;
    requests.push({ key, url: String(url), init });
    const answer = answers[key] ?? { success: true };
    const status = answer.error || answer.error_message ? 400 : 200;
    return { ok: status === 200, status, headers: new Headers(), json: async () => answer };
  };
  return { fetch, requests };
}

const LOGIN_ANSWERS = {
  "POST api.instagram.com/oauth/access_token": {
    data: [{ access_token: "IGAA-short", user_id: IG_ACCOUNT, permissions: "instagram_business_basic,instagram_business_manage_messages,instagram_business_manage_comments,instagram_business_content_publish" }],
  },
  "GET graph.instagram.com/access_token": { access_token: "IGAA-long", token_type: "bearer", expires_in: 60 * 24 * 60 * 60 },
  "GET graph.instagram.com/me": { user_id: IG_ACCOUNT, id: "app-scoped-1", username: "boulevardflorists", name: "Boulevard Florists" },
  "GET graph.instagram.com/me/conversations": { data: [{ id: "c1", updated_time: "2026-11-25T11:00:00+0000" }] },
};

await test("Instagram Login: Instagram's own login page, the code swapped for a 60-day token, and calls on graph.instagram.com", async () => {
  const meta = fakeMeta(LOGIN_ANSWERS);
  const client = createInstagramLoginClient({ appId: "ig-app", appSecret: IG_APP_SECRET, graphVersion: "v27.0", fetch: meta.fetch });
  assert.equal(client.configured, true);
  assert.equal(createInstagramLoginClient({ appId: "ig-app" }).configured, false, "needs the Instagram app secret");

  const link = new URL(client.authorizeUrl({ redirectUri: "https://app.example/connect/instagram/callback", state: "st" }));
  assert.equal(`${link.origin}${link.pathname}`, "https://www.instagram.com/oauth/authorize");
  assert.deepEqual(Object.fromEntries(link.searchParams), {
    enable_fb_login: "0", force_reauth: "true", client_id: "ig-app", redirect_uri: "https://app.example/connect/instagram/callback",
    response_type: "code", scope: INSTAGRAM_LOGIN_SCOPES.join(","), state: "st",
  });

  const exchanged = await client.exchangeCode("abc", "https://app.example/connect/instagram/callback");
  assert.deepEqual(exchanged.data, {
    access_token: "IGAA-long", expires_in: 5184000, user_id: IG_ACCOUNT,
    permissions: ["instagram_basic", "instagram_manage_messages", "instagram_manage_comments", "instagram_content_publish"],
  });
  assert.equal(meta.requests[0].init.method, "POST");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(meta.requests[0].init.body)), {
    client_id: "ig-app", client_secret: IG_APP_SECRET, grant_type: "authorization_code", redirect_uri: "https://app.example/connect/instagram/callback", code: "abc",
  });
  assert.equal(meta.requests[1].url, `https://graph.instagram.com/access_token?grant_type=ig_exchange_token&client_secret=${IG_APP_SECRET}&access_token=IGAA-short`);

  assert.deepEqual((await client.accounts("IGAA-long")).data, { data: [{ id: IG_ACCOUNT, username: "boulevardflorists" }] }, "the professional account ID, not the app-scoped one");
  assert.equal(meta.requests.at(-1).url, "https://graph.instagram.com/v27.0/me?fields=user_id,username");
  await client.subscribe(IG_ACCOUNT, "IGAA-long");
  assert.equal(meta.requests.at(-1).url, "https://graph.instagram.com/v27.0/me/subscribed_apps?subscribed_fields=messages,messaging_postbacks,messaging_seen,messaging_referral,comments");
  assert.equal(meta.requests.at(-1).init.method, "POST");
  await client.send(IG_ACCOUNT, "IGAA-long", { recipient: { id: "1" }, message: { text: "hi" } });
  assert.equal(meta.requests.at(-1).url, `https://graph.instagram.com/v27.0/${IG_ACCOUNT}/messages`);
  assert.equal(meta.requests.at(-1).init.headers.Authorization, "Bearer IGAA-long");
  await client.privateReply(IG_ACCOUNT, "IGAA-long", "comment-1", "Hi!");
  assert.equal(meta.requests.at(-1).url, `https://graph.instagram.com/v27.0/${IG_ACCOUNT}/messages`);
  await client.conversations(IG_ACCOUNT, "IGAA-long");
  assert.equal(meta.requests.at(-1).url, "https://graph.instagram.com/v27.0/me/conversations?platform=instagram&fields=id,updated_time&limit=10");
  await client.refreshToken("IGAA-long");
  assert.equal(meta.requests.at(-1).url, "https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=IGAA-long");
  assert.equal(client.permissions, undefined, "no debug_token for these tokens");
  assert.equal(unifiedScope("instagram_business_manage_messages"), "instagram_manage_messages");
});

await test("Instagram Login: its error shape is read, and a token without comments is still subscribed to messages", async () => {
  const refused = fakeMeta({ "POST api.instagram.com/oauth/access_token": { error_type: "OAuthException", code: 400, error_message: "Invalid redirect_uri" } });
  const client = createInstagramLoginClient({ appId: "ig-app", appSecret: IG_APP_SECRET, fetch: refused.fetch });
  const reply = await client.exchangeCode("abc", "https://wrong.example/cb");
  assert.deepEqual([reply.ok, reply.error], [false, "Invalid redirect_uri (code 400)"]);

  const urls = [];
  const noComments = createInstagramLoginClient({
    appId: "ig-app", appSecret: IG_APP_SECRET,
    fetch: async (url) => {
      urls.push(String(url));
      const refuse = String(url).includes("comments");
      return { ok: !refuse, status: refuse ? 400 : 200, headers: new Headers(), json: async () => (refuse ? { error: { message: "Requires instagram_business_manage_comments permission", code: 200 } } : { success: true }) };
    },
  });
  const subscribed = await noComments.subscribe(IG_ACCOUNT, "t");
  assert.deepEqual([subscribed.ok, subscribed.withoutComments], [true, true]);
  assert.match(urls[1], /subscribed_fields=messages,messaging_postbacks,messaging_seen,messaging_referral$/);
});

function connectHarness(client) {
  const database = openDatabase(":memory:");
  const shopId = database.createShop({ name: "Boulevard Florists", status: "details_done" });
  const userId = database.createUser({ shopId, email: "sally@example.com", name: "Sally", role: "owner" });
  const alerts = [];
  const ctx = {
    database, keys, client, appSecret: APP_SECRET, instagramAppSecret: IG_APP_SECRET, publicUrl: "https://app.example",
    alert: (kind, id, detail) => alerts.push({ kind, id, detail }),
    now: () => NOW,
  };
  const signedIn = { session: { user: { id: userId, role: "owner", shop_id: shopId } }, shopId, isOwner: true, superAdmin: false };
  async function go(method, path, { form = null, as = signedIn } = {}) {
    const res = { status: null, headers: {}, body: null, writeHead(s, h = {}) { this.status = s; this.headers = h; }, end(b) { this.body = b; } };
    await handleInstagramConnect({ req: { method, headers: {} }, res, url: new URL(`https://app.example${path}`), readBody: async () => Buffer.from(form ?? ""), signedIn: as, ctx });
    return res;
  }
  return { database, shopId, alerts, go };
}

await test("connecting with Instagram Login: the account that logged in is linked with its 60-day token and what it was granted", async () => {
  const meta = fakeMeta(LOGIN_ANSWERS);
  const h = connectHarness(createInstagramLoginClient({ appId: "ig-app", appSecret: IG_APP_SECRET, fetch: meta.fetch }));
  const start = await h.go("GET", "/api/instagram/connect");
  assert.match(start.headers.Location, /^https:\/\/www\.instagram\.com\/oauth\/authorize\?/);
  const state = new URL(start.headers.Location).searchParams.get("state");
  const back = await h.go("GET", `/connect/instagram/callback?code=abc%23_&state=${state}`);
  assert.equal(back.headers.Location, "/admin/connect?instagram=connected");

  const c = h.database.activeInstagram(h.shopId);
  assert.deepEqual([c.ig_user_id, c.username, c.name, c.client_business_id], [IG_ACCOUNT, "boulevardflorists", "Boulevard Florists", null]);
  assert.equal(c.token_expires_at, new Date(NOW.getTime() + 60 * DAY).toISOString());
  assert.equal(decryptToken({ tokenEncrypted: c.token_encrypted, keyId: c.key_id }, keys, `instagram:${h.shopId}`), "IGAA-long");
  assert.equal(c.permissions, "instagram_basic,instagram_manage_messages,instagram_manage_comments,instagram_content_publish");
  assert.ok(meta.requests.some((r) => r.key === "POST graph.instagram.com/me/subscribed_apps"), "subscribed to webhooks");
  assert.ok(!h.alerts.some((a) => a.kind === "instagram_messages_hidden"), "its conversations are visible");

  // Removed in Instagram: Meta's request is signed with the Instagram app's secret.
  const body = Buffer.from(JSON.stringify({ user_id: IG_ACCOUNT })).toString("base64url");
  const signed = `${crypto.createHmac("sha256", IG_APP_SECRET).update(body).digest("base64url")}.${body}`;
  assert.equal((await h.go("POST", "/instagram/deauthorize", { form: `signed_request=${encodeURIComponent(signed)}`, as: null })).status, 200);
  assert.equal(h.database.activeInstagram(h.shopId), null);
});

await test("Instagram Login tokens are refreshed once they have less than 30 days left; a refusal leaves the old one", async () => {
  const database = openDatabase(":memory:");
  const shopId = database.createShop({ name: "Boulevard Florists", status: "live" });
  database.saveInstagramConnection({ shopId, igUserId: IG_ACCOUNT, username: "boulevardflorists", ...encryptToken("IGAA-old", keys, `instagram:${shopId}`), tokenExpiresAt: new Date(NOW.getTime() + 40 * DAY) });
  const meta = fakeMeta({ "GET graph.instagram.com/refresh_access_token": { access_token: "IGAA-new", token_type: "bearer", expires_in: 5184000 } });
  const client = createInstagramLoginClient({ appId: "ig-app", appSecret: IG_APP_SECRET, fetch: meta.fetch });
  const changed = [];
  const run = (at) => refreshInstagramTokens({ database, keys, client, onChanged: (id) => changed.push(id), now: () => at });

  assert.deepEqual(await run(NOW), { refreshed: 0, failed: 0 }, "40 days left: not yet");
  const later = new Date(NOW.getTime() + 15 * DAY);
  assert.deepEqual(await run(later), { refreshed: 1, failed: 0 });
  const c = database.activeInstagram(shopId);
  assert.equal(decryptToken({ tokenEncrypted: c.token_encrypted, keyId: c.key_id }, keys, `instagram:${shopId}`), "IGAA-new");
  assert.equal(c.token_expires_at, new Date(later.getTime() + 60 * DAY).toISOString());
  assert.equal(meta.requests.at(-1).url, "https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=IGAA-old");
  assert.deepEqual(changed, [shopId]);
  assert.deepEqual(checkInstagramTokens({ database, now: () => later }), { expiring: 0, expired: 0 });

  const refusing = createInstagramLoginClient({ appId: "ig-app", appSecret: IG_APP_SECRET, fetch: fakeMeta({ "GET graph.instagram.com/refresh_access_token": { error: { message: "Session has expired", code: 190 } } }).fetch });
  const muchLater = new Date(later.getTime() + 45 * DAY);
  assert.deepEqual(await refreshInstagramTokens({ database, keys, client: refusing, now: () => muchLater }), { refreshed: 0, failed: 1 });
  assert.equal(decryptToken({ tokenEncrypted: database.activeInstagram(shopId).token_encrypted, keyId: database.activeInstagram(shopId).key_id }, keys, `instagram:${shopId}`), "IGAA-new");

  const unified = { subscribe: async () => ({ ok: true }) };
  assert.deepEqual(await refreshInstagramTokens({ database, keys, client: unified, now: () => muchLater }), { refreshed: 0, failed: 0 }, "Unified Login tokens aren't refreshed");
});

await test("webhooks signed with the Instagram app's secret are accepted alongside the Meta app's", async () => {
  const call = async (secret, ctxSecret) => {
    const raw = Buffer.from(JSON.stringify({ object: "instagram", entry: [] }));
    const signature = "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex");
    const res = { status: null, writeHead(s) { this.status = s; }, end() {} };
    const ctx = { appSecret: APP_SECRET, instagramAppSecret: ctxSecret };
    await handleWebhook({ req: { method: "POST", headers: { "x-hub-signature-256": signature } }, res, url: new URL("http://x/webhook"), readBody: async () => raw, ctx });
    return res.status;
  };
  assert.equal(await call(APP_SECRET, IG_APP_SECRET), 200);
  assert.equal(await call(IG_APP_SECRET, IG_APP_SECRET), 200);
  assert.equal(await call(IG_APP_SECRET, null), 401, "only when Instagram Login is on");
  assert.equal(await call("someone-else", IG_APP_SECRET), 401);
});

await test("npm run instagram-check with Instagram Login asks graph.instagram.com about /me, and the Meta app about its webhooks", async () => {
  const keyText = `k1:${newTokenKey()}`;
  const database = openDatabase(":memory:");
  const shopId = database.createShop({ name: "Boulevard Florists", status: "live" });
  database.saveInstagramConnection({ shopId, igUserId: IG_ACCOUNT, username: "boulevardflorists", ...encryptToken("IGAA-SECRET", parseTokenKeys(keyText), `instagram:${shopId}`), tokenExpiresAt: new Date(NOW.getTime() + 50 * DAY) });
  database.setInstagramPermissions(shopId, ["instagram_basic", "instagram_manage_messages"]);
  const meta = fakeMeta({
    "GET graph.instagram.com/me/subscribed_apps": { data: [{ subscribed_fields: ["messages"] }] },
    "GET graph.instagram.com/me/conversations": { data: [] },
    "GET graph.facebook.com/42/subscriptions": { data: [{ object: "instagram", callback_url: "https://x/webhook", active: true, fields: ["messages"] }] },
  });
  const env = { TOKEN_KEYS: keyText, META_APP_ID: "42", APP_SECRET: "s", INSTAGRAM_LOGIN: "instagram", INSTAGRAM_APP_ID: "ig-app", INSTAGRAM_APP_SECRET: IG_APP_SECRET };
  const out = (await checkInstagram({ database, shopId, env, fetch: meta.fetch, subscribe: true })).join("\n");
  assert.match(out, /Connected with Instagram Login/);
  assert.match(out, /Subscribed the account again/);
  assert.match(out, /Permissions granted when connecting: instagram_basic,instagram_manage_messages/);
  assert.match(out, /Stem Chat \(this app\): messages/);
  assert.match(out, /Instagram: https:\/\/x\/webhook, active/);
  assert.doesNotMatch(out, /IGAA-SECRET/);
  assert.deepEqual(meta.requests.map((r) => r.key), [
    "POST graph.instagram.com/me/subscribed_apps",
    "GET graph.instagram.com/me/subscribed_apps",
    "GET graph.instagram.com/me/conversations",
    "GET graph.facebook.com/42/subscriptions",
  ]);
});

console.log(`\n${passed} tests passed`);
