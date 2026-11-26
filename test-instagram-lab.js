// Offline tests for the Instagram webhook lab (instagram-lab.js): the key, Meta's verification,
// recording webhooks with which secret signed them, connecting with either login, and setting up the
// app's webhook. Run: npm test

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { createLab, missingSettings, labSettings, summarise } from "./instagram-lab.js";

const IG_ACCOUNT = "17841400000000001";
const ENV = {
  LAB_PUBLIC_URL: "https://lab.example/",
  LAB_APP_ID: "900",
  LAB_APP_SECRET: "meta-secret",
  LAB_VERIFY_TOKEN: "verify-me",
  LAB_CONFIG_ID: "cfg-1",
  LAB_INSTAGRAM_APP_ID: "ig-app",
  LAB_INSTAGRAM_APP_SECRET: "ig-secret",
};

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

function fakeMeta(answers = {}) {
  const requests = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const key = `${init.method ?? "GET"} ${u.host}${u.pathname.replace(/^\/v[\d.]+/, "")}`;
    requests.push({ key, url: String(url), init });
    const answer = typeof answers[key] === "function" ? answers[key](u, init) : (answers[key] ?? { success: true });
    const status = answer.error || answer.error_message ? 400 : 200;
    return { ok: status === 200, status, json: async () => answer };
  };
  return { fetch, requests };
}

function harness(env = ENV, answers = {}) {
  const meta = fakeMeta(answers);
  const lab = createLab({ env, fetch: meta.fetch, key: "the-key", log: () => {} });
  async function go(method, path, { body = "", headers = {}, cookie = true } = {}) {
    const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), {
      method,
      url: path,
      headers: { ...(cookie ? { cookie: "lab=the-key" } : {}), ...headers },
    });
    const res = { status: null, headers: {}, body: null, headersSent: false, writeHead(s, h = {}) { this.status = s; this.headers = h; this.headersSent = true; }, end(b) { this.body = b; } };
    await lab.handle(req, res);
    return res;
  }
  return { lab, meta, go };
}

await test("settings: which are missing for each login, and the addresses to give Meta", () => {
  const s = labSettings(ENV);
  assert.deepEqual([s.login, s.redirectUri, s.webhookUrl, s.port], ["unified", "https://lab.example/callback", "https://lab.example/webhook", 3000]);
  assert.deepEqual(missingSettings(labSettings({ LAB_LOGIN: "instagram" })), ["LAB_PUBLIC_URL", "LAB_APP_ID", "LAB_APP_SECRET", "LAB_VERIFY_TOKEN", "LAB_INSTAGRAM_APP_ID", "LAB_INSTAGRAM_APP_SECRET"]);
  assert.deepEqual(missingSettings(labSettings({ ...ENV, LAB_CONFIG_ID: "" })), ["LAB_CONFIG_ID"]);
});

await test("the lab's page needs the key printed at start-up; the webhook doesn't", async () => {
  const h = harness();
  assert.equal((await h.go("GET", "/", { cookie: false })).status, 403);
  assert.equal((await h.go("GET", "/?key=wrong", { cookie: false })).status, 403);
  const withKey = await h.go("GET", "/?key=the-key", { cookie: false });
  assert.deepEqual([withKey.status, withKey.headers.Location], [303, "/"]);
  assert.match(withKey.headers["Set-Cookie"], /^lab=the-key; HttpOnly/);
  const page = await h.go("GET", "/");
  assert.equal(page.status, 200);
  assert.match(page.body, /https:\/\/lab\.example\/callback/);
  assert.match(page.body, /Unified Login/);
});

