// For testing the Connect button again: removes a shop's WhatsApp connection (deleting its token) and puts
// the shop back to before it connected, so the owner sees Connect again. Customers and messages are kept.
// Run on the server: npm run disconnect-shop -- 2   (the shop's ID, shown on /super)
// A live shop is refused unless --force is added. Restart the server afterwards, as it keeps each shop's
// connection in memory. This only changes Stem Chat's database: remove the app from the business in Meta too.

import { pathToFileURL } from "node:url";
import { detailsComplete } from "./details.js";
import { openDatabase } from "./store.js";

// Returns { found, refused?, disconnected, attemptCancelled, status }.
export function disconnectShop(database, shopId, { force = false, at = new Date() } = {}) {
  const shop = database.getShop(shopId);
  if (!shop) return { found: false, disconnected: false, attemptCancelled: false, status: null };
  if (shop.status === "live" && !force) return refused(shop, "live");
  const attempt = database.latestAttempt(shopId);
  // A set-up job still working would carry on and connect the shop again.
  if (attempt?.status === "running") return refused(shop, "setup_running");

  const status = detailsComplete(database.forShop(shopId).getSettings() ?? {}) ? "details_done" : "signed_up";
  return database.transaction(() => {
    const disconnected = database.disconnect(shopId, at);
    const attemptCancelled = attempt?.status === "started";
    if (attemptCancelled) database.finishAttempt(attempt.id_hash, "cancelled", { at });
    database.setShopStatus(shopId, status);
    database.audit({ shopId, action: "whatsapp_disconnected", detail: "server command", at });
    return { found: true, disconnected, attemptCancelled, status };
  });
}

function refused(shop, reason) {
  return { found: true, refused: reason, disconnected: false, attemptCancelled: false, status: shop.status };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const force = args.includes("--force");
  const [id] = args.filter((a) => a !== "--force");
  const shopId = Number(id);
  if (!Number.isInteger(shopId) || shopId < 1) {
    console.error("Usage: npm run disconnect-shop -- <shop ID> [--force]");
    process.exit(1);
  }
  const database = openDatabase(process.env.DB_PATH || "data/florist.db");
  const name = database.getShop(shopId)?.name;
  const result = disconnectShop(database, shopId, { force });
  database.close();

  if (!result.found) {
    console.error(`No shop with ID ${shopId}.`);
    process.exit(1);
  }
  if (result.refused === "live") {
    console.error(`${name} is live. Add --force if you really mean to disconnect it.`);
    process.exit(1);
  }
  if (result.refused === "setup_running") {
    console.error(`${name} is part-way through connecting. Wait for the set-up to finish (the WhatsApp tab shows its progress), then run this again.`);
    process.exit(1);
  }
  const what = [
    result.disconnected ? "removed its WhatsApp connection" : "it had no WhatsApp connection",
    result.attemptCancelled ? "cancelled its unfinished connect attempt" : null,
    `set it back to ${result.status}`,
  ].filter(Boolean);
  console.log(`${name}: ${what.join(", ")}. Restart the server, and remove the app from the business in Meta.`);
}
