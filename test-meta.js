// Offline tests for the Graph API calls that connect a shop's WhatsApp. Uses recorded-style Meta
// responses, so nothing reaches Meta. Run: npm test

import assert from "node:assert/strict";
import { createMetaClient } from "./meta.js";

// A pretend Meta that answers each request with the next reply in `replies`.
function fakeMeta(replies) {
  const requests = [];
  const fetch = async (url, init) => {
    requests.push({ url: new URL(url), method: init.method, auth: init.headers.Authorization, body: typeof init.body === "string" ? JSON.parse(init.body) : null, form: init.body instanceof FormData ? init.body : null });
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return {
      ok: reply.status < 400,
      status: reply.status,
      json: async () => reply.body,
      headers: new Map(Object.entries(reply.headers ?? {})),
    };
  };
  return { requests, client: createMetaClient({ appId: "app-1", appSecret: "secret-1", fetch }) };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("the Embedded Signup code is swapped for the shop's token with the app's ID and secret", async () => {
  const meta = fakeMeta([{ status: 200, body: { access_token: "EAAB-shop-token", token_type: "bearer" } }]);
  const result = await meta.client.exchangeCode("code-123");
  assert.equal(result.ok, true);
  assert.equal(result.data.access_token, "EAAB-shop-token");
  const [request] = meta.requests;
  assert.equal(request.method, "GET");
  assert.equal(request.url.pathname, "/v23.0/oauth/access_token");
  assert.deepEqual(Object.fromEntries(request.url.searchParams), { client_id: "app-1", client_secret: "secret-1", code: "code-123" });
  assert.equal(request.auth, undefined);
});

await test("the phone number is looked up, the app subscribed and the syncs started with the shop's token", async () => {
  const meta = fakeMeta([
    { status: 200, body: { data: [{ id: "pn-1", display_phone_number: "+44 7700 900200", verified_name: "Boulevard Florists" }] } },
    { status: 200, body: { success: true } },
    { status: 200, body: { messaging_product: "whatsapp", request_id: "sync-contacts-1" } },
    { status: 200, body: { messaging_product: "whatsapp", request_id: "sync-history-1" } },
  ]);
  const numbers = await meta.client.phoneNumbers("waba-1", "shop-token");
  assert.equal(numbers.data.data[0].id, "pn-1");
  assert.equal((await meta.client.subscribeApp("waba-1", "shop-token")).data.success, true);
  assert.equal((await meta.client.startSync("pn-1", "shop-token", "smb_app_state_sync")).data.request_id, "sync-contacts-1");
  assert.equal((await meta.client.startSync("pn-1", "shop-token", "history")).data.request_id, "sync-history-1");

  assert.deepEqual(
    meta.requests.map((r) => [r.method, r.url.pathname, r.auth]),
    [
      ["GET", "/v23.0/waba-1/phone_numbers", "Bearer shop-token"],
      ["POST", "/v23.0/waba-1/subscribed_apps", "Bearer shop-token"],
      ["POST", "/v23.0/pn-1/smb_app_data", "Bearer shop-token"],
      ["POST", "/v23.0/pn-1/smb_app_data", "Bearer shop-token"],
    ]
  );
  assert.equal(meta.requests[0].url.searchParams.get("fields"), "id,display_phone_number,verified_name");
  assert.deepEqual(meta.requests[2].body, { messaging_product: "whatsapp", sync_type: "smb_app_state_sync" });
  assert.deepEqual(meta.requests[3].body, { messaging_product: "whatsapp", sync_type: "history" });
});

await test("Meta being busy or unreachable is worth retrying; a bad token or request isn't", async () => {
  const meta = fakeMeta([
    { status: 500, body: { error: { message: "An unknown error occurred", code: 1, fbtrace_id: "trace-500" } } },
    { status: 400, body: { error: { message: "Too many calls", code: 80007, fbtrace_id: "trace-rate" } } },
    { status: 400, body: { error: { message: "Temporary problem", code: 100, is_transient: true } } },
    Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }),
    { status: 400, body: { error: { message: "Invalid OAuth access token", code: 190, fbtrace_id: "trace-190" } } },
    { status: 400, body: { error: { message: "Invalid parameter", error_user_msg: "This code has expired.", code: 100 } } },
  ]);
  const busy = await meta.client.subscribeApp("waba-1", "t");
  assert.deepEqual([busy.ok, busy.retryable, busy.requestId], [false, true, "trace-500"]);
  assert.equal((await meta.client.subscribeApp("waba-1", "t")).retryable, true);
  assert.equal((await meta.client.subscribeApp("waba-1", "t")).retryable, true);
  const unreachable = await meta.client.subscribeApp("waba-1", "t");
  assert.deepEqual([unreachable.retryable, unreachable.error], [true, "Couldn't reach Meta: ENOTFOUND"]);

  const badToken = await meta.client.subscribeApp("waba-1", "t");
  assert.deepEqual([badToken.retryable, badToken.error], [false, "Invalid OAuth access token (code 190)"]);
  const expired = await meta.client.exchangeCode("old");
  assert.equal(expired.error, "This code has expired. (code 100)");
  assert.equal(expired.retryable, false);
});

