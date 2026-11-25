// Creates a newly connected shop's message templates on its own WhatsApp account: the set-up job's
// templates step (B2; its step id is still "flows_templates", from when it also made WhatsApp Flows,
// which were removed on 25 Nov 2026 in favour of each shop's own questions in the chat).
// It looks first and only submits what's missing (by name and language), so running it again never
// makes duplicates.

import { TEMPLATES } from "./templates.js";
import { decryptToken } from "./tokens.js";

// A problem from Meta, kept with its codes and trace ID (Meta's support asks for the fbtrace_id).
const problem = (error, reply = {}) => ({ error, code: reply.code ?? null, subcode: reply.subcode ?? null, requestId: reply.requestId ?? null });

// meta: from createMetaClient. Returns setUpTemplates({ shopName, wabaId, token }), which resolves to
// { templateNames }, plus { error, retryable, problems, health } if Meta wouldn't take them all
// (health: what Meta says is wrong with the account). Whatever was done is still returned.
export function createShopSetup({ meta, templateLanguage = "en_GB" }) {
  // What Meta says is stopping the account, its business or our app, in Meta's words with its fixes.
  async function accountHealth(wabaId, token) {
    if (!meta.healthStatus) return [];
    const reply = await meta.healthStatus(wabaId, token);
    if (!reply.ok) return [];
    return (reply.data.health_status?.entities ?? [])
      .filter((e) => e.can_send_message && e.can_send_message !== "AVAILABLE")
      .map((e) => ({
        entity: e.entity_type,
        id: e.id ?? null,
        status: e.can_send_message,
        reasons: [
          ...(e.errors ?? []).map((x) => [x.error_description, x.possible_solution].filter(Boolean).join(" ") + (x.error_code ? ` (code ${x.error_code})` : "")),
          ...[e.additional_info ?? []].flat().map(String),
        ],
      }));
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
          problems.push(problem(`${template.name}: ${created.error}`, created));
          retryable ||= created.retryable;
          continue;
        }
      }
      templateNames[template.key] = template.name;
    }
    return problems.length
      ? { templateNames, error: `Couldn't submit templates: ${problems.map((p) => p.error).join("; ")}`, retryable, problems }
      : { templateNames };
  }

  return async function setUpAll({ shopName, wabaId, token }) {
    const templates = await setUpTemplates(shopName, wabaId, token);
    if (!templates.error) return { templateNames: templates.templateNames };
    const problems = templates.problems ?? [problem(templates.error)];
    return {
      templateNames: templates.templateNames,
      error: templates.error,
      retryable: Boolean(templates.retryable),
      requestId: problems.find((p) => p.requestId)?.requestId ?? null,
      problems,
      health: await accountHealth(wabaId, token),
    };
  };
}

// --- What the shop's WhatsApp tab says about its templates ---

const traced = (x) => `${x.error}${x.requestId ? ` [trace ${x.requestId}]` : ""}`;

// Kept per shop (kv "forms_problem") until a later try works: { at, templates, health }. templates are
// Meta's own words, codes and trace IDs; with health, they're for David only.
export function formsProblemFrom(created, at = new Date()) {
  if (!created.error) return null;
  const templates = created.problems?.length ? created.problems.map(traced) : [created.error];
  return { at: at.toISOString(), templates, health: created.health ?? [] };
}

// Records saved while Flows existed may hold Flow problems too (as flows, or mixed into details): only
// the template problems still matter.
function normalise(p) {
  const templates = p.templates ?? (p.details ?? []).filter((d) => !/ Flows?\b/.test(d));
  return templates.length ? { at: p.at, templates, health: p.health ?? [] } : null;
}

// Saves what was made on the connection, and the problem (or clears it once everything's done).
export function saveFormsOutcome(database, shopId, created, at = new Date()) {
  database.transaction(() => {
    database.setConnectionSetup(shopId, { flowIds: {}, templateNames: created.templateNames ?? {} });
    const p = formsProblemFrom(created, at);
    database.forShop(shopId).setKv("forms_problem", p ? JSON.stringify(p) : null);
  });
}

export function formsProblem(database, shopId) {
  try {
    const saved = JSON.parse(database.forShop(shopId).getKv("forms_problem") ?? "null");
    return saved ? normalise(saved) : null;
  } catch {
    return null;
  }
}

// The Try again button: submits the templates again with the shop's stored token.
// Returns { ok: true, ready, problem } or { ok: false, error: "not_connected" | "busy" }.
export function createFormsRetry({ database, keys, setUpTemplates, now = () => new Date() }) {
  const running = new Set();
  return async function retryForms(shopId) {
    const connection = database.activeConnection(shopId);
    if (!connection?.token_encrypted || connection.health === "red") return { ok: false, error: "not_connected" };
    if (running.has(shopId)) return { ok: false, error: "busy" };
    running.add(shopId);
    try {
      const token = decryptToken({ tokenEncrypted: connection.token_encrypted, keyId: connection.key_id }, keys, shopId);
      const shopName = database.getShop(shopId).name;
      const created = await setUpTemplates({ shopName, wabaId: connection.waba_id, token });
      saveFormsOutcome(database, shopId, created, now());
      const problem = formsProblem(database, shopId);
      database.audit({ shopId, action: problem ? "forms_retry_failed" : "forms_ready", detail: problem ? problem.templates.join(" | ") : null, at: now() });
      return { ok: true, ready: !problem, problem };
    } finally {
      running.delete(shopId);
    }
  };
}
