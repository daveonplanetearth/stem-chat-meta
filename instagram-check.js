// For when Instagram messages don't reach Stem Chat: asks Meta what the shop's Instagram account and the
// app are subscribed to, using the stored token (never printed). Reads the same .env as the server.
// Run on the server: npm run instagram-check -- 2   (the shop's ID, shown on /super)
// Add subscribe (or --subscribe) to subscribe the account again with Stem Chat's fields. In PowerShell,
// npm swallows "--subscribe", so use: npm run instagram-check -- 2 subscribe

import { pathToFileURL } from "node:url";
import { SUBSCRIBED_FIELDS, createInstagramClient } from "./instagram.js";
import { createInstagramLoginClient } from "./instagram-login.js";
import { openDatabase } from "./store.js";
import { decryptToken, parseTokenKeys } from "./tokens.js";

// fetch and env are replaceable in tests. Returns lines to print.
export async function checkInstagram({ database, shopId, env, fetch = globalThis.fetch, subscribe = false }) {
  const lines = [];
  const say = (line) => lines.push(line);
  const connection = database.activeInstagram(shopId);
  if (!connection) return [`Shop ${shopId} has no Instagram account connected.`];
  say(`Shop ${shopId}: @${connection.username ?? "?"} (Instagram account ${connection.ig_user_id}), health ${connection.health}`);
  say(`Last Instagram webhook received: ${connection.last_webhook_at ?? "never"}`);

  const version = env.INSTAGRAM_GRAPH_VERSION || "v27.0";
  const keys = parseTokenKeys(env.TOKEN_KEYS ?? "");
  const token = decryptToken({ tokenEncrypted: connection.token_encrypted, keyId: connection.key_id }, keys, `instagram:${shopId}`);
  // With Instagram Login (INSTAGRAM_LOGIN=instagram) the token is used on graph.instagram.com, for /me.
  const instagramLogin = String(env.INSTAGRAM_LOGIN ?? "").trim().toLowerCase() === "instagram";
  const account = instagramLogin ? "me" : connection.ig_user_id;
  say(`Connected with ${instagramLogin ? "Instagram Login" : "Unified Login"}`);
  const get = async (path, accessToken, host = instagramLogin ? "graph.instagram.com" : "graph.facebook.com") => {
    try {
      const response = await fetch(`https://${host}/${version}${path}`, { headers: { Authorization: `Bearer ${accessToken}` } });
      return await response.json();
    } catch (err) {
      return { error: { message: `Couldn't reach Meta: ${err.message}` } };
    }
  };
  const problem = (reply) => `${reply.error?.message ?? "no reply"}${reply.error?.code ? ` (code ${reply.error.code})` : ""}`;

  if (subscribe) {
    const client = instagramLogin
      ? createInstagramLoginClient({ appId: env.INSTAGRAM_APP_ID, appSecret: env.INSTAGRAM_APP_SECRET, graphVersion: version, fetch })
      : createInstagramClient({ appId: env.META_APP_ID, appSecret: env.APP_SECRET, configId: env.INSTAGRAM_CONFIG_ID, graphVersion: version, fetch });
    const reply = await client.subscribe(connection.ig_user_id, token);
    say(reply.ok ? `Subscribed the account again: ${SUBSCRIBED_FIELDS.join(", ")}` : `Couldn't subscribe the account: ${reply.error}`);
  }

  // 0. What the stored token is allowed to do: its type, permissions, and which accounts each covers.
  // Instagram Login's tokens can't be asked about: what Meta said when connecting is shown instead.
  if (instagramLogin) {
    say(`The token: Instagram Login, expires ${connection.token_expires_at ?? "never"}`);
    say(`  Permissions granted when connecting: ${connection.permissions ?? "not known"}`);
  } else if (env.META_APP_ID && env.APP_SECRET) {
    const debug = await get(`/debug_token?input_token=${encodeURIComponent(token)}`, `${env.META_APP_ID}|${env.APP_SECRET}`);
    const d = debug.data;
    if (debug.error || !d) {
      say(`The token: couldn't ask (${problem(debug)})`);
    } else {
      const expires = d.expires_at ? new Date(d.expires_at * 1000).toISOString() : "never";
      say(`The token: ${d.is_valid ? "valid" : "NOT valid"}, ${d.type ?? "?"}, expires ${expires}${String(d.app_id) === String(env.META_APP_ID) ? "" : `, for ANOTHER app (${d.app_id})`}`);
      say(`  Permissions: ${(d.scopes ?? []).join(", ") || "none"}`);
      for (const g of d.granular_scopes ?? []) {
        const targets = g.target_ids?.length ? g.target_ids.map((t) => (String(t) === String(connection.ig_user_id) ? `${t} (this account)` : t)).join(", ") : "all";
        say(`  ${g.scope}: ${targets}`);
      }
      for (const scope of ["instagram_manage_messages", "instagram_content_publish", "instagram_manage_comments"]) {
        if (!(d.scopes ?? []).includes(scope)) say(`  ${scope} is MISSING: add it to the configuration, then reconnect`);
      }
    }
  }

  // 1. Which apps the Instagram account sends webhooks to, and for which fields.
  const subscribed = await get(`/${account}/subscribed_apps`, token);
  if (subscribed.error) {
    say(`The account's subscriptions: couldn't ask (${problem(subscribed)})`);
  } else {
    const apps = subscribed.data ?? [];
    say(apps.length ? "The account sends webhooks to:" : "The account sends webhooks to NO apps: run again with subscribe after the shop ID");
    for (const app of apps) {
      // Meta may leave out the app's name and ID when asked with the app's own token.
      const ours = !app.id || String(app.id) === String(env.META_APP_ID) ? " (this app)" : "";
      say(`  ${app.name ?? app.id ?? "Stem Chat"}${ours}: ${(app.subscribed_fields ?? []).join(", ") || "no fields"}`);
    }
  }

  // Whether Stem Chat's access can see the account's conversations (so a DM that never arrived as a
  // webhook still shows here if Meta has it).
  const conversations = await get(`/${account}/conversations?platform=instagram&fields=updated_time,participants&limit=5`, token);
  if (conversations.error) {
    say(`Recent conversations: couldn't ask (${problem(conversations)})`);
  } else {
    const list = conversations.data ?? [];
    say(list.length ? "Recent conversations Meta has for the account:" : "Meta has no conversations for the account");
    for (const c of list) {
      const others = (c.participants?.data ?? []).filter((p) => String(p.id) !== String(connection.ig_user_id)).map((p) => `@${p.username ?? "?"} (ID ${p.id})`);
      say(`  ${others.join(", ") || "?"}, last message ${c.updated_time ?? "?"}`);
    }
    // The newest conversation's latest messages: who sent them, and whether Stem Chat has them saved.
    if (list[0]) {
      const latest = await get(`/${list[0].id}?fields=messages.limit(5){id,created_time,from,message}`, token);
      const store = database.forShop(shopId);
      if (latest.error) say(`    Its messages: couldn't ask (${problem(latest)})`);
      for (const m of latest.messages?.data ?? []) {
        const fromShop = String(m.from?.id) === String(connection.ig_user_id);
        const saved = store.hasMessage(m.id) ? "saved" : "NOT saved";
        say(`    ${m.created_time} ${fromShop ? "shop" : `@${m.from?.username ?? "?"} (ID ${m.from?.id})`}: ${String(m.message ?? "(no text)").slice(0, 50)} [${saved} in Stem Chat]`);
      }
    }
  }

  // 2. Where the app sends Instagram webhooks, and which fields it asked for in the dashboard.
  if (env.META_APP_ID && env.APP_SECRET) {
    const app = await get(`/${env.META_APP_ID}/subscriptions`, `${env.META_APP_ID}|${env.APP_SECRET}`, "graph.facebook.com");
    if (app.error) {
      say(`The app's webhook settings: couldn't ask (${problem(app)})`);
    } else {
      const objects = app.data ?? [];
      const instagram = objects.find((o) => o.object === "instagram");
      say(`The app's webhooks: ${objects.map((o) => o.object).join(", ") || "none set up"}`);
      if (!instagram) {
        say(`  No Instagram webhooks are set up on the app: Configure webhooks on the API setup with ${instagramLogin ? "Instagram" : "Unified"} login tab`);
      } else {
        say(`  Instagram: ${instagram.callback_url}, ${instagram.active ? "active" : "NOT active"}`);
        say(`  Fields: ${(instagram.fields ?? []).map((f) => f.name ?? f).join(", ") || "none"}`);
      }
    }
  }
  return lines;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const shopId = Number(args.find((a) => /^\d+$/.test(a)));
  if (!Number.isInteger(shopId) || shopId < 1) {
    console.error("Usage: npm run instagram-check -- <shop ID> [subscribe]");
    process.exit(1);
  }
  const database = openDatabase(process.env.DB_PATH || "data/florist.db");
  try {
    for (const line of await checkInstagram({ database, shopId, env: process.env, subscribe: args.includes("--subscribe") || args.includes("subscribe") })) console.log(line);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  } finally {
    database.close?.();
  }
}
