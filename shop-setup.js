// Creates a newly connected shop's WhatsApp Flows (wedding and funeral enquiry forms) and message
// templates on its own WhatsApp account, the set-up job's flows_templates step (B2). Flows are a
// bonus: Meta only publishes them for verified businesses, and without them the chat asks instead.
// It looks first and only creates what's missing, so running it again never makes duplicates:
// Flows are matched by name (they include the shop's name), templates by name and language.

import { funeralFlowJson, weddingFlowJson } from "./flows.js";
import { TEMPLATES } from "./templates.js";
import { decryptToken } from "./tokens.js";

// Meta's "Blocked by Integrity" when publishing a Flow. Meta doesn't say why; so far it has meant the
// business that owns the WhatsApp account isn't verified, which Meta's health check then reports as
// code 141010 (it can also come with a "Missing payment method" banner in WhatsApp Manager).
const BLOCKED_BY_INTEGRITY = 139000;
const BUSINESS_NOT_VERIFIED = 141010;

export const FLOWS = [
  { key: "wedding", base: "Wedding enquiry", json: weddingFlowJson },
  { key: "funeral", base: "Funeral flowers", json: funeralFlowJson },
];

export const flowName = (base, shopName) => `${base} (${shopName})`.slice(0, 100);

// A problem from Meta, kept with its codes and trace ID (Meta's support asks for the fbtrace_id).
const problem = (error, reply = {}) => ({ error, code: reply.code ?? null, subcode: reply.subcode ?? null, requestId: reply.requestId ?? null });

// meta: from createMetaClient. Returns setUpFlowsAndTemplates({ shopName, wabaId, token }), which
// resolves to { flowIds, templateNames }, plus flowProblems (Flows Meta wouldn't publish) and/or
// { error, retryable, problems } (templates it wouldn't take), and then health: what Meta says is
// wrong with the account. Whatever was done is still returned, so it can be saved.
export function createShopSetup({ meta, templateLanguage = "en_GB" }) {
  async function setUpFlows(shopName, wabaId, token) {
    const flowIds = {};
    const listed = await meta.listFlows(wabaId, token);
    if (!listed.ok) {
      const p = problem(`Couldn't list Flows: ${listed.error}`, listed);
      return { flowIds, error: p.error, retryable: listed.retryable, problems: [p] };
    }

    // Each Flow is tried even if the other one fails, so one refusal doesn't hide another.
    const problems = [];
    let retryable = false;
    const fail = (error, reply) => {
      problems.push(problem(error, reply));
      retryable ||= Boolean(reply?.retryable);
    };
    for (const flow of FLOWS) {
      const name = flowName(flow.base, shopName);
      let found = (listed.data.data ?? []).find((f) => f.name === name);
      if (!found) {
        const created = await meta.createFlow(wabaId, token, name);
        if (!created.ok) {
          fail(`Couldn't create the ${flow.key} Flow: ${created.error}`, created);
          continue;
        }
        found = { id: created.data.id, status: "DRAFT" };
      }
      if (found.status !== "PUBLISHED") {
        if (found.status !== "DRAFT") {
          fail(`The ${flow.key} Flow is ${found.status}`);
          continue;
        }
        // A draft may be left from an earlier, unfinished run: upload its screens again, then publish.
        const uploaded = await meta.uploadFlowJson(found.id, token, flow.json());
        if (!uploaded.ok) {
          fail(`Couldn't upload the ${flow.key} Flow: ${uploaded.error}`, uploaded);
          continue;
        }
        const invalid = uploaded.data.validation_errors ?? [];
        if (invalid.length) {
          fail(`The ${flow.key} Flow has ${invalid.length} problem(s): ${invalid.map((p) => p.message ?? p.error_type).join("; ")}`);
          continue;
        }
        const published = await meta.publishFlow(found.id, token);
        if (!published.ok) {
          fail(`Couldn't publish the ${flow.key} Flow: ${published.error}`, published);
          continue;
        }
      }
      flowIds[flow.key] = found.id;
    }
    return problems.length ? { flowIds, error: problems.map((p) => p.error).join(" | "), retryable, problems } : { flowIds };
  }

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

  // Flows are optional: without them customers are asked the questions in the chat, so a Flow Meta
  // won't publish (usually because the business isn't verified) is kept in flowProblems, not error.
  // error (and the set-up step failing) is for templates only.
  return async function setUpFlowsAndTemplates({ shopName, wabaId, token }) {
    const flows = await setUpFlows(shopName, wabaId, token);
    const templates = await setUpTemplates(shopName, wabaId, token);
    const result = { flowIds: flows.flowIds, templateNames: templates.templateNames };
    if (!flows.error && !templates.error) return result;
    const problems = templates.problems ?? (templates.error ? [problem(templates.error)] : []);
    return {
      ...result,
      ...(flows.error && { flowProblems: flows.problems ?? [problem(flows.error)] }),
      ...(templates.error && {
        error: templates.error,
        retryable: Boolean(templates.retryable),
        requestId: problems.find((p) => p.requestId)?.requestId ?? null,
        problems,
      }),
      health: await accountHealth(wabaId, token),
    };
  };
}

