// Feature flags, set once at start-up from the environment (server.js), and read by the pages.
// whatsapp: show WhatsApp in Stem Chat's pages (FEATURE_WHATSAPP; on unless set to "false"). With it
// off, Stem Chat looks Instagram-only: no WhatsApp card on Channels, no WhatsApp rows on the dashboard,
// no WhatsApp conversations in the inbox, and no WhatsApp in the wording. Behind the pages, WhatsApp
// webhooks are still handled as before for any shop whose number is connected.

export const features = { whatsapp: true };

export function setFeatures(next) {
  Object.assign(features, next);
}

// What Stem Chat answers, in the pages' wording.
export const channelsName = () => (features.whatsapp ? "WhatsApp and Instagram" : "Instagram");
