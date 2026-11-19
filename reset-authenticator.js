// For a lost phone: removes someone's authenticator app and signs them out everywhere, so they set
// up a new one the next time they sign in (the super-admin is asked to straight away).
// Run on the server: npm run reset-authenticator -- someone@example.com
// (on Fly: fly ssh console, then node --disable-warning=ExperimentalWarning reset-authenticator.js someone@example.com)
// Only people with access to the server can do this, which is what keeps it safe.

import { pathToFileURL } from "node:url";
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
  const [email] = process.argv.slice(2);
  if (!email) {
    console.error("Usage: npm run reset-authenticator -- someone@example.com");
    process.exit(1);
  }
  const database = openDatabase(process.env.DB_PATH || "data/florist.db");
  const { found, sessionsEnded } = resetAuthenticator(database, email);
  database.close();
  if (!found) {
    console.error(`No account for ${email}.`);
    process.exit(1);
  }
  console.log(
    `Removed the authenticator app for ${email} and ended ${sessionsEnded} session${sessionsEnded === 1 ? "" : "s"}. ` +
      "They'll set up a new one the next time they sign in."
  );
}
