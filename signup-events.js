// Reads the messages Meta's Embedded Signup pop-up sends the page (type "WA_EMBEDDED_SIGNUP").
// Tolerant on purpose: only what's needed is read, the raw event is always kept, and anything
// unrecognised counts as a failure so it's never mistaken for success.
//   FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING  data.waba_id (coexistence: the number stays on the app)
//   FINISH                                   data.waba_id, data.phone_number_id (a number moved to the API)
//   CANCEL                                   data.current_step
//   ERROR                                    data.error_message, data.error_code, data.session_id

// Returns { outcome: "finished", wabaId, phoneNumberId? } | { outcome: "cancelled", step }
// | { outcome: "error", message, code, sessionId } | { outcome: "unknown" }.
export function parseSignupEvent(raw) {
  let event = raw;
  if (typeof raw === "string") {
    try {
      event = JSON.parse(raw);
    } catch {
      return { outcome: "unknown" };
    }
  }
  if (!event || typeof event !== "object" || event.type !== "WA_EMBEDDED_SIGNUP") return { outcome: "unknown" };
  const data = event.data && typeof event.data === "object" ? event.data : {};
  const text = (value) => (typeof value === "string" || typeof value === "number" ? String(value).slice(0, 200) : null);

  switch (event.event) {
    case "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING":
    case "FINISH": {
      const wabaId = text(data.waba_id);
      if (!wabaId || !/^\d+$/.test(wabaId)) return { outcome: "unknown" };
      return { outcome: "finished", wabaId, phoneNumberId: text(data.phone_number_id), coexistence: event.event !== "FINISH" };
    }
    case "CANCEL":
      return { outcome: "cancelled", step: text(data.current_step) };
    case "ERROR":
      return { outcome: "error", message: text(data.error_message) ?? "Meta reported an error", code: text(data.error_code), sessionId: text(data.session_id) };
    default:
      return { outcome: "unknown" };
  }
}
