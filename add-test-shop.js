// Adds a second shop for testing several shops side by side, with a made-up WhatsApp number
// and token, so messages to it are routed and saved but replies can't really be sent.
// Run: npm run add-test-shop   (optional: -- "Shop name" phone-number-id)
// Running it again with the same phone number ID does nothing.

import fs from "node:fs";
import { openDatabase } from "./store.js";
import { encryptToken, parseTokenKeys } from "./tokens.js";

const [name = "Test Shop", phoneNumberId = "test-shop-2"] = process.argv.slice(2);

if (!process.env.TOKEN_KEYS) {
  console.error("Set TOKEN_KEYS in .env first (see .env.example)");
  process.exit(1);
}
const keys = parseTokenKeys(process.env.TOKEN_KEYS);
const database = openDatabase(process.env.DB_PATH || "data/florist.db");

const existing = database.connectionForNumber(phoneNumberId);
if (existing) {
  console.log(`Phone number ID ${phoneNumberId} already belongs to shop ${existing.shop_id}. Nothing to do.`);
} else {
  const shopId = database.createShop({ name, status: "live", approvedAt: new Date() });
  const settings = JSON.parse(fs.readFileSync(new URL("./settings.json", import.meta.url), "utf8"));
  database.forShop(shopId).saveSettings({ ...settings, shopName: name });
  database.saveConnection({
    shopId,
    wabaId: `test-waba-${shopId}`,
    phoneNumberId,
    displayNumber: "447700900200",
    ...encryptToken("not-a-real-token", keys, shopId),
  });
  console.log(`Added shop ${shopId} (${name}) on phone number ID ${phoneNumberId}.`);
  console.log(`Restart the server, then try: npm run test-message -- ${phoneNumberId} "Hello"`);
}
database.close();