// --- What the shop's WhatsApp tab says about its forms (Flows) and templates ---

const traced = (x) => `${x.error}${x.requestId ? ` [trace ${x.requestId}]` : ""}`;

// Kept per shop (kv "forms_problem") until a later try works: { at, flows, templates, health, kind }.
// flows and templates are Meta's own words, codes and trace IDs; with health, they're for David only.
// The owner is only told about templates, as Flows are optional.
export function formsProblemFrom(created, at = new Date()) {
  const flows = (created.flowProblems ?? []).map(traced);
  const templates = created.error ? (created.problems?.length ? created.problems.map(traced) : [created.error]) : [];
  if (!flows.length && !templates.length) return null;
  const p = { at: at.toISOString(), flows, templates, health: created.health ?? [] };
  return { ...p, kind: formsProblemKind(p) };
}

// A record saved before Flows were optional has one list, details; Flow problems all mention "Flow".
function normalise(p) {
  if (!p.details) return p;
  const { details, ...rest } = p;
  return { ...rest, flows: details.filter((d) => / Flows?\b/.test(d)), templates: details.filter((d) => !/ Flows?\b/.test(d)) };
}

// Why the Flows weren't published, for David: "verification" (Meta's health check says the business
// isn't verified), "blocked" (Meta blocked a Flow, 139000, without saying why) or "other". Worked
// out from the saved text, so an older record is explained the new way too.
export function formsProblemKind({ flows = [], health = [] }) {
  const has = (texts, code) => texts.some((t) => String(t).includes(`code ${code}`));
  if (!flows.length) return null;
  if (has(health.flatMap((h) => h.reasons ?? []), BUSINESS_NOT_VERIFIED)) return "verification";
  if (has(flows, BLOCKED_BY_INTEGRITY)) return "blocked";
  return "other";
}

// Saves what was made on the connection, and the problem (or clears it once everything's done).
export function saveFormsOutcome(database, shopId, created, at = new Date()) {
  database.transaction(() => {
    database.setConnectionSetup(shopId, { flowIds: created.flowIds ?? {}, templateNames: created.templateNames ?? {} });
    const p = formsProblemFrom(created, at);
    database.forShop(shopId).setKv("forms_problem", p ? JSON.stringify(p) : null);
  });
}

export function formsProblem(database, shopId) {
  try {
    const saved = JSON.parse(database.forShop(shopId).getKv("forms_problem") ?? "null");
    if (!saved) return null;
    const p = normalise(saved);
    return { ...p, kind: formsProblemKind(p) };
  } catch {
    return null;
  }
}

// The Try again button: runs the Flows and templates set-up again with the shop's stored token.
// Returns { ok: true, ready, problem } or { ok: false, error: "not_connected" | "busy" }.
export function createFormsRetry({ database, keys, setUpFlowsAndTemplates, now = () => new Date() }) {
  const running = new Set();
  return async function retryForms(shopId) {
    const connection = database.activeConnection(shopId);
    if (!connection?.token_encrypted || connection.health === "red") return { ok: false, error: "not_connected" };
    if (running.has(shopId)) return { ok: false, error: "busy" };
    running.add(shopId);
    try {
      const token = decryptToken({ tokenEncrypted: connection.token_encrypted, keyId: connection.key_id }, keys, shopId);
      const shopName = database.getShop(shopId).name;
      const created = await setUpFlowsAndTemplates({ shopName, wabaId: connection.waba_id, token });
      saveFormsOutcome(database, shopId, created, now());
      const problem = formsProblem(database, shopId);
      database.audit({ shopId, action: problem ? "forms_retry_failed" : "forms_ready", detail: problem ? [...problem.flows, ...problem.templates].join(" | ") : null, at: now() });
      return { ok: true, ready: !problem, problem };
    } finally {
      running.delete(shopId);
    }
  };
}
