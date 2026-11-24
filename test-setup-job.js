// Integration tests for the set-up job (B2): the whole run against recorded-style Meta responses,
// with Meta busy, Meta refusing, the 24-hour sync window passing, and a restart mid-run. Run: npm test

import assert from "node:assert/strict";
import { hashSecret } from "./auth.js";
import { stepLabel } from "./connect.js";
import { SETUP_STEPS, createSetupJob } from "./setup-job.js";
import { formsProblem } from "./shop-setup.js";
import { openDatabase } from "./store.js";
import { decryptToken, encryptToken, newTokenKey, parseTokenKeys } from "./tokens.js";

const keys = parseTokenKeys(`k1:${newTokenKey()}`);
const WABA = "102290129340398";
const ok = (data, requestId = null) => ({ ok: true, data, requestId, error: null, retryable: false });
const busy = { ok: false, data: null, requestId: "trace-busy", error: "An unknown error occurred (code 1)", retryable: true };
const refused = (error) => ({ ok: false, data: null, requestId: "trace-no", error, retryable: false });

// A pretend Meta: each method answers with its queued replies, else the standard success.
function fakeMeta(overrides = {}) {
  const calls = [];
  const queue = Object.fromEntries(Object.entries(overrides).map(([k, v]) => [k, [...v]]));
  const answer = (name, standard) => (...args) => {
    calls.push([name, ...args]);
    return Promise.resolve(queue[name]?.length ? queue[name].shift() : standard(...args));
  };
  return {
    calls,
    client: {
      exchangeCode: answer("exchangeCode", () => ok({ access_token: "EAAB-shop-token", token_type: "bearer" }, "trace-exchange")),
      phoneNumbers: answer("phoneNumbers", () => ok({ data: [{ id: "pn-200", display_phone_number: "+44 7700 900200", verified_name: "Boulevard Florists" }] })),
      subscribeApp: answer("subscribeApp", () => ok({ success: true })),
      startSync: answer("startSync", (pn, token, type) => ok({ request_id: `sync-${type}` })),
    },
  };
}

