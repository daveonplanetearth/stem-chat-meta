// Calls to Meta's Graph API for connecting a shop's WhatsApp (B2): swapping the Embedded Signup
// code for the shop's business token, finding its phone number, subscribing Stem Chat to its
// account, and starting the contacts and history syncs. fetch can be replaced in tests.
// Every call returns { ok, data, requestId, error, retryable }: retryable says whether trying again
// later might work (Meta busy or unreachable) or not (a bad token or a bad request).

// Meta's temporary and rate-limit error codes.
const RETRYABLE_CODES = new Set([1, 2, 4, 17, 32, 341, 613, 80007, 130429, 131000, 131016]);

export function createMetaClient({ appId, appSecret, graphVersion = "v23.0", fetch = globalThis.fetch }) {
  const base = `https://graph.facebook.com/${graphVersion}`;

  // body: sent as JSON. form: a FormData (for uploading a Flow's JSON).
  async function call(method, path, { token = null, body = null, form = null, query = null } = {}) {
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
        body: form ?? (body ? JSON.stringify(body) : undefined),
      });
    } catch (err) {
      return { ok: false, data: null, requestId: null, error: `Couldn't reach Meta: ${err.cause?.code ?? err.message}`, retryable: true };
    }
    const data = await response.json().catch(() => ({}));
    const requestId = data.error?.fbtrace_id ?? response.headers?.get?.("x-fb-trace-id") ?? null;
    if (response.ok && !data.error) return { ok: true, data, requestId, error: null, retryable: false };

    // code and subcode are kept apart too, for recognising known problems and for Meta's support.
    const e = data.error ?? {};
    const retryable = response.status >= 500 || RETRYABLE_CODES.has(e.code) || e.is_transient === true;
    const message = e.error_user_msg || e.message || `Meta said ${response.status}`;
    const codes = [e.code ? `code ${e.code}` : null, e.error_subcode ? `subcode ${e.error_subcode}` : null].filter(Boolean).join(", ");
    return {
      ok: false, data, requestId, error: `${message}${codes ? ` (${codes})` : ""}`, retryable,
      code: e.code ?? null, subcode: e.error_subcode ?? null,
    };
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

    // --- Flows and message templates (shop-setup.js) ---

    // data.data: [{ id, name, status }].
    listFlows(wabaId, token) {
      return call("GET", `/${encodeURIComponent(wabaId)}/flows`, { token, query: { fields: "id,name,status", limit: "100" } });
    },

    // A new draft Flow; data.id is its ID.
    createFlow(wabaId, token, name) {
      return call("POST", `/${encodeURIComponent(wabaId)}/flows`, { token, body: { name, categories: ["OTHER"] } });
    },

    // Uploads the Flow's screens; data.validation_errors lists anything Meta doesn't accept.
    uploadFlowJson(flowId, token, json) {
      const form = new FormData();
      form.append("name", "flow.json");
      form.append("asset_type", "FLOW_JSON");
      form.append("file", new Blob([JSON.stringify(json)], { type: "application/json" }), "flow.json");
      return call("POST", `/${encodeURIComponent(flowId)}/assets`, { token, form });
    },

    publishFlow(flowId, token) {
      return call("POST", `/${encodeURIComponent(flowId)}/publish`, { token });
    },

    // Whether Meta lets the account (and its business and our app) send messages, with Meta's reasons
    // and suggested fixes when it doesn't: data.health_status.entities[].errors / additional_info.
    healthStatus(nodeId, token) {
      return call("GET", `/${encodeURIComponent(nodeId)}`, { token, query: { fields: "health_status" } });
    },

    // data.data: [{ name, status, category, language }].
    listTemplates(wabaId, token) {
      return call("GET", `/${encodeURIComponent(wabaId)}/message_templates`, {
        token,
        query: { fields: "name,status,category,language", limit: "100" },
      });
    },

    // Submits a template for Meta's approval; data.status is usually PENDING.
    createTemplate(wabaId, token, { name, language, category, text, example }) {
      return call("POST", `/${encodeURIComponent(wabaId)}/message_templates`, {
        token,
        body: { name, language, category, components: [{ type: "BODY", text, example: { body_text: [example] } }] },
      });
    },
  };
}
