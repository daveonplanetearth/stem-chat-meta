// Prints the most recent messages from the database. Run: npm run messages
// Optional: npm run messages -- 50   (show 50 instead of 20)

import { openDatabase } from "./store.js";

const limit = Number(process.argv[2]) || 20;
const database = openDatabase(process.env.DB_PATH || "data/florist.db");
const store = database.forShop(database.firstShopId());
const rows = store.recentMessages(limit).reverse();

if (rows.length === 0) {
  console.log("No messages yet.");
}

for (const row of rows) {
  const when = new Date(row.created_at).toLocaleString("en-GB", { timeZone: "Europe/London" });
  const who = row.direction === "in" ? `${row.name ?? row.wa_id} →` : "← shop";
  console.log(`${when}  ${who.padEnd(16)} ${row.body ?? `[${row.type}]`}`);
}

store.close();
