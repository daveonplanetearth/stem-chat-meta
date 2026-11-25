// Submits the message templates to a WhatsApp Business account by hand. Shops that connect through
// Stem Chat get theirs automatically (shop-setup.js); this is for the demo number, or for checking
// what an account has. (WhatsApp Flows were removed on 25 Nov 2026.)
//
//   npm run setup -- shop "Shop name"    Submit the templates, exactly as connecting a shop does
//                                        (skips any already there)
//   npm run setup -- status              List the account's templates
//
// Needs WABA_ID and ACCESS_TOKEN in .env.

import { createMetaClient } from "./meta.js";
import { createShopSetup } from "./shop-setup.js";

const { WABA_ID, ACCESS_TOKEN, GRAPH_VERSION = "v23.0", TEMPLATE_LANGUAGE = "en_GB" } = process.env;
const [command, arg] = process.argv.slice(2);
const meta = createMetaClient({ graphVersion: GRAPH_VERSION });

function requireEnv() {
  const missing = Object.entries({ WABA_ID, ACCESS_TOKEN }).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) {
    console.error(`Missing ${missing.join(" and ")} in .env`);
    process.exit(1);
  }
}

async function setUpShop(shopName) {
  requireEnv();
  if (!shopName) {
    console.error('Usage: npm run setup -- shop "Shop name"');
    process.exit(1);
  }
  const setUp = createShopSetup({ meta, templateLanguage: TEMPLATE_LANGUAGE });
  const { templateNames, error } = await setUp({ shopName, wabaId: WABA_ID, token: ACCESS_TOKEN });
  console.log(`Templates submitted or already there: ${Object.values(templateNames).join(", ") || "none"}`);
  if (error) {
    console.error(`Not everything was done: ${error}`);
    process.exitCode = 1;
  }
  console.log("Templates need Meta's approval (usually minutes to a few hours). Check with: npm run setup -- status");
}

async function status() {
  requireEnv();
  const templates = await meta.listTemplates(WABA_ID, ACCESS_TOKEN);
  if (!templates.ok) {
    console.error(`Failed: ${templates.error}`);
    process.exit(1);
  }
  console.log("Templates:");
  for (const t of templates.data.data ?? []) console.log(`  ${String(t.status).padEnd(10)} ${String(t.category).padEnd(15)} ${t.language}  ${t.name}`);
}

if (command === "shop") await setUpShop(arg);
else if (command === "status") await status();
else console.log('Commands: shop "Shop name" | status   (e.g. npm run setup -- status)');
