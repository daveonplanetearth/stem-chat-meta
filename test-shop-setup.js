// Offline tests for creating a connected shop's Flows and templates: it only makes what's missing,
// finishes what an earlier run left half-done, and keeps whatever it managed if something fails.
// Run: npm test

import assert from "node:assert/strict";
import { createFormsRetry, createShopSetup, flowName, formsProblem, formsProblemFrom, saveFormsOutcome } from "./shop-setup.js";
import { openDatabase } from "./store.js";
import { TEMPLATES } from "./templates.js";
import { encryptToken, newTokenKey, parseTokenKeys } from "./tokens.js";

const ok = (data) => ({ ok: true, data, requestId: null, error: null, retryable: false });
const no = (error, retryable = false) => ({ ok: false, data: null, requestId: null, error, retryable });

// A pretend WhatsApp account holding `flows` and `templates`, recording what's asked of it.
function fakeAccount({ flows = [], templates = [], fail = {} } = {}) {
  const calls = [];
  let nextId = 1;
  const meta = {
    async listFlows() {
      calls.push(["listFlows"]);
      return fail.listFlows ?? ok({ data: flows });
    },
    async createFlow(waba, token, name) {
      calls.push(["createFlow", name]);
      const flow = { id: `flow-${nextId++}`, name, status: "DRAFT" };
      flows.push(flow);
      return ok({ id: flow.id });
    },
    async uploadFlowJson(id, token, json) {
      calls.push(["uploadFlowJson", id, json.version]);
      return fail.uploadFlowJson ?? ok({ success: true, validation_errors: [] });
    },
    // fail.publishFlow: { "Wedding": reply } refuses the Flow whose name starts with that.
    async publishFlow(id) {
      calls.push(["publishFlow", id]);
      const flow = flows.find((f) => f.id === id);
      const refusal = Object.entries(fail.publishFlow ?? {}).find(([start]) => flow.name.startsWith(start));
      if (refusal) return refusal[1];
      flow.status = "PUBLISHED";
      return ok({ success: true });
    },
    async healthStatus(id) {
      calls.push(["healthStatus", id]);
      return fail.health ?? ok({ health_status: { can_send_message: "AVAILABLE", entities: [] } });
    },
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
  };
  return { meta, calls, flows, templates };
}

const allTemplateNames = Object.fromEntries(TEMPLATES.map((t) => [t.key, t.name]));
const run = (account) => createShopSetup({ meta: account.meta })({ shopName: "Boulevard Florists", wabaId: "waba-1", token: "t" });

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("a new account gets both Flows, uploaded and published, and every template", async () => {
  const account = fakeAccount();
  const result = await run(account);
  assert.deepEqual(result, { flowIds: { wedding: "flow-1", funeral: "flow-2" }, templateNames: allTemplateNames });
  assert.deepEqual(account.flows.map((f) => [f.name, f.status]), [
    ["Wedding enquiry (Boulevard Florists)", "PUBLISHED"],
    ["Funeral flowers (Boulevard Florists)", "PUBLISHED"],
  ]);
  assert.equal(account.calls.filter((c) => c[0] === "createTemplate").length, TEMPLATES.length);
  const followUp = account.calls.find((c) => c[0] === "createTemplate" && c[1] === "customer_follow_up");
  assert.deepEqual(followUp[2], ["Emma", "Boulevard Florists"], "examples use the shop's name");
});

await test("running again makes nothing new", async () => {
  const account = fakeAccount();
  await run(account);
  const before = account.calls.length;
  const again = await run(account);
  assert.deepEqual(again.flowIds, { wedding: "flow-1", funeral: "flow-2" });
  assert.deepEqual(account.calls.slice(before).map((c) => c[0]), ["listFlows", "listTemplates"]);
});

await test("a draft left by an earlier run is uploaded again and published, not duplicated", async () => {
  const account = fakeAccount({ flows: [{ id: "old-draft", name: flowName("Wedding enquiry", "Boulevard Florists"), status: "DRAFT" }] });
  const result = await run(account);
  assert.equal(result.flowIds.wedding, "old-draft");
  assert.deepEqual(account.calls.filter((c) => c[1] === "old-draft").map((c) => c[0]), ["uploadFlowJson", "publishFlow"]);
  assert.equal(account.calls.filter((c) => c[0] === "createFlow").length, 1, "only the funeral Flow is new");
});

