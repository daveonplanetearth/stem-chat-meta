// One-off move of the single-shop demo into the database: settings.json becomes the first
// shop's settings, and the .env WhatsApp values (number, token, Flows, templates) become its
// WhatsApp connection, with the token encrypted. Runs on every start, but each part is skipped
// once it has been done, so after the first run settings.json and those .env values aren't read.

import fs from "node:fs";
import { encryptToken } from "./tokens.js";

const digits = (value) => String(value ?? "").replace(/\D/g, "");

// env: the process environment. keys: from parseTokenKeys, or null if TOKEN_KEYS isn't set.
// Returns { shopId, imported: [what was moved this time], ignored: [.env values no longer read] }.
export function importDemoShop({ database, settingsPath, bundledSettingsPath, env, keys, now = new Date() }) {
  const imported = [];
  const ignored = [];
  const hasWhatsAppValues = Boolean(env.PHONE_NUMBER_ID && env.ACCESS_TOKEN);

  const settingsFile = settingsPath && fs.existsSync(settingsPath) ? settingsPath : bundledSettingsPath;
  const fileSettings = () => JSON.parse(fs.readFileSync(settingsFile, "utf8"));

  const shopId = database.firstShopId(database.listShops().length ? undefined : fileSettings().shopName, now);
  const store = database.forShop(shopId);

  if (!store.getSettings()) {
    const floristAlertPhone = digits(env.FLORIST_PHONE);
    store.saveSettings({ ...fileSettings(), ...(floristAlertPhone ? { floristAlertPhone } : {}) }, now);
    imported.push(`shop settings from ${settingsFile}${floristAlertPhone ? " and FLORIST_PHONE" : ""}`);
  } else if (env.FLORIST_PHONE) {
    ignored.push("FLORIST_PHONE");
  }

  const connection = database.activeConnection(shopId);
  if (!connection && hasWhatsAppValues) {
    if (!env.WABA_ID) throw new Error("Add WABA_ID to .env so the demo number can be moved into the database");
    if (!keys) throw new Error("Set TOKEN_KEYS in .env so the WhatsApp token can be stored encrypted (see .env.example)");
    const { tokenEncrypted, keyId } = encryptToken(env.ACCESS_TOKEN, keys, shopId);
    database.saveConnection({
      shopId,
      wabaId: env.WABA_ID,
      phoneNumberId: env.PHONE_NUMBER_ID,
      displayNumber: digits(env.SHOP_WHATSAPP_NUMBER) || null,
      tokenEncrypted,
      keyId,
      at: now,
      flowIds: { wedding: env.WEDDING_FLOW_ID || null, funeral: env.FUNERAL_FLOW_ID || null },
      templateNames: {
        floristAlert: env.FLORIST_ALERT_TEMPLATE || null,
        customerFollowUp: env.CUSTOMER_FOLLOWUP_TEMPLATE || null,
      },
    });
    imported.push("the WhatsApp number, encrypted token, Flows and templates from .env");
  } else if (connection) {
    const stillSet = [
      "PHONE_NUMBER_ID", "ACCESS_TOKEN", "WABA_ID", "SHOP_WHATSAPP_NUMBER",
      "WEDDING_FLOW_ID", "FUNERAL_FLOW_ID", "FLORIST_ALERT_TEMPLATE", "CUSTOMER_FOLLOWUP_TEMPLATE",
    ].filter((name) => env[name]);
    ignored.push(...stillSet);
  }

  return { shopId, imported, ignored };
}
