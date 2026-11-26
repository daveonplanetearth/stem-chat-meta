// A stand-alone lab for getting Instagram webhooks working on a fresh Meta app, apart from Stem Chat:
// no database, no WhatsApp, none of Stem Chat's code, and its own settings (.env.lab, see
// .env.lab.example). It connects one Instagram account (Unified Login, or Instagram Login with
// LAB_LOGIN=instagram), sets up the app's webhook and subscribes the account (and, with Unified Login,
// its Facebook Page), and shows every webhook that arrives, raw, with whether its signature matched.
//
// Run: npm run instagram-lab, then open the link it prints. Stop Stem Chat first if the lab uses the
// same port and tunnel. The token and the account are kept in data/instagram-lab.json, and every
// webhook in data/instagram-lab-webhooks.log (both local and git-ignored).
//
//   GET  /                the lab's page (needs the key printed at start-up)
//   GET  /connect         off to Meta's login
//   GET  /callback        back from Meta: swap the code, find the account, subscribe
//   POST /app-webhook     point the app's Instagram (and Page) webhooks at /webhook
//   POST /subscribe       subscribe the account (and Page) again
//   POST /check           ask Meta what's subscribed, what the token can do, and the conversations
//   POST /clear           forget the webhooks shown
//   GET  /count           how many webhooks have arrived (the page reloads when it changes)
//   GET, POST /webhook    Meta's verification and webhooks

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ACCOUNT_FIELDS = ["messages", "messaging_postbacks", "messaging_seen", "messaging_referral", "comments"];
// A Page's own names for its messaging fields.
export const PAGE_FIELDS = ["messages", "messaging_postbacks"];
export const INSTAGRAM_LOGIN_SCOPES = [
  "instagram_business_basic",
  "instagram_business_manage_messages",
  "instagram_business_manage_comments",
  "instagram_business_content_publish",
];
const MAX_WEBHOOKS = 100;
const STATE_MINUTES = 15;

export function labSettings(env) {
  const login = String(env.LAB_LOGIN ?? "").trim().toLowerCase() === "instagram" ? "instagram" : "unified";
  const publicUrl = String(env.LAB_PUBLIC_URL ?? "").trim().replace(/\/$/, "");
  return {
    login,
    publicUrl,
    port: Number(env.LAB_PORT) || 3000,
    version: env.LAB_GRAPH_VERSION || "v27.0",
    appId: env.LAB_APP_ID ?? "",
    appSecret: env.LAB_APP_SECRET ?? "",
    configId: env.LAB_CONFIG_ID ?? "",
    igAppId: env.LAB_INSTAGRAM_APP_ID ?? "",
    igAppSecret: env.LAB_INSTAGRAM_APP_SECRET ?? "",
    verifyToken: env.LAB_VERIFY_TOKEN ?? "",
    redirectUri: `${publicUrl}/callback`,
    webhookUrl: `${publicUrl}/webhook`,
  };
}

export function missingSettings(s) {
  const need = { LAB_PUBLIC_URL: s.publicUrl, LAB_APP_ID: s.appId, LAB_APP_SECRET: s.appSecret, LAB_VERIFY_TOKEN: s.verifyToken };
  if (s.login === "unified") need.LAB_CONFIG_ID = s.configId;
  else Object.assign(need, { LAB_INSTAGRAM_APP_ID: s.igAppId, LAB_INSTAGRAM_APP_SECRET: s.igAppSecret });
  return Object.entries(need).filter(([, v]) => !v).map(([k]) => k);
}

