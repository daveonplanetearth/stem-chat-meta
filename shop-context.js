// Everything one shop needs to handle its messages, built from the database: its store and
// settings, its WhatsApp number and Instagram account with their decrypted tokens, its florist
// phone and templates, and a sender that uses them (each message goes out on its customer's
// channel). The webhook, scheduler and Admin Console all work through this.

import { createInstagramSender, isInstagramKey } from "./instagram.js";
import { decryptToken } from "./tokens.js";
import { createSender } from "./whatsapp.js";

// config: app-wide settings from the environment (graphVersion, templateLanguage,
// greetingGapHours, allowReset, nudgeAfterMinutes, publicUrl), and instagram: the Instagram client
// (instagram.js), or null if Instagram isn't set up on this server.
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
  const templateNames = connection?.templateNames ?? {};
  const floristId = String(settings.floristAlertPhone ?? "").replace(/\D/g, "");

  // The shop's Instagram account, if connected. Its token is bound to "instagram:<shop ID>".
  const instagram = database.activeInstagram(shopId);
  let instagramToken = null;
  let instagramProblem = null;
  if (instagram?.health === "red") {
    instagramProblem = `Shop ${shopId}'s Instagram is disconnected (${instagram.problem ?? "unknown reason"})`;
  } else if (instagram?.token_encrypted) {
    try {
      if (!keys) throw new Error("TOKEN_KEYS isn't set");
      instagramToken = decryptToken({ tokenEncrypted: instagram.token_encrypted, keyId: instagram.key_id }, keys, `instagram:${shopId}`);
    } catch (err) {
      instagramProblem = `Shop ${shopId} can't send on Instagram: ${err.message}`;
      console.error(instagramProblem);
    }
  }
  const instagramSender = createInstagramSender({
    store,
    igUserId: instagram?.ig_user_id ?? null,
    accessToken: instagramToken,
    client: config.instagram ?? null,
  });

  const whatsapp = createSender({
    store,
    phoneNumberId,
    accessToken,
    floristId,
    templateNames,
    templateLanguage: config.templateLanguage,
    graphVersion: config.graphVersion,
    fetch,
  });
  const { fetchMedia, uploadMedia } = whatsapp;
  // Each message goes out on its customer's channel: "ig-" customers on Instagram, the rest on WhatsApp.
  const sendOutgoing = (reply, defaultTo) => {
    const to = reply.to ?? defaultTo;
    return isInstagramKey(to) ? instagramSender.sendOutgoing(reply, to) : whatsapp.sendOutgoing(reply, defaultTo);
  };

  return {
    shopId,
    store,
    connected: Boolean(phoneNumberId && accessToken),
    problem,
    instagramAccountId: instagram?.ig_user_id ?? null,
    instagramConnected: Boolean(instagram && instagramToken),
    instagramProblem,
    instagramProfile: instagramSender.profile,
    instagramKeepPhoto: instagramSender.keepPhoto,
    // For comment keywords and publishing (keywords.js, publishing.js): the account and its token.
    instagramApi:
      instagram && instagramToken && config.instagram
        ? { client: config.instagram, igUserId: instagram.ig_user_id, username: instagram.username ?? null, token: instagramToken, permissions: instagram.permissions ? instagram.permissions.split(",") : null }
        : null,
    phoneNumberId,
    shopNumber: connection?.display_number ?? "",
    templateNames,
    floristId,
    options: {
      greetingGapHours: config.greetingGapHours,
      allowReset: config.allowReset,
      floristEnabled: Boolean(floristId),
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