await test("Meta's verification, and every webhook recorded with which secret signed it", async () => {
  const h = harness();
  const verify = await h.go("GET", "/webhook?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=42", { cookie: false });
  assert.deepEqual([verify.status, verify.body], [200, "42"]);
  assert.equal((await h.go("GET", "/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42", { cookie: false })).status, 403);

  const body = JSON.stringify({ object: "instagram", entry: [{ id: IG_ACCOUNT, time: 1, messaging: [{ sender: { id: "5" }, recipient: { id: IG_ACCOUNT }, message: { mid: "m1", text: "Hi" } }] }] });
  const sign = (secret) => `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
  for (const secret of ["meta-secret", "ig-secret", "other"]) {
    const res = await h.go("POST", "/webhook", { body, headers: { "x-hub-signature-256": sign(secret) }, cookie: false });
    assert.equal(res.status, 200, "always 200, so Meta keeps sending");
  }
  assert.deepEqual(h.lab.webhooks().map((w) => w.signature), ["signature MATCHES NEITHER secret", "signed with the Instagram app secret", "signed with the Meta app secret"]);
  assert.equal(h.lab.webhooks()[0].summary, `instagram: message for ${IG_ACCOUNT}`);
  assert.equal((await h.go("GET", "/count")).body, "3");
  assert.equal(summarise({ object: "instagram", entry: [{ id: "1", changes: [{ field: "comments", value: {} }] }] }), "instagram: comments for 1");
});

await test("Unified Login: the account and its Page are found and both subscribed; the app's webhook is set up", async () => {
  const h = harness(ENV, {
    "GET graph.facebook.com/oauth/access_token": { access_token: "EAA-system" },
    "GET graph.facebook.com/me/assigned_instagram_accounts": { data: [{ id: IG_ACCOUNT, username: "boulevardflorists" }] },
    "GET graph.facebook.com/me/accounts": { data: [{ id: "1499", name: "Boulevard Florists", access_token: "EAA-page", instagram_business_account: { id: IG_ACCOUNT, username: "boulevardflorists" } }] },
  });
  const start = await h.go("GET", "/connect");
  const link = new URL(start.headers.Location);
  assert.equal(`${link.origin}${link.pathname}`, "https://www.facebook.com/v27.0/dialog/oauth");
  assert.equal(link.searchParams.get("config_id"), "cfg-1");
  assert.equal(link.searchParams.get("redirect_uri"), "https://lab.example/callback");

  const back = await h.go("GET", `/callback?code=abc%23_&state=${link.searchParams.get("state")}`, { cookie: false });
  assert.equal(back.headers.Location, "/?key=the-key", "the key for the tunnel's address too");
  assert.deepEqual(h.lab.state().account, { id: IG_ACCOUNT, username: "boulevardflorists" });
  const posts = h.meta.requests.filter((r) => r.init.method === "POST");
  assert.deepEqual(posts.map((r) => [r.key, r.init.headers.Authorization]), [
    [`POST graph.facebook.com/${IG_ACCOUNT}/subscribed_apps`, "Bearer EAA-system"],
    ["POST graph.facebook.com/1499/subscribed_apps", "Bearer EAA-page"],
  ]);
  assert.match(posts[0].url, /subscribed_fields=messages,messaging_postbacks,messaging_seen,messaging_referral,comments$/);
  assert.match(h.meta.requests[0].url, /code=abc$/, "the code without Instagram's #_");
  assert.equal((await h.go("GET", `/callback?code=abc&state=${link.searchParams.get("state")}`, { cookie: false })).status, 400, "a state works once");

  await h.go("POST", "/app-webhook");
  const setup = h.meta.requests.filter((r) => r.key === "POST graph.facebook.com/900/subscriptions");
  assert.equal(setup.length, 2, "instagram and page");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(setup[0].init.body)), {
    object: "instagram", callback_url: "https://lab.example/webhook", verify_token: "verify-me",
    fields: "messages,messaging_postbacks,messaging_seen,messaging_referral,comments", include_values: "true",
  });
  assert.equal(setup[0].init.headers.Authorization, "Bearer 900|meta-secret");
});

await test("Instagram Login: Instagram's login page, a long-lived token, and /me subscribed on graph.instagram.com", async () => {
  const h = harness({ ...ENV, LAB_LOGIN: "instagram" }, {
    "POST api.instagram.com/oauth/access_token": { data: [{ access_token: "IGAA-short", user_id: IG_ACCOUNT, permissions: "instagram_business_basic,instagram_business_manage_messages" }] },
    "GET graph.instagram.com/access_token": { access_token: "IGAA-long", expires_in: 5184000 },
    "GET graph.instagram.com/me": { user_id: IG_ACCOUNT, id: "app-scoped", username: "boulevardflorists" },
  });
  const link = new URL((await h.go("GET", "/connect")).headers.Location);
  assert.equal(`${link.origin}${link.pathname}`, "https://www.instagram.com/oauth/authorize");
  assert.equal(link.searchParams.get("client_id"), "ig-app");
  await h.go("GET", `/callback?code=abc&state=${link.searchParams.get("state")}`, { cookie: false });
  assert.deepEqual([h.lab.state().login, h.lab.state().account.id, h.lab.state().token], ["instagram", IG_ACCOUNT, "IGAA-long"]);
  assert.ok(h.meta.requests.some((r) => r.key === "POST graph.instagram.com/me/subscribed_apps" && r.init.headers.Authorization === "Bearer IGAA-long"));

  // Check: the app's webhooks, the account's subscriptions and Meta's conversations.
  await h.go("POST", "/check");
  const page = (await h.go("GET", "/")).body;
  assert.match(page, /The app has no webhooks set up/);
  assert.match(page, /The account sends webhooks to no apps/);
});

console.log(`\n${passed} tests passed`);
