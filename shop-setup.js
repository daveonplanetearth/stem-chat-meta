// Creates a newly connected shop's WhatsApp Flows (wedding and funeral enquiry forms) and message
// templates on its own WhatsApp account, the set-up job's flows_templates step (B2).
// It looks first and only creates what's missing, so running it again never makes duplicates:
// Flows are matched by name (they include the shop's name), templates by name and language.

import { funeralFlowJson, weddingFlowJson } from "./flows.js";
import { TEMPLATES } from "./templates.js";

export const FLOWS = [
  { key: "wedding", base: "Wedding enquiry", json: weddingFlowJson },
  { key: "funeral", base: "Funeral flowers", json: funeralFlowJson },
];

export const flowName = (base, shopName) => `${base} (${shopName})`.slice(0, 100);

// meta: from createMetaClient. Returns setUpFlowsAndTemplates({ shopName, wabaId, token }), which
// resolves to { flowIds, templateNames }, plus { error, retryable } if anything couldn't be done
// (whatever was done is still returned, so it can be saved).
export function createShopSetup({ meta, templateLanguage = "en_GB" }) {
  async function setUpFlows(shopName, wabaId, token) {
    const flowIds = {};
    const listed = await meta.listFlows(wabaId, token);
    if (!listed.ok) return { flowIds, error: `Couldn't list Flows: ${listed.error}`, retryable: listed.retryable };

    for (const flow of FLOWS) {
      const name = flowName(flow.base, shopName);
      let found = (listed.data.data ?? []).find((f) => f.name === name);
      if (!found) {
        const created = await meta.createFlow(wabaId, token, name);
        if (!created.ok) return { flowIds, error: `Couldn't create the ${flow.key} Flow: ${created.error}`, retryable: created.retryable };
        found = { id: created.data.id, status: "DRAFT" };
      }
      if (found.status !== "PUBLISHED") {
        if (found.status !== "DRAFT") return { flowIds, error: `The ${flow.key} Flow is ${found.status}`, retryable: false };
        // A draft may be left from an earlier, unfinished run: upload its screens again, then publish.
        const uploaded = await meta.uploadFlowJson(found.id, token, flow.json());
        if (!uploaded.ok) return { flowIds, error: `Couldn't upload the ${flow.key} Flow: ${uploaded.error}`, retryable: uploaded.retryable };
        const problems = uploaded.data.validation_errors ?? [];
        if (problems.length) {
          return { flowIds, error: `The ${flow.key} Flow has ${problems.length} problem(s): ${problems.map((p) => p.message ?? p.error_type).join("; ")}`, retryable: false };
        }
        const published = await meta.publishFlow(found.id, token);
        if (!published.ok) return { flowIds, error: `Couldn't publish the ${flow.key} Flow: ${published.error}`, retryable: published.retryable };
      }
      flowIds[flow.key] = found.id;
    }
    return { flowIds };
  }

  async function setUpTemplates(shopName, wabaId, token) {
    const templateNames = {};
    const listed = await meta.listTemplates(wabaId, token);
    if (!listed.ok) return { templateNames, error: `Couldn't list templates: ${listed.error}`, retryable: listed.retryable };
    const existing = new Set((listed.data.data ?? []).filter((t) => t.language === templateLanguage).map((t) => t.name));

    const problems = [];
    let retryable = false;
    for (const template of TEMPLATES) {
      if (!existing.has(template.name)) {
        const created = await meta.createTemplate(wabaId, token, {
          name: template.name,
          language: templateLanguage,
          category: template.category,
          text: template.text,
          example: template.example(shopName),
        });
        if (!created.ok) {
          problems.push(`${template.name}: ${created.error}`);
          retryable ||= created.retryable;
          continue;
        }
      }
      templateNames[template.key] = template.name;
    }
    return problems.length ? { templateNames, error: `Couldn't submit templates: ${problems.join("; ")}`, retryable } : { templateNames };
  }

  return async function setUpFlowsAndTemplates({ shopName, wabaId, token }) {
    const flows = await setUpFlows(shopName, wabaId, token);
    const templates = await setUpTemplates(shopName, wabaId, token);
    const errors = [flows.error, templates.error].filter(Boolean);
    return {
      flowIds: flows.flowIds,
      templateNames: templates.templateNames,
      ...(errors.length ? { error: errors.join(" | "), retryable: Boolean(flows.retryable || templates.retryable) } : {}),
    };
  };
}
