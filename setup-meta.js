// Creates the demo's Flows and message templates in your WhatsApp Business account.
//
//   npm run setup -- export              Write the Flow JSON files to flows/ (to paste into WhatsApp Manager)
//   npm run setup -- flows [label]       Create both Flows as drafts and upload their JSON.
//                                        Flow names must be unique, so add a label to create another copy,
//                                        e.g. `npm run setup -- flows review` makes "Wedding enquiry (review)".
//   npm run setup -- publish <FLOW_ID>   Publish a Flow (can't be edited afterwards)
//   npm run setup -- templates           Submit the florist alert and customer follow-up templates
//   npm run setup -- status              List your Flows and templates
//
// Needs WABA_ID (the WhatsApp Business Account ID of the test number) and ACCESS_TOKEN in .env.

import fs from "node:fs";
import { funeralFlowJson, weddingFlowJson } from "./flows.js";
import { TEMPLATES } from "./templates.js";

const { WABA_ID, ACCESS_TOKEN, GRAPH_VERSION = "v23.0", TEMPLATE_LANGUAGE = "en_GB" } = process.env;
const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
const [command, arg] = process.argv.slice(2);

const FLOWS = [
  { key: "wedding", name: "Wedding enquiry (demo)", file: "flows/wedding-enquiry.json", json: weddingFlowJson, env: "WEDDING_FLOW_ID" },
  { key: "funeral", name: "Funeral flowers (demo)", file: "flows/funeral-enquiry.json", json: funeralFlowJson, env: "FUNERAL_FLOW_ID" },
];

function requireEnv() {
  const missing = Object.entries({ WABA_ID, ACCESS_TOKEN }).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) {
    console.error(`Missing ${missing.join(" and ")} in .env`);
    process.exit(1);
  }
}

async function graph(path, init = {}) {
  const response = await fetch(`${GRAPH}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${ACCESS_TOKEN}`, ...(init.headers ?? {}) },
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(result.error?.error_user_msg ?? result.error?.message ?? JSON.stringify(result));
  }
  return result;
}

function exportFlows() {
  fs.mkdirSync("flows", { recursive: true });
  for (const flow of FLOWS) {
    fs.writeFileSync(flow.file, JSON.stringify(flow.json(), null, 2) + "\n");
    console.log(`Wrote ${flow.file}`);
  }
}

async function createFlows(label) {
  requireEnv();
  const lines = [];
  for (const flow of FLOWS) {
    const name = label ? flow.name.replace("(demo)", `(${label})`) : flow.name;
    console.log(`\nCreating "${name}"...`);
    let created;
    try {
      created = await graph(`/${WABA_ID}/flows`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, categories: ["OTHER"] }),
      });
    } catch (err) {
      if (/unique/i.test(err.message)) {
        console.error(`  A Flow called "${name}" already exists, so it was left as it is.`);
        console.error(`  To create another copy, add a label: npm run setup -- flows review`);
        continue;
      }
      throw err;
    }

    const form = new FormData();
    form.append("name", "flow.json");
    form.append("asset_type", "FLOW_JSON");
    form.append("file", new Blob([JSON.stringify(flow.json())], { type: "application/json" }), "flow.json");
    const upload = await graph(`/${created.id}/assets`, { method: "POST", body: form });

    if (upload.validation_errors?.length) {
      console.warn(`  Uploaded with ${upload.validation_errors.length} problem(s) to fix in WhatsApp Manager:`);
      for (const e of upload.validation_errors) console.warn(`  - ${e.error_type ?? "error"}: ${e.message ?? JSON.stringify(e)}`);
    } else {
      console.log("  Uploaded with no validation errors.");
    }
    lines.push(`${flow.env}=${created.id}`);
  }
  if (!lines.length) return;
  console.log(
    `\nNew Flow IDs (only replace the ones in .env if you want to switch to these new drafts):\n${lines.join("\n")}\n` +
      `FLOW_MODE=draft lets you test unpublished Flows.`
  );
}

async function publishFlow(flowId) {
  requireEnv();
  if (!flowId) {
    console.error("Usage: npm run setup -- publish <FLOW_ID>");
    process.exit(1);
  }
  await graph(`/${flowId}/publish`, { method: "POST" });
  console.log(`Published Flow ${flowId}. Set FLOW_MODE=published in .env once both Flows are published.`);
}

async function createTemplates() {
  requireEnv();
  const lines = [];
  for (const t of TEMPLATES) {
    try {
      const result = await graph(`/${WABA_ID}/message_templates`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: t.name,
          language: TEMPLATE_LANGUAGE,
          category: t.category,
          components: [{ type: "BODY", text: t.text, example: { body_text: [t.example] } }],
        }),
      });
      console.log(`Submitted ${t.name}: status ${result.status ?? "PENDING"}, category ${result.category ?? t.category}`);
    } catch (err) {
      console.warn(`Couldn't submit ${t.name}: ${err.message}`);
    }
    lines.push(`${t.env}=${t.name}`);
  }
  console.log(
    `\nTemplates need Meta's approval (usually minutes to a few hours). Check with: npm run setup -- status\n` +
      `Once approved, add to .env:\n${lines.join("\n")}`
  );
}

async function status() {
  requireEnv();
  const flows = await graph(`/${WABA_ID}/flows?fields=id,name,status`);
  console.log("Flows:");
  for (const f of flows.data ?? []) console.log(`  ${f.id}  ${f.status.padEnd(10)} ${f.name}`);
  const templates = await graph(`/${WABA_ID}/message_templates?fields=name,status,category,language&limit=50`);
  console.log("\nTemplates:");
  for (const t of templates.data ?? []) console.log(`  ${t.status.padEnd(10)} ${t.category.padEnd(15)} ${t.language}  ${t.name}`);
}

try {
  if (command === "export") exportFlows();
  else if (command === "flows") await createFlows(arg);
  else if (command === "publish") await publishFlow(arg);
  else if (command === "templates") await createTemplates();
  else if (command === "status") await status();
  else {
    console.log("Commands: export | flows | publish <FLOW_ID> | templates | status   (e.g. npm run setup -- flows)");
  }
} catch (err) {
  console.error(`Failed: ${err.message}`);
  process.exit(1);
}