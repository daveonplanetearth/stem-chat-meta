// Pretends to be Meta: posts a signed customer message to your local server's webhook, for the
// shop on the given phone number ID. Lets you try several shops without real WhatsApp numbers.
// Run: npm run test-message -- <phone-number-id> "Message text" [customer number] [customer name]
// Uses APP_SECRET and PORT from .env, and SERVER_URL if set (default http://localhost:PORT).

import crypto from "node:crypto";

const [phoneNumberId, text, from = "447700900555", name = "Test Customer"] = process.argv.slice(2);
if (!phoneNumberId || !text) {
  console.error('Usage: npm run test-message -- <phone-number-id> "Message text" [customer number] [customer name]');
  process.exit(1);
}
if (!process.env.APP_SECRET) {
  console.error("Set APP_SECRET in .env first");
  process.exit(1);
}

const body = JSON.stringify({
  object: "whatsapp_business_account",
  entry: [
    {
      id: "test",
      changes: [
        {
          field: "messages",
          value: {
            messaging_product: "whatsapp",
            metadata: { display_phone_number: "test", phone_number_id: phoneNumberId },
            contacts: [{ wa_id: from, profile: { name } }],
            messages: [
              {
                from,
                id: `wamid.test-${Date.now()}`,
                timestamp: String(Math.floor(Date.now() / 1000)),
                type: "text",
                text: { body: text },
              },
            ],
          },
        },
      ],
    },
  ],
});

const url = `${process.env.SERVER_URL || `http://localhost:${process.env.PORT || 3000}`}/webhook`;
const signature = "sha256=" + crypto.createHmac("sha256", process.env.APP_SECRET).update(body).digest("hex");
const response = await fetch(url, {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Hub-Signature-256": signature },
  body,
});
console.log(`${response.status} from ${url}. Check the server log to see which shop handled it.`);
