// Copies a shop's settings between the database and a JSON file, for the settings the Admin
// Console doesn't edit yet (delivery zones, products, the florist alert phone).
// Run: npm run shop-settings -- export [file] [--shop=1]   writes the settings to a file
//      npm run shop-settings -- import [file] [--shop=1]   replaces the settings with the file's
// The file defaults to shop-settings.json. Restart the server after importing.

import fs from "node:fs";
import { openDatabase } from "./store.js";

const args = process.argv.slice(2);
const shopArg = args.find((a) => a.startsWith("--shop="));
const [command, file = "shop-settings.json"] = args.filter((a) => !a.startsWith("--"));

if (!["export", "import"].includes(command)) {
  console.error("Usage: npm run shop-settings -- export|import [file] [--shop=1]");
  process.exit(1);
}

const database = openDatabase(process.env.DB_PATH || "data/florist.db");
const shopId = shopArg ? Number(shopArg.slice("--shop=".length)) : database.listShops()[0]?.id;
if (!shopId || !database.getShop(shopId)) {
  console.error(shopArg ? `No shop with id ${shopId}` : "There are no shops yet: start the server once first");
  process.exit(1);
}
const store = database.forShop(shopId);

if (command === "export") {
  fs.writeFileSync(file, JSON.stringify(store.getSettings(), null, 2) + "\n");
  console.log(`Wrote shop ${shopId}'s settings to ${file}`);
} else {
  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    console.error(`Couldn't read ${file}: ${err.message}`);
    process.exit(1);
  }
  if (!settings?.shopName || !settings.openingHours) {
    console.error(`${file} doesn't look like shop settings (it needs shopName and openingHours)`);
    process.exit(1);
  }
  store.saveSettings(settings);
  console.log(`Replaced shop ${shopId}'s settings with ${file}. Restart the server to use them.`);
}
database.close();
