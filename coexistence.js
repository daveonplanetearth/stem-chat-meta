// Webhooks that only come from numbers shared with the WhatsApp Business app (coexistence, B3),
// apart from message echoes (inbox.js): imported history, contact names, Meta disconnecting or
// reconnecting the number, and template approvals. Shapes follow Meta's webhook reference.

const HISTORY_DECLINED = 2593109;
const NOT_IMPORTED = "📎 A photo, video or file from before Stem Chat (not imported)";
const digits = (value) => String(value ?? "").replace(/\D/g, "");

// value.history: [{ metadata: { phase, chunk_order, progress }, threads: [{ id, messages: [...] }] }],
// or [{ errors: [{ code: 2593109 }] }] when the business chose not to share its history. Meta also
// sends photos from the last 14 days as a "history" change with a top-level messages array: those
// aren't live messages and are left out (history is text only).
// Returns { imported, declined, complete }.
export function importHistory(store, value, now = new Date()) {
  const business = digits(value.metadata?.display_phone_number);
  let imported = 0;
  let declined = false;
  let complete = false;

  for (const chunk of value.history ?? []) {
    if ((chunk.errors ?? []).some((e) => e.code === HISTORY_DECLINED)) declined = true;
    if (chunk.metadata?.progress === 100) complete = true;

    for (const thread of chunk.threads ?? []) {
      const waId = digits(thread.id);
      // One-to-one chats only: a customer's number. Meta leaves group chats out; this makes sure.
      if (!waId || waId !== String(thread.id)) continue;
      for (const message of thread.messages ?? []) {
        if (!message.id) continue;
        const fromShop = business ? digits(message.from) === business : digits(message.from) !== waId;
        const at = message.timestamp ? new Date(Number(message.timestamp) * 1000) : now;
        store.ensureCustomer(waId, at);
        const saved = store.saveMessage({
          id: message.id,
          waId,
          direction: fromShop ? "out" : "in",
          type: "text",
          body: message.type === "text" ? (message.text?.body ?? "") : NOT_IMPORTED,
          at,
          sender: fromShop ? "team" : "customer",
          origin: "history",
        });
        if (saved) imported++;
      }
    }
  }
  return { imported, declined, complete };
}

// value.state_sync: [{ type: "contact", contact: { full_name, first_name, phone_number }, action }].
// "add" is added or edited; "remove" leaves the name we have. Returns how many names were saved.
export function applyContactSync(store, value, now = new Date()) {
  let saved = 0;
  for (const item of value.state_sync ?? []) {
    if (item.type !== "contact" || item.action !== "add") continue;
    const waId = digits(item.contact?.phone_number);
    const name = String(item.contact?.full_name ?? item.contact?.first_name ?? "").trim().slice(0, 100);
    if (!waId || !name) continue;
    store.nameCustomer(waId, name, now);
    saved++;
  }
  return saved;
}

// Which WhatsApp account an account_update is about: Meta puts it in waba_info for partner events
// (where entry.id is the partner's business), and in entry.id otherwise.
export const accountUpdateWaba = (value, entryId) => String(value.waba_info?.waba_id ?? entryId ?? "");

// PARTNER_REMOVED (with disconnection_info.reason) and ACCOUNT_OFFBOARDED: the number is no longer
// connected, so the connection turns red, sending stops and the shop shows Reconnect.
// ACCOUNT_RECONNECTED: it's back. Returns what happened, or null for events that need nothing.
export function applyAccountUpdate(database, shopId, value, { alert = () => {}, now = new Date() } = {}) {
  const connection = database.activeConnection(shopId);
  if (!connection) return null;
  const shop = database.getShop(shopId);

  if (value.event === "PARTNER_REMOVED" || value.event === "ACCOUNT_OFFBOARDED") {
    const reason = value.disconnection_info?.reason ?? value.event;
    const statusBefore = shop.status === "disconnected" ? connection.status_before_problem : shop.status;
    database.transaction(() => {
      database.setConnectionProblem(shopId, { health: "red", problem: reason, statusBefore, at: now });
      database.setShopStatus(shopId, "disconnected");
      database.shopEvent(shopId, "whatsapp_disconnected", now);
      database.audit({ shopId, action: "whatsapp_disconnected", detail: reason, at: now });
    });
    alert("disconnected", shopId, `Meta disconnected the number: ${reason}`);
    return { disconnected: reason };
  }

  if (value.event === "ACCOUNT_RECONNECTED") {
    database.transaction(() => {
      database.setConnectionProblem(shopId, { health: "green", problem: null, statusBefore: null, at: now });
      if (shop.status === "disconnected") database.setShopStatus(shopId, connection.status_before_problem ?? "connected");
      database.shopEvent(shopId, "whatsapp_reconnected", now);
      database.audit({ shopId, action: "whatsapp_reconnected", at: now });
    });
    alert("reconnected", shopId, "the number is connected again");
    return { reconnected: true };
  }
  return null;
}

// Template events that mean a template can't be used: David should look at them.
const TEMPLATE_PROBLEMS = new Set(["REJECTED", "DISABLED", "PAUSED", "LOCKED", "FLAGGED"]);

// value: { event, message_template_name, message_template_language, reason, rejection_info }.
export function applyTemplateStatus(database, shopId, value, { alert = () => {}, now = new Date() } = {}) {
  const connection = database.activeConnection(shopId);
  if (!connection || !value.message_template_name) return null;
  const statuses = { ...connection.templateStatus };
  statuses[value.message_template_name] = {
    status: value.event,
    language: value.message_template_language ?? null,
    reason: value.reason && value.reason !== "NONE" ? value.reason : null,
    at: now.toISOString(),
  };
  database.setTemplateStatus(shopId, statuses);
  if (TEMPLATE_PROBLEMS.has(value.event)) {
    alert("template_problem", shopId, `template ${value.message_template_name} is ${value.event}${value.reason ? ` (${value.reason})` : ""}`);
  }
  return statuses[value.message_template_name];
}
