// Connecting with Instagram Login instead of Unified Login (INSTAGRAM_LOGIN=instagram): Meta's "Instagram
// API with Instagram Login". The owner logs in with the shop's Instagram account itself (no Facebook,
// business portfolio or Page), and Stem Chat gets an Instagram user token for it (IGAA…), used on
// graph.instagram.com. It's there to try alongside Unified Login, whose code is unchanged
// (createInstagramClient in instagram.js); the rest of Stem Chat uses either client the same way.
//
// Differences from Unified Login:
// - The Instagram app's own ID and secret (App Dashboard > Instagram > API setup with Instagram login:
//   INSTAGRAM_APP_ID, INSTAGRAM_APP_SECRET), not the Meta app's. Its webhooks and deauthorize/data
//   deletion requests may be signed with that secret, so both are accepted (webhook.js, instagram-connect.js).
// - The login gives a short-lived token (an hour), swapped straight away for a long-lived one (60 days),
//   which is refreshed before it runs out (refreshInstagramTokens in instagram-connect.js).
// - Permissions are called instagram_business_*; they're saved under Unified Login's names
//   (instagram_business_manage_comments → instagram_manage_comments) so the Posts tab's check is the same.
//   Meta's answer to the login says what was granted (there's no debug_token for these tokens).

import { createMetaCaller, instagramCalls, subscribeFields } from "./instagram.js";

export const INSTAGRAM_LOGIN_SCOPES = [
  "instagram_business_basic",
  "instagram_business_manage_messages",
  "instagram_business_manage_comments",
  "instagram_business_content_publish",
];

// Instagram Login's permission names → Unified Login's, which the rest of Stem Chat checks.
export const unifiedScope = (scope) => String(scope).trim().replace(/^instagram_business_/, "instagram_");

const scopeList = (permissions) => (Array.isArray(permissions) ? permissions : String(permissions ?? "").split(",")).map((s) => String(s).trim()).filter(Boolean);

export function createInstagramLoginClient({ appId, appSecret, graphVersion = "v27.0", fetch = globalThis.fetch, onResponse = null }) {
  const call = createMetaCaller({ fetch, onResponse });
  const graph = (path, token, init = {}) =>
    call(`https://graph.instagram.com/${graphVersion}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
    });

  return {
    login: "instagram",
    configured: Boolean(appId && appSecret),
    ...instagramCalls(graph, { fetch }),

    // Instagram's own login page. enable_fb_login=0: Instagram only; force_reauth: always ask, so the
    // owner can choose which Instagram account to connect.
    authorizeUrl({ redirectUri, state }) {
      const params = new URLSearchParams({
        enable_fb_login: "0",
        force_reauth: "true",
        client_id: appId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: INSTAGRAM_LOGIN_SCOPES.join(","),
        state,
      });
      return `https://www.instagram.com/oauth/authorize?${params}`;
    },

    // The code → a short-lived token → a long-lived one. Returns { access_token, expires_in, user_id,
    // permissions } (permissions under Unified Login's names).
    async exchangeCode(code, redirectUri) {
      const short = await call("https://api.instagram.com/oauth/access_token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: appId, client_secret: appSecret, grant_type: "authorization_code", redirect_uri: redirectUri, code }).toString(),
      });
      if (!short.ok) return short;
      // Meta documents both { access_token, ... } and { data: [{ access_token, ... }] }.
      const granted = Array.isArray(short.data?.data) ? (short.data.data[0] ?? {}) : (short.data ?? {});
      if (!granted.access_token) return { ok: false, data: short.data, error: "Instagram didn't return a token" };
      const params = new URLSearchParams({ grant_type: "ig_exchange_token", client_secret: appSecret, access_token: granted.access_token });
      const long = await call(`https://graph.instagram.com/access_token?${params}`);
      if (!long.ok || !long.data?.access_token) return { ...long, ok: false, error: `long-lived token: ${long.error ?? "no token returned"}` };
      return {
        ok: true,
        error: null,
        data: {
          access_token: long.data.access_token,
          expires_in: long.data.expires_in ?? null,
          user_id: granted.user_id != null ? String(granted.user_id) : null,
          permissions: scopeList(granted.permissions).map(unifiedScope),
        },
      };
    },

    // A long-lived token at least a day old → a new one for another 60 days: { access_token, expires_in }.
    refreshToken(token) {
      const params = new URLSearchParams({ grant_type: "ig_refresh_token", access_token: token });
      return call(`https://graph.instagram.com/refresh_access_token?${params}`);
    },

    // No business portfolio with Instagram Login.
    business: async () => ({ ok: true, data: { client_business_id: null }, error: null }),

    // The account that logged in, in the same shape as Unified Login's shared accounts: [{ id, username }].
    // user_id is the Instagram professional account ID that webhooks name (id is app-scoped).
    async accounts(token) {
      const me = await graph("/me?fields=user_id,username", token);
      if (!me.ok) return me;
      const id = me.data.user_id ?? me.data.id;
      return { ...me, data: { data: id ? [{ id: String(id), username: me.data.username ?? null }] : [] } };
    },

    // The token is for one account, so these go to /me.
    account: (igId, token) => graph("/me?fields=user_id,username,name,profile_picture_url", token),
    conversations: (igId, token) => graph("/me/conversations?platform=instagram&fields=id,updated_time&limit=10", token),
    subscribe: (igId, token) => subscribeFields((fields) => graph(`/me/subscribed_apps?subscribed_fields=${fields.join(",")}`, token, { method: "POST" })),
    unsubscribe: (igId, token) => graph("/me/subscribed_apps", token, { method: "DELETE" }),
  };
}
