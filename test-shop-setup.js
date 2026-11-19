// Offline tests for creating a connected shop's Flows and templates: it only makes what's missing,
// finishes what an earlier run left half-done, and keeps whatever it managed if something fails.
// Run: npm test

import assert from "node:assert/strict";
import { createShopSetup, flowName } from "./shop-setup.js";
import { TEMPLATES } from "./templates.js";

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
    async publishFlow(id) {
      calls.push(["publishFlow", id]);
      flows.find((f) => f.id === id).status = "PUBLISHED";
      return ok({ success: true });
    },
    async listTemplates() {
      calls.push(["listTemplates"]);
      return ok({ data: templates });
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
  const account = fakeAccount({ templates: [{ name: "customer_follow_up", language: "en_GB" }, { name: "order_ready", language: "en_US" }] });
  await run(account);
  const submitted = account.calls.filter((c) => c[0] === "createTemplate").map((c) => c[1]);
  assert.ok(!submitted.includes("customer_follow_up"));
  assert.ok(submitted.includes("order_ready"), "a different language doesn't count");
});

await test("Meta refusing a Flow or a template keeps what was made and says what wasn't", async () => {
  const badFlow = fakeAccount({ fail: { uploadFlowJson: ok({ validation_errors: [{ error_type: "INVALID_PROPERTY", message: "Bad screen" }] }) } });
  const flowResult = await run(badFlow);
  assert.deepEqual(flowResult.flowIds, {});
  assert.match(flowResult.error, /wedding Flow has 1 problem\(s\): Bad screen/);
  assert.equal(flowResult.retryable, false);
  assert.deepEqual(flowResult.templateNames, allTemplateNames, "templates are still done");

  const badTemplate = fakeAccount({ fail: { createTemplate: { order_ready: no("Invalid parameter (code 100)") } } });
  const templateResult = await run(badTemplate);
  assert.deepEqual(templateResult.flowIds, { wedding: "flow-1", funeral: "flow-2" });
  assert.equal(templateResult.templateNames.orderReady, undefined);
  assert.equal(templateResult.templateNames.customerFollowUp, "customer_follow_up");
  assert.match(templateResult.error, /order_ready: Invalid parameter/);
});

await test("Meta being busy is passed on as worth retrying", async () => {
  const account = fakeAccount({ fail: { listFlows: no("An unknown error occurred (code 1)", true) } });
  const result = await run(account);
  assert.equal(result.retryable, true);
  assert.match(result.error, /Couldn't list Flows/);
});

console.log(`\n${passed} tests passed`);
