// Everything one shop needs to handle its messages, built from the database: its store and
// settings, its WhatsApp number and decrypted token, its florist phone, Flows and templates,
// and a sender that uses them. The webhook, scheduler and Admin Console all work through this.

import { decryptToken } from "./tokens.js";
import { createSender } from "./whatsapp.js";

// config: app-wide settings from the environment (graphVersion, flowMode, templateLanguage,
// greetingGapHours, allowReset, nudgeAfterMinutes, publicUrl).
// keys: from parseTokenKeys, or null. fetch: replaceable in tests.
export function openShop({ database, shopId, keys, config, fetch = globalThis.fetch }) {
  const store = database.forShop(shopId);
  let settings = store.getSettings() ?? { shopName: database.getShop(shopId).name };

  // The shop's WhatsApp number and token. Without them, messages are saved but can't be sent.
  const connection = database.activeConnection(shopId);
  let accessToken = null;
  let problem = null;
  if (connection?.health === "red") {
    // Meta has disconnected the number: nothing is sent until it's reconnected.
    problem = `Shop ${shopId}'s WhatsApp is disconnected (${connection.problem ?? "unknown reason"})`;
  } else if (connection?.token_encrypted) {
    try {
      if (!keys) throw new Error("TOKEN_KEYS isn't set");
      accessToken = decryptToken({ tokenEncrypted: connection.token_encrypted, keyId: connection.key_id }, keys, shopId);
    } catch (err) {
      problem = `Shop ${shopId} can't send: ${err.message}`;
      console.error(problem);
    }
  }
  const phoneNumberId = connection?.phone_number_id ?? null;
  const flowIds = connection?.flowIds ?? {};
  const templateNames = connection?.templateNames ?? {};
  const floristId = String(settings.floristAlertPhone ?? "").replace(/\D/g, "");

  const { sendOutgoing, fetchMedia, uploadMedia } = createSender({
    store,
    phoneNumberId,
    accessToken,
    floristId,
    templateNames,
    templateLanguage: config.templateLanguage,
    graphVersion: config.graphVersion,
    fetch,
  });

  return {
    shopId,
    store,
    connected: Boolean(phoneNumberId && accessToken),
    problem,
    phoneNumberId,
    shopNumber: connection?.display_number ?? "",
    flowIds,
    templateNames,
    floristId,
    options: {
      greetingGapHours: config.greetingGapHours,
      allowReset: config.allowReset,
      floristEnabled: Boolean(floristId),
      flows: { wedding: flowIds.wedding ?? null, funeral: flowIds.funeral ?? null, mode: config.flowMode },
      followUpTemplate: templateNames.customerFollowUp ?? null,
      templateLanguage: config.templateLanguage,
      nudgeAfterMinutes: config.nudgeAfterMinutes,
      publicUrl: config.publicUrl,
    },
    getSettings: () => settings,
    saveSettings(updated) {
      store.saveSettings(updated);
      settings = updated;
    },
    // The Admin Console's on/off switch, remembered in the database.
    isEnabled: () => store.getKv("whatsapp_enabled") !== "false",
    setEnabled: (on) => store.setKv("whatsapp_enabled", on ? "true" : "false"),
    sendOutgoing,
    fetchMedia,
    uploadMedia,
  };
}
