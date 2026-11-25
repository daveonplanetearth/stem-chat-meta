// Offline tests for submitting a connected shop's message templates: it only submits what's missing,
// keeps whatever it managed if something fails, and saves the problem for the WhatsApp tab's Try again.
// (WhatsApp Flows were removed on 25 Nov 2026.) Run: npm test

import assert from "node:assert/strict";
import { createFormsRetry, createShopSetup, formsProblem, formsProblemFrom, saveFormsOutcome } from "./shop-setup.js";
import { openDatabase } from "./store.js";
import { TEMPLATES } from "./templates.js";
import { encryptToken, newTokenKey, parseTokenKeys } from "./tokens.js";

const ok = (data) => ({ ok: true, data, requestId: null, error: null, retryable: false });
const no = (error, retryable = false, extra = {}) => ({ ok: false, data: null, requestId: null, error, retryable, ...extra });

// A pretend WhatsApp account holding `templates`, recording what's asked of it.
function fakeAccount({ templates = [], fail = {} } = {}) {
  const calls = [];
  const meta = {
    async listTemplates() {
      calls.push(["listTemplates"]);
      return fail.listTemplates ?? ok({ data: templates });
    },
    async createTemplate(waba, token, template) {
      calls.push(["createTemplate", template.name, template.example]);
      if (fail.createTemplate?.[template.name]) return fail.createTemplate[template.name];
      templates.push({ name: template.name, language: template.language, status: "PENDING" });
      return ok({ id: `t-${template.name}`, status: "PENDING" });
    },
    async healthStatus(id) {
      calls.push(["healthStatus", id]);
      return fail.health ?? ok({ health_status: { can_send_message: "AVAILABLE", entities: [] } });
    },
    // If anything still asked for Flows, the tests would see it here.
    async listFlows() {
      calls.push(["listFlows"]);
      return ok({ data: [] });
    },
  };
  return { meta, calls, templates };
}

const allTemplateNames = Object.fromEntries(TEMPLATES.map((t) => [t.key, t.name]));
const run = (account) => createShopSetup({ meta: account.meta })({ shopName: "Boulevard Florists", wabaId: "waba-1", token: "t" });

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("a new account gets every template, with the shop's name in the examples, and no Flows", async () => {
  const account = fakeAccount();
  assert.deepEqual(await run(account), { templateNames: allTemplateNames });
  const submitted = account.calls.filter((c) => c[0] === "createTemplate");
  assert.deepEqual(submitted.map((c) => c[1]), TEMPLATES.map((t) => t.name));
  assert.ok(submitted.some((c) => JSON.stringify(c[2]).includes("Boulevard Florists")));
  assert.ok(!account.calls.some((c) => c[0] === "listFlows"), "Flows are never asked for");
});

await test("running again submits nothing new; a template in another language doesn't count", async () => {
  const account = fakeAccount({ templates: [{ name: "customer_follow_up", language: "en_GB" }, { name: "florist_enquiry_alert", language: "en_US" }] });
  await run(account);
  const submitted = account.calls.filter((c) => c[0] === "createTemplate").map((c) => c[1]);
  assert.deepEqual(submitted, ["florist_enquiry_alert"]);
  const again = fakeAccount({ templates: account.templates });
  await run(again);
  assert.equal(again.calls.filter((c) => c[0] === "createTemplate").length, 0);
});