export function isSigned(secret, header, raw) {
  if (!secret || !header) return false;
  const expected = Buffer.from(`sha256=${crypto.createHmac("sha256", secret).update(raw).digest("hex")}`);
  const given = Buffer.from(String(header));
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

// What a webhook is about, in a few words: its object, fields and account IDs.
export function summarise(body) {
  if (!body || typeof body !== "object") return "not JSON";
  const fields = new Set();
  const ids = new Set();
  for (const entry of body.entry ?? []) {
    if (entry.id) ids.add(String(entry.id));
    for (const change of entry.changes ?? []) fields.add(change.field);
    for (const event of entry.messaging ?? []) {
      fields.add(event.message?.is_echo ? "message (echo)" : event.message ? "message" : event.postback ? "postback" : event.read ? "read" : event.reaction ? "reaction" : "messaging");
    }
  }
  return `${body.object ?? "?"}: ${[...fields].join(", ") || "no fields"} for ${[...ids].join(", ") || "no account"}`;
}

const escape = (text) => String(text ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const sameText = (a, b) => {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

// env: the LAB_ settings. statePath, logPath: where the token and the webhooks are kept (null: memory only).
export function createLab({ env, fetch = globalThis.fetch, statePath = null, logPath = null, now = () => new Date(), key = crypto.randomBytes(12).toString("base64url"), log = console.log }) {
  const s = labSettings(env);
  let state = {};
  if (statePath) {
    try {
      state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    } catch {
      state = {};
    }
  }
  const webhooks = [];
  let received = 0;
  let lastReport = null; // { title, ok, lines }
  const pending = new Map(); // OAuth state → when it was made

  function saveState() {
    if (!statePath) return;
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2), { mode: 0o600 });
  }

  // --- Meta ---

  async function api(url, { method = "GET", token = null, form = null } = {}) {
    const init = { method, headers: {} };
    if (token) init.headers.Authorization = `Bearer ${token}`;
    if (form) {
      init.headers["Content-Type"] = "application/x-www-form-urlencoded";
      init.body = new URLSearchParams(form).toString();
    }
    let response;
    try {
      response = await fetch(url, init);
    } catch (err) {
      return { ok: false, data: null, error: `couldn't reach Meta: ${err.cause?.code ?? err.message}` };
    }
    const data = await response.json().catch(() => ({}));
    if (response.ok && !data.error) return { ok: true, data, error: null };
    const e = data.error && typeof data.error === "object" ? data.error : { message: data.error_message ?? data.error, code: data.code };
    const error = `${e.message ?? `HTTP ${response.status}`}${e.code ? ` (code ${e.code}${e.error_subcode ? `, subcode ${e.error_subcode}` : ""})` : ""}${e.fbtrace_id ? ` [trace ${e.fbtrace_id}]` : ""}`;
    return { ok: false, data, error };
  }
  const fb = (p) => `https://graph.facebook.com/${s.version}${p}`;
  const ig = (p) => `https://graph.instagram.com/${s.version}${p}`;
  const appToken = () => `${s.appId}|${s.appSecret}`;

  function report(title) {
    const r = { title, ok: true, lines: [] };
    r.say = (line) => {
      r.lines.push(line);
      log(`  ${line}`);
    };
    r.fail = (line) => {
      r.ok = false;
      r.say(`✗ ${line}`);
    };
    log(`Lab: ${title}`);
    lastReport = r;
    return r;
  }

  function authorizeUrl(oauthState) {
    if (s.login === "instagram") {
      const params = { enable_fb_login: "0", force_reauth: "true", client_id: s.igAppId, redirect_uri: s.redirectUri, response_type: "code", scope: INSTAGRAM_LOGIN_SCOPES.join(","), state: oauthState };
      return `https://www.instagram.com/oauth/authorize?${new URLSearchParams(params)}`;
    }
    const params = { client_id: s.appId, config_id: s.configId, redirect_uri: s.redirectUri, response_type: "code", state: oauthState };
    return `https://www.facebook.com/${s.version}/dialog/oauth?${new URLSearchParams(params)}`;
  }

  async function connectUnified(code, r) {
    const exchanged = await api(fb(`/oauth/access_token?${new URLSearchParams({ client_id: s.appId, client_secret: s.appSecret, redirect_uri: s.redirectUri, code })}`));
    if (!exchanged.ok || !exchanged.data.access_token) return r.fail(`Swapping the code for a token: ${exchanged.error ?? "no token"}`);
    const token = exchanged.data.access_token;
    r.say(`Got a token${Number(exchanged.data.expires_in) > 0 ? ` (expires in ${Math.round(exchanged.data.expires_in / 86400)} days)` : ""}`);

    // A Business Integration System User token lists its accounts here; a user token through its Pages.
    let account = null;
    const assigned = await api(fb("/me/assigned_instagram_accounts?fields=id,username"), { token });
    const shared = assigned.ok ? (assigned.data.data ?? []) : [];
    r.say(`Instagram accounts shared: ${assigned.ok ? shared.map((a) => `@${a.username} (${a.id})`).join(", ") || "none" : assigned.error}`);
    if (shared.length) account = shared[0];
    const pagesReply = await api(fb("/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}"), { token });
    const pages = pagesReply.ok ? (pagesReply.data.data ?? []) : [];
    r.say(
      `Facebook Pages shared: ${pagesReply.ok ? pages.map((p) => `${p.name} (${p.id})${p.instagram_business_account ? ` → @${p.instagram_business_account.username}` : ", no Instagram linked"}`).join(", ") || "none" : pagesReply.error}`
    );
    account ??= pages.find((p) => p.instagram_business_account)?.instagram_business_account ?? null;
    if (!account) return r.fail("No Instagram account was shared: connect again and choose it (it must be a professional account)");
    state = {
      login: "unified",
      token,
      account: { id: String(account.id), username: account.username ?? null },
      pages: pages.filter((p) => p.access_token).map((p) => ({ id: String(p.id), name: p.name ?? null, token: p.access_token, instagramId: p.instagram_business_account?.id ?? null })),
      connectedAt: now().toISOString(),
    };
    saveState();
    await subscribe(r);
  }

  async function connectInstagram(code, r) {
    const short = await api("https://api.instagram.com/oauth/access_token", {
      method: "POST",
      form: { client_id: s.igAppId, client_secret: s.igAppSecret, grant_type: "authorization_code", redirect_uri: s.redirectUri, code },
    });
    const granted = Array.isArray(short.data?.data) ? (short.data.data[0] ?? {}) : (short.data ?? {});
    if (!short.ok || !granted.access_token) return r.fail(`Swapping the code for a token: ${short.error ?? "no token"}`);
    r.say(`Permissions granted: ${[].concat(granted.permissions ?? []).join(",") || "not said"}`);
    const long = await api(`https://graph.instagram.com/access_token?${new URLSearchParams({ grant_type: "ig_exchange_token", client_secret: s.igAppSecret, access_token: granted.access_token })}`);
    if (!long.ok || !long.data.access_token) return r.fail(`Getting a long-lived token: ${long.error ?? "no token"}`);
    const token = long.data.access_token;
    const me = await api(ig("/me?fields=user_id,username"), { token });
    if (!me.ok) return r.fail(`Finding the account: ${me.error}`);
    state = { login: "instagram", token, account: { id: String(me.data.user_id ?? me.data.id), username: me.data.username ?? null }, pages: [], connectedAt: now().toISOString() };
    saveState();
    r.say(`Connected @${state.account.username} (${state.account.id})`);
    await subscribe(r);
  }

  async function subscribe(r) {
    if (!state.token) return r.fail("Connect an account first");
    const { token, account } = state;
    const url = (fields) =>
      state.login === "instagram" ? ig(`/me/subscribed_apps?subscribed_fields=${fields.join(",")}`) : fb(`/${account.id}/subscribed_apps?subscribed_fields=${fields.join(",")}`);
    let fields = ACCOUNT_FIELDS;
    let reply = await api(url(fields), { method: "POST", token });
    if (!reply.ok && /comments/.test(reply.error ?? "")) {
      r.say(`With comments: ${reply.error}. Trying without comments`);
      fields = ACCOUNT_FIELDS.filter((f) => f !== "comments");
      reply = await api(url(fields), { method: "POST", token });
    }
    if (reply.ok) r.say(`Subscribed @${account.username} to ${fields.join(", ")}`);
    else r.fail(`Subscribing @${account.username}: ${reply.error}`);
    // Meta's caveat for Unified Login: messages webhooks may not arrive unless the linked Page is shared
    // and subscribed too. Needs pages_show_list and pages_manage_metadata in the configuration.
    for (const page of state.pages ?? []) {
      const p = await api(fb(`/${page.id}/subscribed_apps?subscribed_fields=${PAGE_FIELDS.join(",")}`), { method: "POST", token: page.token });
      r.say(p.ok ? `Subscribed the Page ${page.name} (${page.id}) to ${PAGE_FIELDS.join(", ")}` : `Couldn't subscribe the Page ${page.name}: ${p.error}`);
    }
    if (state.login === "unified" && !(state.pages ?? []).length) r.say("No Facebook Page was shared, so none is subscribed (add pages_show_list and pages_manage_metadata to the configuration to share it)");
  }

  async function setUpAppWebhook(r) {
    const objects = [["instagram", ACCOUNT_FIELDS], ...(s.login === "unified" ? [["page", PAGE_FIELDS]] : [])];
    for (const [object, fields] of objects) {
      const reply = await api(fb(`/${s.appId}/subscriptions`), {
        method: "POST",
        token: appToken(),
        form: { object, callback_url: s.webhookUrl, verify_token: s.verifyToken, fields: fields.join(","), include_values: "true" },
      });
      if (reply.ok) r.say(`The app's ${object} webhooks now go to ${s.webhookUrl}: ${fields.join(", ")}`);
      else if (object === "instagram") r.fail(`Setting up the app's instagram webhooks: ${reply.error}`);
      else r.say(`Couldn't set up the app's page webhooks (only needed if Instagram's don't arrive): ${reply.error}`);
    }
  }

  async function check(r) {
    if (s.login !== (state.login ?? s.login)) r.say(`⚠ Connected with ${state.login} login but LAB_LOGIN is ${s.login}: connect again`);
    // The app's own webhook settings.
    const app = await api(fb(`/${s.appId}/subscriptions`), { token: appToken() });
    if (!app.ok) r.fail(`The app's webhooks: ${app.error}`);
    else {
      const list = app.data.data ?? [];
      if (!list.length) r.fail("The app has no webhooks set up: press Set up the app's webhook");
      for (const o of list) r.say(`App webhook ${o.object}: ${o.callback_url} ${o.active ? "active" : "NOT ACTIVE"}, fields ${(o.fields ?? []).map((f) => f.name ?? f).join(", ") || "none"}`);
      if (!list.some((o) => o.object === "instagram")) r.fail("No instagram webhooks on the app");
    }
    if (!state.token) return r.fail("No account connected yet");
    const { token, account } = state;
    r.say(`Connected: @${account.username} (${account.id}) with ${state.login} login on ${state.connectedAt}`);

    if (state.login === "unified") {
      const debug = await api(fb(`/debug_token?input_token=${encodeURIComponent(token)}`), { token: appToken() });
      const d = debug.data?.data;
      if (!debug.ok || !d) r.fail(`The token: ${debug.error ?? "no answer"}`);
      else {
        r.say(`The token: ${d.is_valid ? "valid" : "NOT VALID"}, ${d.type}, expires ${d.expires_at ? new Date(d.expires_at * 1000).toISOString() : "never"}${String(d.app_id) === String(s.appId) ? "" : `, for ANOTHER app ${d.app_id}`}`);
        r.say(`  Permissions: ${(d.scopes ?? []).join(", ") || "none"}`);
        for (const g of d.granular_scopes ?? []) r.say(`  ${g.scope}: ${(g.target_ids ?? []).join(", ") || "all"}`);
      }
    }

    const subs = await api(state.login === "instagram" ? ig("/me/subscribed_apps") : fb(`/${account.id}/subscribed_apps`), { token });
    if (!subs.ok) r.fail(`The account's subscriptions: ${subs.error}`);
    else {
      const apps = subs.data.data ?? [];
      if (!apps.length) r.fail("The account sends webhooks to no apps: press Subscribe again");
      for (const a of apps) r.say(`The account sends webhooks to ${a.name ?? a.id ?? "this app"}: ${(a.subscribed_fields ?? []).join(", ") || "no fields"}`);
    }
    for (const page of state.pages ?? []) {
      const p = await api(fb(`/${page.id}/subscribed_apps`), { token: page.token });
      r.say(p.ok ? `The Page ${page.name} sends webhooks to: ${(p.data.data ?? []).map((a) => `${a.name ?? a.id} (${(a.subscribed_fields ?? []).join(", ")})`).join("; ") || "NO apps"}` : `The Page ${page.name}: ${p.error}`);
    }

    // If a DM shows here but no webhook came, Meta has the message and isn't sending it.
    const conversations = await api(
      state.login === "instagram" ? ig("/me/conversations?platform=instagram&fields=id,updated_time&limit=5") : fb(`/${account.id}/conversations?platform=instagram&fields=id,updated_time&limit=5`),
      { token }
    );
    if (!conversations.ok) r.fail(`Conversations: ${conversations.error}`);
    else {
      const list = conversations.data.data ?? [];
      r.say(list.length ? `Conversations Meta has: ${list.length}, latest message ${list[0].updated_time}` : "Meta has no conversations for the account (a DM in Requests may not show until it's accepted)");
    }
    r.say(`Webhooks received since the lab started: ${received}`);
  }

  function receiveWebhook(raw, signature) {
    const secrets = [
      ["Meta app secret", s.appSecret],
      ["Instagram app secret", s.igAppSecret],
    ];
    const matched = secrets.filter(([, secret]) => isSigned(secret, signature, raw)).map(([name]) => name);
    let body;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      body = raw.toString("utf8");
    }
    const entry = {
      at: now().toISOString(),
      summary: summarise(body),
      signature: !signature ? "no signature" : matched.length ? `signed with the ${matched.join(" and ")}` : "signature MATCHES NEITHER secret",
      body,
    };
    webhooks.unshift(entry);
    webhooks.length = Math.min(webhooks.length, MAX_WEBHOOKS);
    received++;
    if (logPath) {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    }
    log(`\n=== WEBHOOK ${entry.at}  ${entry.summary}  (${entry.signature}) ===\n${JSON.stringify(body, null, 2)}\n`);
  }

  // --- The page ---

  function page() {
    const missing = missingSettings(s);
    const r = lastReport;
    const button = (action, label) => `<form method="post" action="${action}"><button>${escape(label)}</button></form>`;
    return `<!doctype html><html><head><meta charset="utf-8"><title>Instagram webhook lab</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body{font:15px/1.45 system-ui,sans-serif;max-width:900px;margin:24px auto;padding:0 16px;color:#222}
code,pre{font:13px ui-monospace,Consolas,monospace;background:#f4f4f4;border-radius:4px}
code{padding:1px 4px}pre{padding:10px;overflow:auto;max-height:420px}
.box{border:1px solid #ddd;border-radius:8px;padding:12px 16px;margin:14px 0}
.bad{border-color:#d33;background:#fff5f5}.good{border-color:#2a2;background:#f5fff5}
.steps form{display:inline-block;margin:4px 8px 4px 0}button,.btn{font:inherit;padding:6px 12px;border-radius:6px;border:1px solid #888;background:#fff;cursor:pointer;color:#222;text-decoration:none}
details{border-top:1px solid #eee;padding:6px 0}summary{cursor:pointer}
</style></head><body>
<h1>Instagram webhook lab</h1>
<p>${s.login === "instagram" ? "Instagram Login" : "Unified Login"} · Meta app <code>${escape(s.appId || "?")}</code>${s.login === "instagram" ? ` · Instagram app <code>${escape(s.igAppId || "?")}</code>` : ` · configuration <code>${escape(s.configId || "?")}</code>`} · ${escape(s.version)}</p>
${missing.length ? `<div class="box bad">Missing in .env.lab: <code>${missing.join("</code>, <code>")}</code></div>` : ""}
<div class="box">
<div>Redirect URI to allow in the app: <code>${escape(s.redirectUri)}</code></div>
<div>Webhook callback URL: <code>${escape(s.webhookUrl)}</code>, verify token from <code>LAB_VERIFY_TOKEN</code></div>
</div>
<div class="box steps">
<div><strong>1.</strong> ${button("/app-webhook", "Set up the app's webhook")}
<strong>2.</strong> <a class="btn" href="/connect">Connect Instagram</a>
<strong>3.</strong> ${button("/subscribe", "Subscribe again")}
<strong>4.</strong> ${button("/check", "Check")}</div>
<div>Then DM <strong>${escape(state.account ? `@${state.account.username}` : "the account")}</strong> from another Instagram account and watch below.</div>
${state.account ? `<div>Connected: <strong>@${escape(state.account.username)}</strong> (${escape(state.account.id)}) with ${escape(state.login)} login${(state.pages ?? []).length ? `; Pages: ${state.pages.map((p) => escape(`${p.name} (${p.id})`)).join(", ")}` : ""}</div>` : "<div>No account connected yet.</div>"}
</div>
${r ? `<div class="box ${r.ok ? "good" : "bad"}"><strong>${escape(r.title)}</strong><pre>${escape(r.lines.join("\n"))}</pre></div>` : ""}
<h2>Webhooks received: ${received}</h2>
${button("/clear", "Clear")}
${webhooks.map((w) => `<details><summary>${escape(w.at)} · ${escape(w.summary)} · ${escape(w.signature)}</summary><pre>${escape(JSON.stringify(w.body, null, 2))}</pre></details>`).join("\n") || "<p>None yet.</p>"}
<script>
const seen = ${received};
setInterval(async () => { try { const n = Number(await (await fetch("/count")).text()); if (n !== seen) location.reload(); } catch {} }, 3000);
</script>
</body></html>`;
  }

  // --- Requests ---

  async function handle(req, res) {
    const url = new URL(req.url, "http://lab");
    const p = url.pathname;
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...headers });
      res.end(body);
    };
    const redirect = (location, headers = {}) => send(303, "", { Location: location, ...headers });

    if (p === "/webhook") {
      if (req.method === "GET") {
        const ok = url.searchParams.get("hub.mode") === "subscribe" && s.verifyToken && sameText(url.searchParams.get("hub.verify_token"), s.verifyToken);
        log(ok ? "Lab: Meta verified the webhook URL" : "Lab: a webhook verification with the wrong verify token was refused");
        return ok ? send(200, url.searchParams.get("hub.challenge") ?? "") : send(403, "Forbidden");
      }
      if (req.method === "POST") {
        const raw = await readBody(req);
        send(200, "OK"); // Meta first; everything is recorded, even with a bad signature, to see what arrives
        receiveWebhook(raw, req.headers["x-hub-signature-256"]);
        return;
      }
      return send(405, "Method not allowed");
    }

    if (p === "/callback" && req.method === "GET") {
      const oauthState = String(url.searchParams.get("state") ?? "");
      const made = pending.get(oauthState);
      pending.delete(oauthState);
      if (!made || now() - made > STATE_MINUTES * 60 * 1000) return send(400, "This login link has expired or wasn't made by the lab. Press Connect Instagram again.");
      const r = report(`Connecting with ${s.login === "instagram" ? "Instagram" : "Unified"} Login`);
      if (url.searchParams.get("error")) r.fail(`Meta said: ${url.searchParams.get("error")}: ${url.searchParams.get("error_description") ?? url.searchParams.get("error_reason") ?? ""}`);
      else {
        const code = String(url.searchParams.get("code") ?? "").replace(/#_$/, "");
        if (!code) r.fail("No code came back");
        else if (s.login === "instagram") await connectInstagram(code, r);
        else await connectUnified(code, r);
      }
      // The state proves this is whoever started connecting, so they get the key for this address too.
      return redirect(`/?key=${encodeURIComponent(key)}`);
    }

    // Everything else needs the key printed at start-up (the lab may be on a public tunnel).
    const given = url.searchParams.get("key");
    if (given !== null) {
      if (!sameText(given, key)) return send(403, "Wrong key");
      return redirect(p, { "Set-Cookie": `lab=${key}; HttpOnly; SameSite=Lax; Path=/` });
    }
    const cookie = /(?:^|;\s*)lab=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
    if (!sameText(cookie, key)) return send(403, "Open the link the lab printed when it started.");

    if (p === "/" && req.method === "GET") return send(200, page(), { "Content-Type": "text/html; charset=utf-8" });
    if (p === "/count" && req.method === "GET") return send(200, String(received));
    if (p === "/connect" && req.method === "GET") {
      const missing = missingSettings(s);
      if (missing.length) return send(400, `Set ${missing.join(", ")} in .env.lab first.`);
      const oauthState = crypto.randomBytes(18).toString("base64url");
      pending.set(oauthState, now());
      return redirect(authorizeUrl(oauthState));
    }
    if (req.method === "POST") {
      await readBody(req);
      if (p === "/app-webhook") await setUpAppWebhook(report("Setting up the app's webhook"));
      else if (p === "/subscribe") await subscribe(report("Subscribing again"));
      else if (p === "/check") await check(report("Check"));
      else if (p === "/clear") webhooks.length = 0;
      else return send(404, "Not found");
      return redirect("/");
    }
    return send(404, "Not found");
  }

  return { handle, settings: s, key, state: () => state, webhooks: () => webhooks };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  try {
    process.loadEnvFile(path.join(here, ".env.lab"));
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    console.error("No .env.lab: copy .env.lab.example to .env.lab and fill it in.");
    process.exit(1);
  }
  const lab = createLab({
    env: process.env,
    statePath: path.join(here, "data", "instagram-lab.json"),
    logPath: path.join(here, "data", "instagram-lab-webhooks.log"),
  });
  const s = lab.settings;
  const missing = missingSettings(s);
  if (missing.length) console.warn(`Missing in .env.lab: ${missing.join(", ")}`);
  http
    .createServer((req, res) =>
      lab.handle(req, res).catch((err) => {
        console.error("Lab error:", err);
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("Something went wrong; see the lab's console");
      })
    )
    .listen(s.port, () => {
      console.log(`Instagram webhook lab (${s.login === "instagram" ? "Instagram Login" : "Unified Login"}) on port ${s.port}`);
      console.log(`Open: http://localhost:${s.port}/?key=${lab.key}`);
      if (s.publicUrl) console.log(`  or: ${s.publicUrl}/?key=${lab.key}`);
      console.log(`Redirect URI: ${s.redirectUri}`);
      console.log(`Webhook URL:  ${s.webhookUrl}`);
    });
}
