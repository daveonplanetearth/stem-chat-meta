// Creates Flows and message templates on a WhatsApp Business account by hand. Shops that connect
// through Stem Chat get theirs automatically (shop-setup.js); this is for the demo number, or for
// checking what an account has.
//
//   npm run setup -- export              Write the Flow JSON files to flows/ (to paste into WhatsApp Manager)
//   npm run setup -- shop "Shop name"    Create, upload and publish both Flows, and submit the templates,
//                                        exactly as connecting a shop does (skips anything already there)
//   npm run setup -- status              List the account's Flows and templates
//
// Needs WABA_ID and ACCESS_TOKEN in .env.

import fs from "node:fs";
import { createMetaClient } from "./meta.js";
import { FLOWS, createShopSetup, flowName } from "./shop-setup.js";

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

function exportFlows() {
  fs.mkdirSync("flows", { recursive: true });
  for (const flow of FLOWS) {
    const file = `flows/${flow.key}-enquiry.json`;
    fs.writeFileSync(file, JSON.stringify(flow.json(), null, 2) + "\n");
    console.log(`Wrote ${file}`);
  }
}

async function setUpShop(shopName) {
  requireEnv();
  if (!shopName) {
    console.error('Usage: npm run setup -- shop "Shop name"');
    process.exit(1);
  }
  const setUp = createShopSetup({ meta, templateLanguage: TEMPLATE_LANGUAGE });
  const { flowIds, templateNames, error } = await setUp({ shopName, wabaId: WABA_ID, token: ACCESS_TOKEN });
  for (const flow of FLOWS) {
    console.log(flowIds[flow.key] ? `Flow "${flowName(flow.base, shopName)}": ${flowIds[flow.key]} (published)` : `Flow "${flow.base}": not done`);
  }
  console.log(`Templates submitted or already there: ${Object.values(templateNames).join(", ") || "none"}`);
  if (error) {
    console.error(`Not everything was done: ${error}`);
    process.exitCode = 1;
  }
  console.log("Templates need Meta's approval (usually minutes to a few hours). Check with: npm run setup -- status");
}

async function status() {
  requireEnv();
  const flows = await meta.listFlows(WABA_ID, ACCESS_TOKEN);
  const templates = await meta.listTemplates(WABA_ID, ACCESS_TOKEN);
  for (const reply of [flows, templates]) {
    if (!reply.ok) {
      console.error(`Failed: ${reply.error}`);
      process.exit(1);
    }
  }
  console.log("Flows:");
  for (const f of flows.data.data ?? []) console.log(`  ${f.id}  ${String(f.status).padEnd(10)} ${f.name}`);
  console.log("\nTemplates:");
  for (const t of templates.data.data ?? []) console.log(`  ${String(t.status).padEnd(10)} ${String(t.category).padEnd(15)} ${t.language}  ${t.name}`);
}

if (command === "export") exportFlows();
else if (command === "shop") await setUpShop(arg);
else if (command === "status") await status();
else console.log('Commands: export | shop "Shop name" | status   (e.g. npm run setup -- status)');