await test("a template Meta won't take: what was done is kept, the error says which, and the account's health is asked for", async () => {
  const account = fakeAccount({
    fail: {
      createTemplate: { florist_enquiry_alert: no("Invalid parameter (code 100)", false, { requestId: "trace-1", code: 100 }) },
      health: ok({ health_status: { can_send_message: "LIMITED", entities: [{ entity_type: "WABA", id: "waba-1", can_send_message: "LIMITED", additional_info: ["Display name not approved."] }] } }),
    },
  });
  const result = await run(account);
  assert.equal(result.templateNames.customerFollowUp, "customer_follow_up");
  assert.equal(result.templateNames.floristAlert, undefined);
  assert.match(result.error, /florist_enquiry_alert: Invalid parameter/);
  assert.equal(result.requestId, "trace-1");
  assert.deepEqual(result.health, [{ entity: "WABA", id: "waba-1", status: "LIMITED", reasons: ["Display name not approved."] }]);
  assert.equal((await run(fakeAccount())).health, undefined, "health is only asked for when something failed");

  const busy = await run(fakeAccount({ fail: { listTemplates: no("An unknown error occurred (code 1)", true) } }));
  assert.equal(busy.retryable, true);
  assert.match(busy.error, /Couldn't list templates/);
});

await test("the saved problem lists Meta's words with trace IDs; problems saved while Flows existed keep only the template ones", async () => {
  const p = formsProblemFrom({ templateNames: {}, error: "Couldn't submit templates: x", problems: [{ error: "florist_enquiry_alert: x", requestId: "tr" }] }, new Date("2026-11-25T10:00:00Z"));
  assert.deepEqual(p, { at: "2026-11-25T10:00:00.000Z", templates: ["florist_enquiry_alert: x [trace tr]"], health: [] });
  assert.equal(formsProblemFrom({ templateNames: allTemplateNames }), null);

  const database = openDatabase(":memory:");
  const shopId = database.createShop({ name: "Boulevard Florists" });
  const kv = (value) => database.forShop(shopId).setKv("forms_problem", JSON.stringify(value));
  kv({ at: "2026-11-23T08:44:00Z", flows: ["Couldn't publish the wedding Flow: (code 139000)"], templates: [], health: [], kind: "verification" });
  assert.equal(formsProblem(database, shopId), null, "only Flow problems: nothing left to show");
  kv({ at: "2026-11-23T08:44:00Z", details: ["Couldn't publish the wedding Flow: x", "order_ready: y"], kind: "payment" });
  assert.deepEqual(formsProblem(database, shopId), { at: "2026-11-23T08:44:00Z", templates: ["order_ready: y"], health: [] });
});

await test("Try again submits the templates with the shop's stored token, saves them, and clears the problem once they're all in", async () => {
  const keys = parseTokenKeys(`k1:${newTokenKey()}`);
  const database = openDatabase(":memory:");
  const shopId = database.createShop({ name: "Boulevard Florists", status: "connected" });
  database.saveConnection({ shopId, wabaId: "waba-1", phoneNumberId: "pn-1", ...encryptToken("EAAB-shop", keys, shopId) });
  const tokens = [];
  const refusing = fakeAccount({ fail: { createTemplate: { florist_enquiry_alert: no("Invalid parameter (code 100)") } } });
  const setUp = createShopSetup({ meta: refusing.meta });
  const retry = createFormsRetry({ database, keys, setUpTemplates: (args) => (tokens.push(args.token), setUp(args)) });

  const first = await retry(shopId);
  assert.deepEqual([first.ok, first.ready], [true, false]);
  assert.deepEqual(first.problem.templates, ["florist_enquiry_alert: Invalid parameter (code 100)"]);
  assert.deepEqual(tokens, ["EAAB-shop"]);
  assert.equal(database.activeConnection(shopId).templateNames.customerFollowUp, "customer_follow_up");
  assert.equal(database.auditLog()[0].action, "forms_retry_failed");

  const fixed = fakeAccount({ templates: refusing.templates });
  const again = await createFormsRetry({ database, keys, setUpTemplates: createShopSetup({ meta: fixed.meta }) })(shopId);
  assert.deepEqual(again, { ok: true, ready: true, problem: null });
  assert.deepEqual(database.activeConnection(shopId).templateNames, allTemplateNames);
  assert.deepEqual(database.activeConnection(shopId).flowIds, {});

  const other = database.createShop({ name: "Other", status: "signed_up" });
  assert.deepEqual(await retry(other), { ok: false, error: "not_connected" });
  let release;
  const slow = createFormsRetry({ database, keys, setUpTemplates: () => new Promise((r) => (release = r)) });
  const pending = slow(shopId);
  assert.deepEqual(await slow(shopId), { ok: false, error: "busy" });
  release({ templateNames: {} });
  await pending;
  saveFormsOutcome(database, shopId, { templateNames: {}, error: "x" });
  assert.deepEqual(formsProblem(database, shopId).templates, ["x"]);
});

console.log(`\n${passed} tests passed`);
