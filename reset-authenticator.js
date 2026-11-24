// For a lost phone: removes someone's authenticator app and signs them out everywhere, so they set
// up a new one the next time they sign in (the super-admin is asked to straight away).
// Run on the server: npm run reset-authenticator -- someone@example.com
// (on Fly: fly ssh console, then node --disable-warning=ExperimentalWarning reset-authenticator.js someone@example.com)
// Only people with access to the server can do this, which is what keeps it safe.
// While testing the Connect button, add a shop ID to also disconnect that shop's WhatsApp, as
// npm run disconnect-shop does: npm run reset-authenticator -- someone@example.com 2

import { pathToFileURL } from "node:url";
import { disconnectShop } from "./disconnect-shop.js";
import { openDatabase } from "./store.js";

// Returns { found, sessionsEnded }.
export function resetAuthenticator(database, email) {
  const user = database.userByEmail(email);
  if (!user) return { found: false, sessionsEnded: 0 };
  database.transaction(() => {
    database.setTotpSecret(user.id, {});
    database.audit({ userId: user.id, shopId: user.shop_id, action: "authenticator_reset", detail: "server command" });
  });
  return { found: true, sessionsEnded: database.deleteUserSessions(user.id) };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [email, shopArg] = process.argv.slice(2);
  const shopId = shopArg === undefined ? null : Number(shopArg);
  if (!email || (shopId !== null && (!Number.isInteger(shopId) || shopId < 1))) {
    console.error("Usage: npm run reset-authenticator -- someone@example.com [shop ID to disconnect]");
    process.exit(1);
  }
  const database = openDatabase(process.env.DB_PATH || "data/florist.db");
  const { found, sessionsEnded } = resetAuthenticator(database, email);
  if (!found) {
    database.close();
    console.error(`No account for ${email}.`);
    process.exit(1);
  }
  console.log(
    `Removed the authenticator app for ${email} and ended ${sessionsEnded} session${sessionsEnded === 1 ? "" : "s"}. ` +
      "They'll set up a new one the next time they sign in."
  );
  if (shopId === null) {
    database.close();
    process.exit(0);
  }

  const name = database.getShop(shopId)?.name ?? `Shop ${shopId}`;
  const shop = disconnectShop(database, shopId);
  database.close();
  if (!shop.found) console.log(`No shop with ID ${shopId} to disconnect.`);
  else if (shop.refused === "live") console.log(`${name} is live, so it was left connected. Use npm run disconnect-shop -- ${shopId} --force if you mean it.`);
  else if (shop.refused === "setup_running") console.log(`${name} is part-way through connecting, so it was left alone. Run npm run disconnect-shop -- ${shopId} once it finishes.`);
  else {
    const what = [
      shop.disconnected ? "removed its WhatsApp connection" : "it had no WhatsApp connection",
      shop.attemptCancelled ? "cancelled its unfinished connect attempt" : null,
      `set it back to ${shop.status}`,
    ].filter(Boolean);
    console.log(`${name}: ${what.join(", ")}. Restart the server, and remove the app from the business in Meta.`);
  }
}
