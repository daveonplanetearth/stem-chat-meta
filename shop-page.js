// The demo florist website, served at /shop.
// A saved copy of the Fleurs front page (fleurs-home.html) with a floating "Chat with us" WhatsApp button.
// Images, styles and links load from the real site through a <base> tag.

import { readFileSync } from "node:fs";

const FLEURS_URL = "https://www.fleursflorist.co.uk/";
const page = readFileSync(new URL("./fleurs-home.html", import.meta.url), "utf8");

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// whatsappNumber: the shop's number in international format, digits only, e.g. 15551234567
export function shopPage(settings, whatsappNumber) {
  const digits = String(whatsappNumber ?? "").replace(/\D/g, "");
  const chatLink = digits ? `https://wa.me/${digits}?text=${encodeURIComponent("Hello")}` : "#";

  const warning = digits
    ? ""
    : `<p class="wa-warning">Set SHOP_WHATSAPP_NUMBER in .env to make the WhatsApp link work.</p>`;

  const button = `
<style>
  .wa-chat { position: fixed; right: 20px; bottom: 20px; z-index: 10000; display: inline-flex; align-items: center; gap: 10px;
    background: #25D366; color: #fff !important; padding: 14px 22px; border-radius: 999px; text-decoration: none !important;
    font: 600 17px/1 system-ui, -apple-system, "Segoe UI", sans-serif; box-shadow: 0 4px 14px rgba(0,0,0,0.25); }
  .wa-chat:hover, .wa-chat:focus { background: #1ebe5b; color: #fff; }
  .wa-chat svg { width: 24px; height: 24px; fill: currentColor; }
  .wa-warning { position: fixed; left: 16px; right: 16px; bottom: 84px; z-index: 10000; margin: 0; background: #fff3cd; color: #664d03;
    padding: 10px; border-radius: 8px; font: 14px system-ui, sans-serif; text-align: center; }
  @media (max-width: 480px) { .wa-chat { right: 16px; bottom: 16px; padding: 12px 18px; font-size: 16px; } }
</style>
${warning}
<a class="wa-chat" href="${escapeHtml(chatLink)}" aria-label="Chat with us on WhatsApp">
  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.75.46 3.45 1.32 4.95L2.05 22l5.25-1.38a9.9 9.9 0 0 0 4.74 1.21h.01c5.46 0 9.91-4.45 9.91-9.91A9.85 9.85 0 0 0 12.04 2zm5.8 14.08c-.25.69-1.44 1.32-2 1.4-.51.08-1.15.11-1.86-.12-.43-.13-.98-.32-1.68-.62-2.96-1.28-4.89-4.26-5.04-4.46-.15-.2-1.2-1.6-1.2-3.05s.76-2.16 1.03-2.46c.27-.3.59-.37.79-.37h.57c.18 0 .43-.07.67.51.25.59.84 2.04.91 2.19.07.15.12.32.02.52-.1.2-.15.32-.3.49-.15.17-.31.38-.45.52-.15.15-.3.31-.13.6.17.3.77 1.27 1.65 2.05 1.14 1.01 2.09 1.33 2.39 1.48.3.15.47.12.64-.07.17-.2.74-.86.94-1.16.2-.3.4-.25.67-.15.27.1 1.73.82 2.03.97.3.15.49.22.57.35.07.12.07.71-.18 1.4z"/></svg>
  Chat with us
</a>
`;

  return page
    .replace("<head>", `<head><base href="${FLEURS_URL}">`)
    .replace("</body>", `${button}</body>`);
}