await test("templates already on the account in this language aren't submitted again", async () => {
  const account = fakeAccount({ templates: [{ name: "customer_follow_up", language: "en_GB" }, { name: "florist_enquiry_alert", language: "en_US" }] });
  await run(account);
  const submitted = account.calls.filter((c) => c[0] === "createTemplate").map((c) => c[1]);
  assert.ok(!submitted.includes("customer_follow_up"));
  assert.ok(submitted.includes("florist_enquiry_alert"), "a different language doesn't count");
});

await test("Meta refusing a Flow or a template keeps what was made; only templates are an error, as Flows are optional", async () => {
  const badFlow = fakeAccount({ fail: { uploadFlowJson: ok({ validation_errors: [{ error_type: "INVALID_PROPERTY", message: "Bad screen" }] }) } });
  const flowResult = await run(badFlow);
  assert.deepEqual(flowResult.flowIds, {});
  assert.match(flowResult.flowProblems[0].error, /wedding Flow has 1 problem\(s\): Bad screen/);
  assert.equal(flowResult.error, undefined, "the chat asks the questions instead");
  assert.deepEqual(flowResult.templateNames, allTemplateNames, "templates are still done");

  const badTemplate = fakeAccount({ fail: { createTemplate: { florist_enquiry_alert: no("Invalid parameter (code 100)") } } });
  const templateResult = await run(badTemplate);
  assert.deepEqual(templateResult.flowIds, { wedding: "flow-1", funeral: "flow-2" });
  assert.equal(templateResult.templateNames.floristAlert, undefined);
  assert.equal(templateResult.templateNames.customerFollowUp, "customer_follow_up");
  assert.match(templateResult.error, /florist_enquiry_alert: Invalid parameter/);
  assert.equal(templateResult.flowProblems, undefined);
});

await test("Meta being busy with templates is passed on as worth retrying", async () => {
  const account = fakeAccount({ fail: { listTemplates: no("An unknown error occurred (code 1)", true) } });
  const result = await run(account);
  assert.equal(result.retryable, true);
  assert.match(result.error, /Couldn't list templates/);
});

// Meta's refusal to publish a Flow on a new account whose business isn't verified, as recorded on 23 Nov 2026.
const blocked = { ok: false, data: null, requestId: "trace-139", error: "Integrity requirements not met. (code 139000, subcode 4233020)", retryable: false, code: 139000, subcode: 4233020 };

await test("a Flow Meta won't publish doesn't stop the other one; its codes and the account's health are kept", async () => {
  const account = fakeAccount({
    fail: {
      publishFlow: { Wedding: blocked },
      health: ok({ health_status: { can_send_message: "LIMITED", entities: [
        { entity_type: "WABA", id: "waba-1", can_send_message: "LIMITED", additional_info: ["Your display name has not been approved yet."] },
        { entity_type: "APP", id: "app-1", can_send_message: "AVAILABLE" },
      ] } }),
    },
  });
  const result = await run(account);
  assert.deepEqual(result.flowIds, { funeral: "flow-2" }, "the funeral Flow is still published");
  assert.deepEqual(result.templateNames, allTemplateNames);
  assert.deepEqual(result.flowProblems, [{ error: "Couldn't publish the wedding Flow: Integrity requirements not met. (code 139000, subcode 4233020)", code: 139000, subcode: 4233020, requestId: "trace-139" }]);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.health, [{ entity: "WABA", id: "waba-1", status: "LIMITED", reasons: ["Your display name has not been approved yet."] }]);

  const p = formsProblemFrom(result, new Date("2026-11-23T08:44:00Z"));
  assert.equal(p.kind, "blocked", "Meta blocked it, and its health check gave no reason");
  assert.deepEqual(p.flows, ["Couldn't publish the wedding Flow: Integrity requirements not met. (code 139000, subcode 4233020) [trace trace-139]"]);
  assert.deepEqual(p.templates, []);
  assert.equal(formsProblemFrom({ flowIds: {}, templateNames: {}, flowProblems: [{ error: "Couldn't list Flows: x", code: 100 }] }).kind, "other");
  const t = formsProblemFrom({ flowIds: {}, templateNames: {}, error: "Couldn't submit templates: x", problems: [{ error: "order_ready: x", requestId: "tr" }] });
  assert.deepEqual([t.kind, t.flows, t.templates], [null, [], ["order_ready: x [trace tr]"]], "templates alone: the Flows are fine");
  assert.equal(formsProblemFrom({ flowIds: {}, templateNames: {} }), null);
  assert.ok(account.calls.some(([c]) => c === "healthStatus"));
  assert.equal((await run(fakeAccount())).health, undefined, "health is only asked for when something failed");
});

