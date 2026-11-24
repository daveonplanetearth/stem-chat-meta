// Offline tests for connecting a shop's WhatsApp: reading Embedded Signup's events, and the
// connect/start, connect and status endpoints. Run: npm test

import assert from "node:assert/strict";
import { hashSecret } from "./auth.js";
import { handleConnect } from "./connect.js";
import { renderConnectPage } from "./connect-page.js";
import { SETUP_STEPS } from "./setup-job.js";
import { parseSignupEvent } from "./signup-events.js";
import { openDatabase } from "./store.js";
import { decryptToken, newTokenKey, parseTokenKeys } from "./tokens.js";

const keys = parseTokenKeys(`k1:${newTokenKey()}`);
const finish = (wabaId = "123456789") => ({ type: "WA_EMBEDDED_SIGNUP", event: "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING", data: { waba_id: wabaId } });

// A shop whose owner is signed in, and a way to call the endpoints as them.
function setup({ status = "details_done" } = {}) {
  const database = openDatabase(":memory:");
  const shopId = database.createShop({ name: "Boulevard", status });
  const ownerId = database.createUser({ shopId, email: "sally@example.co.uk", role: "owner" });
  const alerts = [];
  const clock = { now: new Date("2026-11-20T10:00:00Z") };
  const ctx = {
    database,
    keys,
    signupConfig: { appId: "app-1", configId: "config-1", graphVersion: "v23.0", extras: { setup: {} } },
    alert: (kind, id, detail) => alerts.push({ kind, id, detail }),
    now: () => clock.now,
  };
  const session = { user: database.getUser(ownerId) };
  // callWith(extra, …): the same, with more on ctx (e.g. retryForms).
  async function callWith(extra, method, path, body, as = session, forShop = shopId) {
    const res = { status: null, body: null, writeHead(s) { this.status = s; }, end(b) { this.body = b; } };
    const req = { method };
    const handled = await handleConnect({
      req, res, url: new URL(`http://localhost${path}`), readBody: async () => Buffer.from(body ? JSON.stringify(body) : ""),
      session: as, shopId: forShop, ctx: { ...ctx, ...extra },
    });
    return { handled, status: res.status, json: res.body ? JSON.parse(res.body) : null };
  }
  const call = (...args) => callWith({}, ...args);
  return { database, shopId, alerts, clock, call, callWith, session };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("Embedded Signup events: finish, cancel and error are read; anything else is unknown", () => {
  assert.deepEqual(parseSignupEvent(finish("102290129340398")), { outcome: "finished", wabaId: "102290129340398", phoneNumberId: null, coexistence: true });
  assert.equal(parseSignupEvent(JSON.stringify(finish())).outcome, "finished");
  assert.deepEqual(
    parseSignupEvent({ type: "WA_EMBEDDED_SIGNUP", event: "FINISH", data: { waba_id: "1", phone_number_id: "2", business_id: "3" } }),
    { outcome: "finished", wabaId: "1", phoneNumberId: "2", coexistence: false }
  );
  assert.deepEqual(parseSignupEvent({ type: "WA_EMBEDDED_SIGNUP", event: "CANCEL", data: { current_step: "PHONE_NUMBER_SETUP" } }), { outcome: "cancelled", step: "PHONE_NUMBER_SETUP" });
  assert.deepEqual(
    parseSignupEvent({ type: "WA_EMBEDDED_SIGNUP", event: "ERROR", data: { error_message: "Something went wrong", error_code: 524126, session_id: "s1", timestamp: "1" } }),
    { outcome: "error", message: "Something went wrong", code: "524126", sessionId: "s1" }
  );
  for (const odd of [null, "not json", {}, { type: "OTHER" }, { type: "WA_EMBEDDED_SIGNUP", event: "NEW_THING" }, { type: "WA_EMBEDDED_SIGNUP", event: "FINISH", data: {} }, { type: "WA_EMBEDDED_SIGNUP", event: "FINISH", data: { waba_id: "<script>" } }]) {
    assert.equal(parseSignupEvent(odd).outcome, "unknown", JSON.stringify(odd));
  }
});

await test("start gives the page a one-time attempt and the pop-up's settings, and marks the shop connecting", async () => {
  const { database, shopId, call } = setup();
  const r = await call("POST", "/api/whatsapp/connect/start");
  assert.equal(r.status, 200);
  assert.match(r.json.attemptId, /^[\w-]{32}$/);
  assert.deepEqual(r.json.signup, { appId: "app-1", configId: "config-1", graphVersion: "v23.0", extras: { setup: {} } });
  assert.equal(database.getShop(shopId).status, "connecting");
  assert.equal(database.getAttempt(hashSecret(r.json.attemptId)).previous_status, "details_done");
  assert.deepEqual(database.shopEvents(shopId).map((e) => e.event), ["connect_started"]);
  assert.equal((await call("POST", "/api/whatsapp/connect/start")).json.error, "in_progress");
});

await test("a finished pop-up queues the set-up job, with Meta's code stored encrypted", async () => {
  const { database, call } = setup();
  const { attemptId } = (await call("POST", "/api/whatsapp/connect/start")).json;
  const r = await call("POST", "/api/whatsapp/connect", { attemptId, code: "meta-code-1", event: finish() });
  assert.deepEqual(r.json, { ok: true, outcome: "running" });

  const idHash = hashSecret(attemptId);
  const attempt = database.getAttempt(idHash);
  assert.deepEqual([attempt.status, attempt.waba_id], ["running", "123456789"]);
  assert.ok(!attempt.code_encrypted.includes("meta-code-1"));
  assert.equal(decryptToken({ tokenEncrypted: attempt.code_encrypted, keyId: attempt.code_key_id }, keys, `attempt:${idHash}`), "meta-code-1");
  assert.equal(JSON.parse(attempt.session_event).event, "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING");
  assert.deepEqual(database.stepsForAttempt(idHash).map((s) => s.step), SETUP_STEPS);
  assert.equal((await call("POST", "/api/whatsapp/connect", { attemptId, code: "again", event: finish() })).json.error, "expired");
});

await test("cancelling puts the shop back where it was; Meta's errors fail it and alert David", async () => {
  const cancel = setup();
  const one = (await cancel.call("POST", "/api/whatsapp/connect/start")).json.attemptId;
  const r = await cancel.call("POST", "/api/whatsapp/connect", { attemptId: one, event: { type: "WA_EMBEDDED_SIGNUP", event: "CANCEL", data: { current_step: "WABA_SETUP" } } });
  assert.deepEqual(r.json, { ok: true, outcome: "cancelled" });
  assert.equal(cancel.database.getShop(cancel.shopId).status, "details_done");
  assert.equal(cancel.database.getAttempt(hashSecret(one)).status, "cancelled");

  const fail = setup({ status: "disconnected" });
  const two = (await fail.call("POST", "/api/whatsapp/connect/start")).json.attemptId;
  const f = await fail.call("POST", "/api/whatsapp/connect", { attemptId: two, event: { type: "WA_EMBEDDED_SIGNUP", event: "ERROR", data: { error_message: "Boom", error_code: 1 } } });
  assert.equal(f.json.outcome, "failed");
  assert.doesNotMatch(f.json.message, /Boom/, "Meta's wording isn't shown to the owner");
  assert.equal(fail.database.getShop(fail.shopId).status, "disconnected");
  assert.match(fail.database.getAttempt(hashSecret(two)).error, /Boom/);
  assert.equal(fail.alerts[0].kind, "connect_failed");

  const odd = setup();
  const three = (await odd.call("POST", "/api/whatsapp/connect/start")).json.attemptId;
  assert.equal((await odd.call("POST", "/api/whatsapp/connect", { attemptId: three, code: "c", event: { type: "WA_EMBEDDED_SIGNUP", event: "SOMETHING_NEW" } })).json.outcome, "failed");
});

await test("an account already active for another shop is refused without naming that shop", async () => {
  const { database, shopId, alerts, call } = setup();
  const other = database.createShop({ name: "Petal & Stem", status: "live" });
  database.saveConnection({ shopId: other, wabaId: "123456789", phoneNumberId: "pn-other", tokenEncrypted: "x", keyId: "k1" });
  const { attemptId } = (await call("POST", "/api/whatsapp/connect/start")).json;
  const r = await call("POST", "/api/whatsapp/connect", { attemptId, code: "c", event: finish("123456789") });
  assert.equal(r.json.error, "number_taken");
  assert.doesNotMatch(r.json.message, /Petal/);
  assert.equal(alerts[0].kind, "number_taken");
  assert.match(alerts[0].detail, new RegExp(`shop ${other}`));
  assert.equal(database.getShop(shopId).status, "details_done");
});

await test("attempts expire after 30 minutes, belong to one shop, and only owners can connect", async () => {
  const { database, shopId, clock, call } = setup();
  const { attemptId } = (await call("POST", "/api/whatsapp/connect/start")).json;
  clock.now = new Date(clock.now.getTime() + 31 * 60 * 1000);
  assert.equal((await call("POST", "/api/whatsapp/connect", { attemptId, code: "c", event: finish() })).json.error, "expired");
  assert.equal((await call("POST", "/api/whatsapp/connect/start")).status, 200, "a stale attempt can be replaced");

  const otherShop = database.createShop({ name: "Other", status: "details_done" });
  const admin = { user: database.getUser(database.createUser({ email: "david@example.com", role: "super_admin" })) };
  assert.equal((await call("POST", "/api/whatsapp/connect/start", null, admin)).json.error, "owners_only");
  const sallyElsewhere = await call("POST", "/api/whatsapp/connect/start", null, undefined, otherShop);
  assert.equal(sallyElsewhere.json.error, "owners_only");
  assert.equal(database.getShop(shopId).status, "connecting");
});

await test("a shop that hasn't signed up, or is already connected, can't start", async () => {
  assert.equal((await setup({ status: "invited" }).call("POST", "/api/whatsapp/connect/start")).json.error, "not_ready");
  const connected = setup({ status: "live" });
  connected.database.saveConnection({ shopId: connected.shopId, wabaId: "w", phoneNumberId: "p", tokenEncrypted: "x", keyId: "k1" });
  assert.equal((await connected.call("POST", "/api/whatsapp/connect/start")).json.error, "already_connected");
});

await test("after Meta disconnects the number, the owner can reconnect: the old connection is retired", async () => {
  const s = setup({ status: "disconnected" });
  s.database.saveConnection({ shopId: s.shopId, wabaId: "w1", phoneNumberId: "p1", tokenEncrypted: "x", keyId: "k1" });
  s.database.setConnectionProblem(s.shopId, { health: "red", problem: "PRIMARY_INACTIVITY", statusBefore: "live" });
  const r = await s.call("POST", "/api/whatsapp/connect/start");
  assert.equal(r.status, 200);
  assert.equal(s.database.activeConnection(s.shopId), null, "the red connection is retired, its token deleted");
  assert.equal(s.database.connectionForNumber("p1"), null);
  assert.equal(s.database.getAttempt(hashSecret(r.json.attemptId)).previous_status, "disconnected");
});

await test("npm run disconnect-shop removes the connection so the owner can connect again", async () => {
  const { disconnectShop } = await import("./disconnect-shop.js");
  const s = setup({ status: "connected" });
  s.database.saveConnection({ shopId: s.shopId, wabaId: "w1", phoneNumberId: "p1", tokenEncrypted: "x", keyId: "k1" });
  assert.deepEqual(disconnectShop(s.database, s.shopId), { found: true, disconnected: true, attemptCancelled: false, status: "signed_up" });
  assert.equal(s.database.activeConnection(s.shopId), null, "the connection is retired, its token deleted");
  assert.equal(s.database.auditLog()[0].action, "whatsapp_disconnected");
  assert.equal((await s.call("POST", "/api/whatsapp/connect/start")).status, 200);

  // A pop-up that was opened and closed (the shop stuck on connecting) is cancelled too.
  assert.equal(disconnectShop(s.database, s.shopId).attemptCancelled, true);
  assert.equal(s.database.latestAttempt(s.shopId).status, "cancelled");
  assert.equal((await s.call("POST", "/api/whatsapp/connect/start")).status, 200, "no 30-minute wait");

  // A set-up job still running, a live shop without --force, and an unknown shop are refused.
  const running = setup();
  const r = (await running.call("POST", "/api/whatsapp/connect/start")).json;
  await running.call("POST", "/api/whatsapp/connect", { attemptId: r.attemptId, code: "c", event: finish() });
  assert.equal(disconnectShop(running.database, running.shopId).refused, "setup_running");
  const live = setup({ status: "live" });
  assert.equal(disconnectShop(live.database, live.shopId).refused, "live");
  assert.equal(live.database.getShop(live.shopId).status, "live");
  assert.equal(disconnectShop(live.database, live.shopId, { force: true }).status, "signed_up");
  assert.equal(disconnectShop(live.database, 99).found, false);
});

await test("status shows the stage, the connection and each set-up step's progress", async () => {
  const { call } = setup();
  assert.deepEqual((await call("GET", "/api/whatsapp/status")).json, { shopStatus: "details_done", connection: null, attempt: null });
  const { attemptId } = (await call("POST", "/api/whatsapp/connect/start")).json;
  await call("POST", "/api/whatsapp/connect", { attemptId, code: "c", event: finish() });
  const status = (await call("GET", "/api/whatsapp/status")).json;
  assert.equal(status.shopStatus, "connecting");
  assert.equal(status.attempt.status, "running");
  assert.deepEqual(status.attempt.steps[0], { step: "exchange_code", label: "Connecting", status: "pending" });
  assert.equal(status.attempt.steps.length, SETUP_STEPS.length);
});

await test("start is refused while Embedded Signup isn't set up on the server", async () => {
  const s = setup();
  const r = await (async () => {
    const res = { status: null, body: null, writeHead(st) { this.status = st; }, end(b) { this.body = b; } };
    await handleConnect({
      req: { method: "POST" }, res, url: new URL("http://localhost/api/whatsapp/connect/start"), readBody: async () => Buffer.from(""),
      session: s.session, shopId: s.shopId,
      ctx: { database: s.database, keys, signupConfig: { appId: "", configId: "" } },
    });
    return { status: res.status, json: JSON.parse(res.body) };
  })();
  assert.equal(r.status, 503);
  assert.equal(r.json.error, "not_configured");
  assert.equal(s.database.getShop(s.shopId).status, "details_done");
});

const page = (state) => renderConnectPage({ settings: { shopName: "Boulevard <Florists>" }, shopStatus: "details_done", connection: null, attempt: null, configured: true, isOwner: true, ...state });

await test("the Connect page explains what happens and shows the button to the owner", () => {
  const html = page({});
  assert.match(html, /id="connect"/);
  assert.match(html, /180 days of past chats/);
  assert.match(html, /Broadcast lists become read-only/);
  assert.match(html, /WhatsApp for Windows isn't supported/);
  assert.ok(!html.includes("Boulevard <Florists>"), "the shop name is escaped");
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(script), "the page's script is valid JavaScript");
  assert.match(script, /connect\.facebook\.net\/en_US\/sdk\.js/);
  assert.match(script, /facebook\\\.com\$/, "only messages from Facebook are read");
});

await test("the Connect page: not set up, not the owner, connecting, connected, and after a failed or cancelled try", () => {
  assert.match(page({ configured: false }), /isn't set up on this server yet/);
  assert.doesNotMatch(page({ configured: false }), /id="connect"/);
  assert.match(page({ isOwner: false }), /Only the shop's owner can connect/);
  const running = page({ shopStatus: "connecting", attempt: { status: "running" }, steps: [{ label: "Connecting", status: "done" }, { label: "Syncing contacts", status: "running" }] });
  assert.match(running, /id="progress"/);
  assert.match(running, /<li class="done">Connecting<\/li><li class="running">Syncing contacts<\/li>/);
  const connected = page({ shopStatus: "connected", connection: { display_number: "447700900200", verified_name: "Boulevard Florists", connected_at: "2026-11-20T10:00:00Z" } });
  assert.match(connected, /\+447700900200/);
  assert.doesNotMatch(connected, /id="connect"/);
  assert.match(page({ attempt: { status: "failed" } }), /couldn't finish connecting last time/);
  assert.match(page({ attempt: { status: "cancelled" } }), /you can connect any time/);
});

await test("the Connect page explains a disconnection and offers Reconnect", () => {
  const html = page({
    shopStatus: "disconnected",
    connection: { health: "red", problem: "PRIMARY_INACTIVITY", display_number: "447700900200", connected_at: "2026-11-20T10:00:00Z" },
  });
  assert.match(html, /Disconnected/);
  assert.match(html, /hasn't been opened for a while/);
  assert.match(html, /<button id="connect" type="button">Reconnect WhatsApp<\/button>/);
  assert.match(page({ shopStatus: "disconnected", connection: { health: "red", problem: "SOMETHING_NEW" } }), /Meta disconnected the shop's number/);
  assert.match(page({ isOwner: false, shopStatus: "disconnected", connection: { health: "red", problem: "CHANGE_NUMBER" } }), /number changed[\s\S]*Only the shop's owner/);
});

await test("Try again for the forms: the owner and the super-admin can, others can't, and the shop is rebuilt", async () => {
  const s = setup({ status: "connected" });
  const tried = [];
  const rebuilt = [];
  const outcomes = [{ ok: true, ready: false }, { ok: false, error: "busy" }, { ok: true, ready: true }];
  const call = (as) => s.callWith({ retryForms: async (id) => (tried.push(id), outcomes.shift()), onFormsChanged: (id) => rebuilt.push(id) }, "POST", "/api/whatsapp/forms/retry", {}, as);

  assert.deepEqual((await call()).json, { ok: true, ready: false });
  assert.equal((await call()).json.error, "busy");
  const admin = { user: s.database.getUser(s.database.createUser({ email: "david@example.com", role: "super_admin" })) };
  assert.deepEqual((await call(admin)).json, { ok: true, ready: true });
  assert.deepEqual(tried, [s.shopId, s.shopId, s.shopId]);
  assert.deepEqual(rebuilt, [s.shopId, s.shopId]);

  const stranger = { user: s.database.getUser(s.database.createUser({ shopId: s.database.createShop({ name: "Other" }), email: "x@example.com", role: "owner" })) };
  assert.equal((await call(stranger)).status, 403);
  s.database.setShopStatus(s.shopId, "connecting");
  assert.equal((await call()).json.error, "in_progress");
  assert.equal((await s.call("POST", "/api/whatsapp/forms/retry")).json.error, "not_configured", "no retry on this server");
});

await test("Flows are optional: the owner just sees how enquiries are handled; why they're missing is for the super-admin", () => {
  const connected = { display_number: "447700900200", connected_at: "2026-11-23T08:43:43Z", flowIds: { funeral: "f" } };
  const blocked = { at: "2026-11-23T08:44:12Z", kind: "verification", flows: ["Couldn't publish the wedding Flow: Integrity requirements not met. (code 139000, subcode 4233020) [trace trace-139]"], templates: [], health: [] };
  const owner = page({ shopStatus: "connected", connection: connected, formsProblem: blocked });
  assert.match(owner, /Wedding and funeral enquiries: customers are asked a few quick questions in the chat/);
  assert.doesNotMatch(owner, /forms-problem|forms-details|id="retry-forms"|verif|139000|trace-139/, "nothing for the florist to fix");

  const admin = page({ isOwner: false, shopStatus: "connected", connection: connected, formsProblem: { ...blocked, health: [{ entity: "BUSINESS", status: "LIMITED", reasons: ["Not <verified> (code 141010)"] }] } });
  assert.match(admin, /Set-up details \(only you see this\)[\s\S]*Flows: not published\. Meta won't publish them because the business isn't verified/);
  assert.match(admin, /code 139000, subcode 4233020\) \[trace trace-139\]/);
  assert.match(admin, /BUSINESS LIMITED: Not &lt;verified&gt; \(code 141010\)/);
  assert.match(admin, /id="retry-forms"/, "the super-admin can try again");
  assert.doesNotMatch(admin, /forms-problem/, "no warning: Flows are a bonus");
  assert.match(page({ isOwner: false, shopStatus: "connected", connection: { ...connected, flowIds: {} } }), /Flows: not published\. Not tried yet\./);

  const ready = page({ shopStatus: "connected", connection: { ...connected, flowIds: { wedding: "w", funeral: "f" } } });
  assert.match(ready, /customers fill in a short WhatsApp form/);
  assert.doesNotMatch(ready, /id="retry-forms"|forms-problem/);

  // Templates Meta wouldn't take are still flagged to the owner, who can try again.
  const templates = { ...blocked, kind: null, flows: [], templates: ["order_ready: Invalid parameter (code 100)"] };
  const ownerTemplates = page({ shopStatus: "connected", connection: { ...connected, flowIds: { wedding: "w", funeral: "f" } }, formsProblem: templates });
  assert.match(ownerTemplates, /Some message templates weren't accepted[\s\S]*id="retry-forms"/);
  assert.doesNotMatch(ownerTemplates, /order_ready/);
  const adminTemplates = page({ isOwner: false, shopStatus: "connected", connection: { ...connected, flowIds: { wedding: "w", funeral: "f" } }, formsProblem: templates });
  assert.equal(adminTemplates.match(/id="retry-forms"/g).length, 1, "one Try again button");
  assert.match(adminTemplates, /<details id="forms-details" open>[\s\S]*order_ready: Invalid parameter/);
});

console.log(`\n${passed} tests passed`);