await test("Flows and templates are listed, created, uploaded and published with the shop's token", async () => {
  const meta = fakeMeta([
    { status: 200, body: { data: [] } },
    { status: 200, body: { id: "flow-1" } },
    { status: 200, body: { success: true, validation_errors: [] } },
    { status: 200, body: { success: true } },
    { status: 200, body: { data: [] } },
    { status: 200, body: { id: "t-1", status: "PENDING", category: "UTILITY" } },
  ]);
  await meta.client.listFlows("waba-1", "t");
  assert.equal((await meta.client.createFlow("waba-1", "t", "Wedding enquiry (Boulevard)")).data.id, "flow-1");
  await meta.client.uploadFlowJson("flow-1", "t", { version: "6.3", screens: [] });
  await meta.client.publishFlow("flow-1", "t");
  await meta.client.listTemplates("waba-1", "t");
  await meta.client.createTemplate("waba-1", "t", { name: "order_ready", language: "en_GB", category: "UTILITY", text: "Hi {{1}}", example: ["Emma"] });

  assert.deepEqual(meta.requests.map((r) => [r.method, r.url.pathname]), [
    ["GET", "/v23.0/waba-1/flows"],
    ["POST", "/v23.0/waba-1/flows"],
    ["POST", "/v23.0/flow-1/assets"],
    ["POST", "/v23.0/flow-1/publish"],
    ["GET", "/v23.0/waba-1/message_templates"],
    ["POST", "/v23.0/waba-1/message_templates"],
  ]);
  assert.deepEqual(meta.requests[1].body, { name: "Wedding enquiry (Boulevard)", categories: ["OTHER"] });
  assert.deepEqual(meta.requests[5].body, {
    name: "order_ready", language: "en_GB", category: "UTILITY",
    components: [{ type: "BODY", text: "Hi {{1}}", example: { body_text: [["Emma"]] } }],
  });
  assert.equal(meta.requests[2].body, null, "the Flow's screens go as a form upload, not JSON");
  assert.equal(meta.requests[2].form.get("asset_type"), "FLOW_JSON");
  assert.equal(JSON.parse(await meta.requests[2].form.get("file").text()).version, "6.3");
});

await test("Meta's error code, subcode and trace ID are kept, and the account's health can be asked for", async () => {
  const meta = fakeMeta([
    { status: 400, body: { error: { message: "Blocked by Integrity", error_user_msg: "Integrity requirements not met.", code: 139000, error_subcode: 4233020, fbtrace_id: "trace-139" } } },
    { status: 200, body: { id: "waba-1", health_status: { can_send_message: "AVAILABLE", entities: [] } } },
  ]);
  const refused = await meta.client.publishFlow("flow-1", "t");
  assert.equal(refused.error, "Integrity requirements not met. (code 139000, subcode 4233020)");
  assert.equal(refused.code, 139000);
  assert.equal(refused.subcode, 4233020);
  assert.equal(refused.requestId, "trace-139");
  assert.equal(refused.retryable, false);

  await meta.client.healthStatus("waba-1", "t");
  assert.equal(meta.requests[1].url.pathname, "/v23.0/waba-1");
  assert.equal(meta.requests[1].url.searchParams.get("fields"), "health_status");
  assert.equal(meta.requests[1].auth, "Bearer t");
});

console.log(`\n${passed} tests passed`);