await test("when Meta's health check says the business isn't verified, that's the explanation, even for a problem saved earlier", async () => {
  // Meta's reply for Boulevard on 23 Nov 2026 (the number was put in a new, unverified portfolio).
  const account = fakeAccount({
    fail: {
      publishFlow: { Wedding: blocked, Funeral: blocked },
      health: ok({ health_status: { can_send_message: "LIMITED", entities: [
        { entity_type: "BUSINESS", id: "1537330778220000", can_send_message: "LIMITED", errors: [{ error_code: 141010, error_description: "The Business has not passed business verification.", possible_solution: "Visit business settings and start or resolve the business verification request." }] },
      ] } }),
    },
  });
  const p = formsProblemFrom(await run(account));
  assert.equal(p.kind, "verification");
  assert.deepEqual(p.health[0].reasons, ["The Business has not passed business verification. Visit business settings and start or resolve the business verification request. (code 141010)"]);

  // Saved before Flows were optional, with one list of details and as "payment": read back, the
  // Flow problems are told apart from template ones, and it's explained as verification.
  const database = openDatabase(":memory:");
  const shopId = database.createShop({ name: "Boulevard Florists" });
  const { flows, templates, ...rest } = p;
  database.forShop(shopId).setKv("forms_problem", JSON.stringify({ ...rest, details: [...flows, "order_ready: x"], kind: "payment" }));
  const old = formsProblem(database, shopId);
  assert.equal(old.kind, "verification");
  assert.deepEqual(old.flows, flows);
  assert.deepEqual(old.templates, ["order_ready: x"]);
});

await test("Try again uses the shop's stored token, saves what's made, and clears the problem once it all works", async () => {
  const keys = parseTokenKeys(`k1:${newTokenKey()}`);
  const database = openDatabase(":memory:");
  const shopId = database.createShop({ name: "Boulevard Florists", status: "connected" });
  database.saveConnection({ shopId, wabaId: "waba-1", phoneNumberId: "pn-1", ...encryptToken("EAAB-shop", keys, shopId) });
  const tokens = [];
  const account = fakeAccount({ fail: { publishFlow: { Wedding: blocked } } });
  const setUp = createShopSetup({ meta: account.meta });
  const retry = createFormsRetry({ database, keys, setUpFlowsAndTemplates: (args) => (tokens.push(args.token), setUp(args)) });

  const first = await retry(shopId);
  assert.equal(first.ok, true);
  assert.equal(first.ready, false);
  assert.equal(first.problem.kind, "blocked");
  assert.deepEqual(tokens, ["EAAB-shop"]);
  assert.deepEqual(database.activeConnection(shopId).flowIds, { funeral: "flow-2" });
  assert.equal(database.auditLog()[0].action, "forms_retry_failed");

  // The business is verified: the wedding draft left behind is uploaded again and published.
  const fixed = fakeAccount({ flows: account.flows, templates: account.templates });
  const again = await createFormsRetry({ database, keys, setUpFlowsAndTemplates: createShopSetup({ meta: fixed.meta }) })(shopId);
  assert.deepEqual(again, { ok: true, ready: true, problem: null });
  assert.deepEqual(database.activeConnection(shopId).flowIds, { wedding: "flow-1", funeral: "flow-2" });
  assert.equal(formsProblem(database, shopId), null);
  assert.ok(!fixed.calls.some(([c, name]) => c === "createFlow"), "no duplicate Flows");

  // Not connected, or already trying: refused.
  const other = database.createShop({ name: "Other", status: "signed_up" });
  assert.deepEqual(await retry(other), { ok: false, error: "not_connected" });
  let release;
  const slow = createFormsRetry({ database, keys, setUpFlowsAndTemplates: () => new Promise((r) => (release = r)) });
  const pending = slow(shopId);
  assert.deepEqual(await slow(shopId), { ok: false, error: "busy" });
  release({ flowIds: {}, templateNames: {} });
  await pending;
  saveFormsOutcome(database, shopId, { flowIds: {}, templateNames: {}, error: "x" });
  assert.deepEqual(formsProblem(database, shopId).templates, ["x"]);
});

console.log(`\n${passed} tests passed`);
