// Copies the settings in .env to Fly.io as secrets, for the first deploy (see DEPLOY.md).
// Leaves out the ones the Dockerfile sets, and uses the Fly address for PUBLIC_URL.
// Prints only the names, never the values. Run: node fly-secrets.js [app-name]
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { spawnSync } from "node:child_process";

const app = process.argv[2] || "stem-chat";
const SET_BY_DOCKERFILE = new Set(["PORT", "DB_PATH", "SETTINGS_PATH", "NODE_ENV"]);

const settings = parseEnv(readFileSync(".env", "utf8"));
for (const name of SET_BY_DOCKERFILE) delete settings[name];
settings.PUBLIC_URL = `https://${app}.fly.dev`;

const multiline = Object.keys(settings).filter((name) => settings[name].includes("\n"));
if (multiline.length) {
  console.error(`These settings span several lines; set them by hand with fly secrets set: ${multiline.join(", ")}`);
  for (const name of multiline) delete settings[name];
}

const input = Object.entries(settings).map(([name, value]) => `${name}=${value}`).join("\n");
const fly = process.platform === "win32" ? "fly.exe" : `${process.env.HOME}/.fly/bin/fly`;
const result = spawnSync(fly, ["secrets", "import", "--app", app, "--stage"], { input, stdio: ["pipe", "inherit", "inherit"] });
if (result.status !== 0) process.exit(result.status ?? 1);
console.log(`Staged ${Object.keys(settings).length} secrets for ${app} (applied on the next deploy): ${Object.keys(settings).sort().join(", ")}`);