// A shop whose owner has just finished Meta's pop-up: the attempt is running and its steps queued.
function setup({ meta = fakeMeta(), setUpFlowsAndTemplates = null } = {}) {
  const database = openDatabase(":memory:");
  const shopId = database.createShop({ name: "Boulevard Florists", status: "details_done" });
  const clock = { now: new Date("2026-11-20T10:00:00Z"), advance(s) { this.now = new Date(this.now.getTime() + s * 1000); } };
  const idHash = hashSecret("attempt-1");
  database.createAttempt({ idHash, shopId, previousStatus: "details_done", at: clock.now });
  database.setShopStatus(shopId, "connecting");
  database.useAttempt(idHash, { status: "running", wabaId: WABA, sessionEvent: JSON.stringify({ type: "WA_EMBEDDED_SIGNUP", event: "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING", data: { waba_id: WABA } }), at: clock.now });
  const { tokenEncrypted, keyId } = encryptToken("meta-code", keys, `attempt:${idHash}`);
  database.setAttemptCode(idHash, { codeEncrypted: tokenEncrypted, keyId });
  database.addSetupSteps(idHash, shopId, SETUP_STEPS, clock.now);

  const alerts = [];
  const rebuilt = [];
  const job = createSetupJob({
    database, keys, meta: meta.client, setUpFlowsAndTemplates, now: () => clock.now,
    alert: (kind, id, detail) => alerts.push({ kind, id, detail }),
    onConnected: (id) => rebuilt.push(id),
  });
  const steps = () => database.stepsForAttempt(idHash).map((s) => [s.step, s.status]);
  return { database, shopId, idHash, clock, job, meta, alerts, rebuilt, steps };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("a full run connects the shop, keeps its token encrypted, and logs each step", async () => {
  const s = setup();
  assert.equal(await s.job.runDue(), SETUP_STEPS.length);
  assert.deepEqual(s.meta.calls.map((c) => c[0]), ["exchangeCode", "phoneNumbers", "subscribeApp", "startSync", "startSync"]);
  assert.equal(s.meta.calls[0][1], "meta-code");
  assert.deepEqual(s.meta.calls.slice(3).map((c) => c[3]), ["smb_app_state_sync", "history"]);

  const connection = s.database.activeConnection(s.shopId);
  assert.deepEqual([connection.waba_id, connection.phone_number_id, connection.display_number, connection.verified_name], [WABA, "pn-200", "447700900200", "Boulevard Florists"]);
  assert.equal(decryptToken({ tokenEncrypted: connection.token_encrypted, keyId: connection.key_id }, keys, s.shopId), "EAAB-shop-token");
  assert.equal(connection.deadline_at, "2026-11-21T10:00:00.000Z");

  assert.equal(s.database.getShop(s.shopId).status, "connected");
  assert.deepEqual(s.database.shopEvents(s.shopId).map((e) => e.event), ["connect_finished"]);
  const attempt = s.database.getAttempt(s.idHash);
  assert.deepEqual([attempt.status, attempt.token_encrypted, attempt.code_encrypted], ["finished", null, null]);
  assert.ok(s.steps().every(([, status]) => status === "done"));
  const log = s.database.stepsForAttempt(s.idHash);
  assert.equal(log[0].meta_request_id, "trace-exchange");
  assert.deepEqual(log.slice(3, 5).map((step) => step.meta_request_id), ["sync-smb_app_state_sync", "sync-history"]);
  assert.equal(s.alerts.at(-1).kind, "connected");
  assert.deepEqual(s.rebuilt, [s.shopId]);
});

await test("when Meta is busy a step waits and tries again, then carries on", async () => {
  const s = setup({ meta: fakeMeta({ subscribeApp: [busy] }) });
  await s.job.runDue();
  assert.deepEqual(s.steps()[2], ["subscribe_app", "pending"]);
  assert.equal(await s.job.runDue(), 0, "not before its retry time");
  s.clock.advance(20);
  await s.job.runDue();
  assert.equal(s.database.getShop(s.shopId).status, "connected");
  assert.equal(s.database.stepsForAttempt(s.idHash)[2].attempts, 2);
});

await test("after three tries the job stops: the half-made connection is undone and the shop put back", async () => {
  const s = setup({ meta: fakeMeta({ subscribeApp: [busy, busy, busy] }) });
  await s.job.runDue();
  s.clock.advance(20);
  await s.job.runDue();
  s.clock.advance(90);
  await s.job.runDue();
  assert.deepEqual(s.steps().slice(2, 4), [["subscribe_app", "failed"], ["sync_contacts", "pending"]]);
  assert.equal(s.database.activeConnection(s.shopId), null);
  assert.equal(s.database.getShop(s.shopId).status, "details_done");
  const attempt = s.database.getAttempt(s.idHash);
  assert.equal(attempt.status, "failed");
  assert.equal(attempt.token_encrypted, null);
  assert.match(attempt.error, /^subscribe_app: An unknown error/);
  assert.equal(s.alerts.at(-1).kind, "connect_failed");
  s.clock.advance(3600);
  assert.equal(await s.job.runDue(), 0, "nothing runs after the job has stopped");
});

await test("a failure that won't fix itself stops the job at once, without trying again", async () => {
  const s = setup({ meta: fakeMeta({ exchangeCode: [refused("This authorization code has expired. (code 100)")] }) });
  await s.job.runDue();
  assert.equal(s.meta.calls.length, 1);
  assert.deepEqual(s.steps()[0], ["exchange_code", "failed"]);
  assert.equal(s.database.getShop(s.shopId).status, "details_done");
  assert.match(s.alerts[0].detail, /expired/);
});

await test("a refused sync is logged and David told, but the shop still connects", async () => {
  const s = setup({ meta: fakeMeta({ startSync: [ok({ request_id: "sync-1" }), refused("History sync isn't available (code 2593109)")] }) });
  await s.job.runDue();
  assert.deepEqual(s.steps().slice(3), [["sync_contacts", "done"], ["sync_history", "failed"], ["flows_templates", "done"], ["finish", "done"]]);
  assert.equal(s.database.getShop(s.shopId).status, "connected");
  assert.ok(s.alerts.some((a) => a.kind === "step_failed" && /sync_history/.test(a.detail)));
});

// Meta's reply when the syncs are asked for again for a number onboarded earlier (24 Nov 2026).
const limit = { ok: false, data: null, requestId: "trace-limit", error: "(#4) Application request limit reached (code 4)", retryable: true, code: 4 };

await test("a number connected before: Meta's request limit on the syncs means already imported, so no retries, no ✕ and no alert", async () => {
  const s = setup({ meta: fakeMeta({ startSync: [limit, limit] }) });
  // The same number was connected this morning, then disconnected (npm run disconnect-shop).
  s.database.saveConnection({ shopId: s.shopId, wabaId: WABA, phoneNumberId: "pn-200", tokenEncrypted: null, keyId: null, at: new Date("2026-11-20T08:00:00Z") });
  s.database.disconnect(s.shopId, new Date("2026-11-20T09:00:00Z"));
  await s.job.runDue();
  assert.deepEqual(s.steps().slice(3), [["sync_contacts", "done"], ["sync_history", "done"], ["flows_templates", "done"], ["finish", "done"]]);
  assert.equal(s.meta.calls.filter((c) => c[0] === "startSync").length, 2, "each asked once, not retried");
  assert.ok(!s.alerts.some((a) => a.kind === "step_failed"));
  const contacts = s.database.stepsForAttempt(s.idHash).find((st) => st.step === "sync_contacts");
  assert.equal(contacts.result.skipped, "already_imported");
  assert.equal(stepLabel(contacts), "Syncing contacts (already imported)");
});

await test("a new number refused for the request limit is retried, then fails as before", async () => {
  const s = setup({ meta: fakeMeta({ startSync: [limit, limit, limit] }) });
  await s.job.runDue();
  s.clock.advance(20);
  await s.job.runDue();
  s.clock.advance(90);
  await s.job.runDue();
  assert.equal(s.steps()[3][1], "failed");
  assert.ok(s.alerts.some((a) => a.kind === "step_failed" && /code 4/.test(a.detail)));
});

await test("once the 24-hour window has passed, the syncs aren't attempted", async () => {
  const s = setup({ meta: fakeMeta({ subscribeApp: [busy] }) });
  await s.job.runDue();
  s.clock.advance(25 * 3600);
  await s.job.runDue();
  assert.equal(s.meta.calls.filter((c) => c[0] === "startSync").length, 0);
  assert.deepEqual(s.steps().slice(3, 5), [["sync_contacts", "failed"], ["sync_history", "failed"]]);
  assert.equal(s.database.getShop(s.shopId).status, "connected");
  assert.match(s.alerts.find((a) => a.kind === "step_failed").detail, /24-hour window/);
});

await test("a number already active for another shop stops the job and tells David which shop", async () => {
  const s = setup();
  const other = s.database.createShop({ name: "Petal & Stem", status: "live" });
  s.database.saveConnection({ shopId: other, wabaId: "another-waba", phoneNumberId: "pn-200", tokenEncrypted: "x", keyId: "k1" });
  await s.job.runDue();
  assert.deepEqual(s.steps()[1], ["find_number", "failed"]);
  assert.equal(s.database.connectionForNumber("pn-200").shop_id, other, "the other shop keeps its number");
  assert.equal(s.alerts[0].kind, "number_taken");
  assert.match(s.alerts[0].detail, new RegExp(`shop ${other}`));
});

await test("after a restart mid-step the step runs again, and finished work isn't repeated", async () => {
  const s = setup();
  await s.job.runDue();
  const fresh = setup();
  // Pretend the server stopped after the token arrived but before the step was marked done.
  const first = fresh.database.dueStep(fresh.clock.now);
  fresh.database.claimStep(first.id, fresh.clock.now);
  fresh.database.setAttemptToken(fresh.idHash, encryptToken("EAAB-shop-token", keys, `attempt:${fresh.idHash}`));
  await fresh.job.start(60_000);
  fresh.job.stop();
  assert.equal(fresh.meta.calls.filter((c) => c[0] === "exchangeCode").length, 0, "the code isn't swapped twice");
  assert.equal(fresh.database.getShop(fresh.shopId).status, "connected");
});

await test("the shop's Flows and templates are created and saved on its connection", async () => {
  const made = [];
  const s = setup({
    setUpFlowsAndTemplates: async ({ shopName, wabaId, token }) => {
      made.push([shopName, wabaId, token]);
      return { flowIds: { wedding: "flow-w", funeral: "flow-f" }, templateNames: { customerFollowUp: "customer_follow_up" } };
    },
  });
  await s.job.runDue();
  assert.deepEqual(made, [["Boulevard Florists", WABA, "EAAB-shop-token"]]);
  const connection = s.database.activeConnection(s.shopId);
  assert.deepEqual(connection.flowIds, { wedding: "flow-w", funeral: "flow-f" });
  assert.deepEqual(connection.templateNames, { customerFollowUp: "customer_follow_up" });
  assert.equal(formsProblem(s.database, s.shopId), null, "nothing to flag");
});

await test("if the Flows or templates can't all be made, what was made is kept and the shop still connects", async () => {
  const s = setup({
    setUpFlowsAndTemplates: async () => ({ flowIds: { wedding: "flow-w" }, templateNames: {}, error: "Couldn't submit templates: order_ready: Invalid parameter", retryable: false }),
  });
  await s.job.runDue();
  assert.deepEqual(s.steps().slice(5), [["flows_templates", "failed"], ["finish", "done"]]);
  assert.deepEqual(s.database.activeConnection(s.shopId).flowIds, { wedding: "flow-w" });
  assert.equal(s.database.getShop(s.shopId).status, "connected");
  assert.ok(s.alerts.some((a) => a.kind === "step_failed" && /flows_templates/.test(a.detail)));
  assert.deepEqual(formsProblem(s.database, s.shopId).templates, ["Couldn't submit templates: order_ready: Invalid parameter"], "saved for the WhatsApp tab's notice");
});

await test("a Flow Meta won't publish (139000) doesn't fail the step, as Flows are optional; David is told, with Meta's trace ID on the step", async () => {
  const s = setup({
    setUpFlowsAndTemplates: async () => ({
      flowIds: { funeral: "flow-f" }, templateNames: { customerFollowUp: "customer_follow_up" },
      flowProblems: [{ error: "Couldn't publish the wedding Flow: Integrity requirements not met. (code 139000, subcode 4233020)", code: 139000, subcode: 4233020, requestId: "trace-139" }],
      health: [],
    }),
  });
  await s.job.runDue();
  assert.deepEqual(s.steps().slice(5), [["flows_templates", "done"], ["finish", "done"]]);
  assert.equal(formsProblem(s.database, s.shopId).kind, "blocked");
  assert.ok(s.alerts.some((a) => a.kind === "flows_unpublished" && /139000/.test(a.detail)));
  assert.ok(!s.alerts.some((a) => a.kind === "step_failed"));
  const step = s.database.stepsForAttempt(hashSecret("attempt-1")).find((st) => st.step === "flows_templates");
  assert.equal(step.meta_request_id, "trace-139");
});

console.log(`\n${passed} tests passed`);
