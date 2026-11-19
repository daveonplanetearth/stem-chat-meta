// Calls to Meta's Graph API for connecting a shop's WhatsApp (B2): swapping the Embedded Signup
// code for the shop's business token, finding its phone number, subscribing Stem Chat to its
// account, and starting the contacts and history syncs. fetch can be replaced in tests.
// Every call returns { ok, data, requestId, error, retryable }: retryable says whether trying again
// later might work (Meta busy or unreachable) or not (a bad token or a bad request).

// Meta's temporary and rate-limit error codes.
const RETRYABLE_CODES = new Set([1, 2, 4, 17, 32, 341, 613, 80007, 130429, 131000, 131016]);

export function createMetaClient({ appId, appSecret, graphVersion = "v23.0", fetch = globalThis.fetch }) {
  const base = `https://graph.facebook.com/${graphVersion}`;

  async function call(method, path, { token = null, body = null, query = null } = {}) {
    const url = new URL(`${base}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
    let response;
    try {
      response = await fetch(url.toString(), {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      return { ok: false, data: null, requestId: null, error: `Couldn't reach Meta: ${err.cause?.code ?? err.message}`, retryable: true };
    }
    const data = await response.json().catch(() => ({}));
    const requestId = data.error?.fbtrace_id ?? response.headers?.get?.("x-fb-trace-id") ?? null;
    if (response.ok && !data.error) return { ok: true, data, requestId, error: null, retryable: false };

    const e = data.error ?? {};
    const retryable = response.status >= 500 || RETRYABLE_CODES.has(e.code) || e.is_transient === true;
    const message = e.error_user_msg || e.message || `Meta said ${response.status}`;
    return { ok: false, data, requestId, error: `${message}${e.code ? ` (code ${e.code})` : ""}`, retryable };
  }

  return {
    // The code from Embedded Signup (valid 5 minutes) → the shop's business token, in data.access_token.
    exchangeCode(code) {
      return call("GET", "/oauth/access_token", { query: { client_id: appId, client_secret: appSecret, code } });
    },

    // The account's phone numbers, in data.data: [{ id, display_phone_number, verified_name }].
    phoneNumbers(wabaId, token) {
      return call("GET", `/${encodeURIComponent(wabaId)}/phone_numbers`, {
        token,
        query: { fields: "id,display_phone_number,verified_name" },
      });
    },

    // Subscribes Stem Chat's app to the account, so its webhooks come to us.
    subscribeApp(wabaId, token) {
      return call("POST", `/${encodeURIComponent(wabaId)}/subscribed_apps`, { token });
    },

    unsubscribeApp(wabaId, token) {
      return call("DELETE", `/${encodeURIComponent(wabaId)}/subscribed_apps`, { token });
    },

    // syncType: "smb_app_state_sync" (contacts) or "history". Meta allows each once per onboarding,
    // within 24 hours. data.request_id identifies the sync.
    startSync(phoneNumberId, token, syncType) {
      return call("POST", `/${encodeURIComponent(phoneNumberId)}/smb_app_data`, {
        token,
        body: { messaging_product: "whatsapp", sync_type: syncType },
      });
    },
  };
}
