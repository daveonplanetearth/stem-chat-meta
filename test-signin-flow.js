// End-to-end test of sign-in, run against the real server: the super-admin signs in with an emailed
// link and sets up an authenticator, invites a florist, the florist accepts and gets their console,
// the super-admin opens a shop, and the protections hold. Emails are read from the server log
// (local development mode), so nothing is sent. Uses a temporary database. Run: npm test

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stepAt, totpCode } from "./totp.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stemchat-signin-"));
const PORT = 40000 + Math.floor(Math.random() * 10000);
const BASE = `http://localhost:${PORT}`;
const env = {
  PATH: process.env.PATH, PORT: String(PORT), VERIFY_TOKEN: "vt", APP_SECRET: "sec",
  TOKEN_KEYS: `k1:${crypto.randomBytes(32).toString("base64")}`, DB_PATH: `${dir}/t.db`, SETTINGS_PATH: `${dir}/none.json`,
  PHONE_NUMBER_ID: "demo-pn", ACCESS_TOKEN: "fake", WABA_ID: "fake-waba", ADMIN_PASSWORD: "pw-no-longer-used",
  SUPER_ADMIN_EMAIL: "david@example.com", TERMS_VERSION: "draft-1",
};
const server = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "server.js"], { cwd: path.dirname(new URL(import.meta.url).pathname), env });
let log = "";
server.stdout.on("data", (d) => (log += d));
server.stderr.on("data", (d) => (log += d));
for (let i = 0; i < 40 && !log.includes("Listening"); i++) await new Promise((r) => setTimeout(r, 150));

const lastLink = (path) => [...log.matchAll(new RegExp(`${BASE}${path}\\?token=([\\w-]+)`, "g"))].at(-1)?.[1];
async function go(method, path, { cookie, form, headers = {} } = {}) {
  const res = await fetch(BASE + path, {
    method, redirect: "manual",
    headers: { ...(cookie ? { cookie } : {}), ...(form ? { "content-type": "application/x-www-form-urlencoded", origin: BASE } : {}), ...headers },
    body: form ? new URLSearchParams(form).toString() : undefined,
  });
  const setCookie = res.headers.get("set-cookie");
  return { status: res.status, location: res.headers.get("location"), cookie: setCookie?.split(";")[0], body: await res.text() };
}
const results = [];
const check = (name, ok, extra = "") => results.push(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  (${extra})`}`);

try {
  // With Referrer-Policy: no-referrer, browsers send "Origin: null" on the page's forms, which the
  // server refuses. This script sets Origin itself, so check the policy directly.
  const loginPage = await fetch(`${BASE}/login`);
  check("sign-in pages let the browser send its origin with forms", loginPage.headers.get("referrer-policy") === "same-origin", loginPage.headers.get("referrer-policy"));

  // David signs in.
  let r = await go("POST", "/login", { form: { email: "David@Example.com" } });
  check("sign-in request shows 'check your email'", r.status === 200 && r.body.includes("Check your email"), r.status);
  let t1 = lastLink("/login/verify");
  check("link printed to the log in development", Boolean(t1));
  r = await go("POST", "/login", { form: { email: "David@Example.com", again: "1" } });
  const tAgain = lastLink("/login/verify");
  check("'send another' sends a new link and says so", r.status === 200 && r.body.includes("sent another link") && Boolean(tAgain) && tAgain !== t1, r.status);
  r = await go("GET", `/login/verify?token=${t1}`);
  check("the new link replaces the old one", r.status === 410, r.status);
  t1 = tAgain;
  r = await go("GET", `/login/verify?token=${t1}`);
  const r2 = await go("GET", `/login/verify?token=${t1}`);
  check("opening the link twice doesn't use it", r.status === 200 && r2.status === 200 && r.body.includes("Sign in"), `${r.status}/${r2.status}`);
  r = await go("POST", "/login/verify", { form: { token: t1 } });
  const david = r.cookie;
  check("pressing Sign in signs in and goes to /super", r.status === 303 && r.location === "/super" && /^sc_session=/.test(david), `${r.status} ${r.location}`);
  r = await go("POST", "/login/verify", { form: { token: t1 } });
  check("the link can't be used again", r.status === 410, r.status);

  r = await go("GET", "/super", { cookie: david });
  check("super-admin is sent to set up an authenticator", r.status === 303 && r.location === "/account/authenticator", `${r.status} ${r.location}`);
  r = await go("GET", "/account/authenticator", { cookie: david });
  const key = r.body.match(/class="setup-key">([A-Z2-7 ]+)</)?.[1].replace(/ /g, "");
  check("set-up page shows a QR code, with the key and link as a fallback", Boolean(key) && r.body.includes("otpauth://totp/") && /<div class="qr"><svg /.test(r.body), r.status);
  r = await go("POST", "/account/authenticator", { cookie: david, form: { code: totpCode(key, stepAt(new Date())) } });
  check("the first code turns it on", r.status === 303 && r.location === "/super", `${r.status} ${r.location}`);
  r = await go("GET", "/super", { cookie: david });
  check("All shops page opens", r.status === 200 && r.body.includes("All shops") && r.body.includes("Invite a florist"), r.status);

  // David invites Sally.
  r = await go("POST", "/super/invite", { cookie: david, form: { shopName: "Boulevard Florists", email: "sally@example.co.uk" } });
  check("invitation sent", r.status === 303 && r.location === "/super?notice=invited", `${r.status} ${r.location}`);
  const inv = lastLink("/invite");
  r = await go("GET", `/invite?token=${inv}`);
  check("invitation page names the shop", r.status === 200 && r.body.includes("Boulevard Florists"), r.status);
  r = await go("POST", "/invite", { form: { token: inv, name: "Sally" } });
  check("accepting without ticking the terms is refused", r.status === 400 && r.body.includes("tick the box"), r.status);
  r = await go("POST", "/invite", { form: { token: inv, name: "Sally", accept: "yes" } });
  const sally = r.cookie;
  check("accepting signs Sally in and opens her shop details", r.status === 303 && r.location === "/admin/details" && Boolean(sally), `${r.status} ${r.location}`);
  r = await go("GET", "/admin/details", { cookie: sally });
  check("Shop details asks for the basics first", r.status === 200 && r.body.includes("Add your address") && !r.body.includes("Delivery areas"), r.status);
  r = await go("POST", "/admin/details/delivery", { cookie: sally, form: { zone_name_0: "Horsham", zone_outcodes_0: "RH12", zone_charge_0: "5" } });
  check("there are no delivery areas to save", r.status === 404, r.status);
  const about = { shopName: "Boulevard Florists", collectionAddress: "1 West Street, Horsham" };
  for (const day of ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]) Object.assign(about, { [`open_${day}`]: "09:00", [`close_${day}`]: "17:30" });
  about.closed_Sunday = "on";
  r = await go("POST", "/admin/details/about", { cookie: sally, form: about });
  check("the shop's address and hours save", r.status === 303, r.status);
  r = await go("GET", "/admin/details", { cookie: sally });
  check("saved details show again, without the bouquets or quiet time", r.body.includes("1 West Street") && !r.body.includes("quietHoursAfterReply") && !r.body.includes("bouquet_name_0"), "");
  r = await go("POST", "/admin/details/alerts", { cookie: sally, form: { quietHoursAfterReply: "6" } });
  check("the old quiet time form is gone", r.status === 404, r.status);
  r = await go("GET", "/admin/connect", { cookie: sally });
  check("the WhatsApp tab explains connecting, and says it isn't set up on this server", r.status === 200 && r.body.includes("What happens") && r.body.includes("isn't set up on this server"), r.status);
  r = await go("POST", "/api/whatsapp/connect/start", { cookie: sally, form: {} });
  check("connecting can't start until Embedded Signup is set up", r.status === 503 && r.body.includes("not_configured"), r.status);
  r = await go("GET", "/api/whatsapp/status", { cookie: sally });
  check("the status API answers for Sally's shop", r.status === 200 && JSON.parse(r.body).shopStatus === "details_done", r.status);
  r = await go("GET", "/admin", { cookie: sally });
  check("Sally's console shows Boulevard Florists", r.status === 200 && r.body.includes("Boulevard Florists") && !r.body.includes("This is recorded"), r.status);
  r = await go("GET", "/admin/api/conversations", { cookie: sally, headers: { "x-requested-with": "inbox" } });
  check("Sally's inbox data loads", r.status === 200 && r.body.startsWith("{"), r.status);
  r = await go("GET", "/super", { cookie: sally });
  check("an owner can't open /super", r.status === 403, r.status);

  // David opens the demo shop.
  r = await go("POST", "/super/shops/1/open", { cookie: david, form: {} });
  check("David opens shop 1", r.status === 303 && r.location === "/admin", `${r.status} ${r.location}`);
  r = await go("GET", "/admin", { cookie: david });
  check("the console shows the super-admin banner", r.status === 200 && r.body.includes("viewing-as") && r.body.includes("This is recorded"), r.status);
  r = await go("GET", "/super", { cookie: david });
  check("the opening is in Recent activity", r.body.includes("opened_shop"), "");
  check("Boulevard has moved on to Details done", r.body.includes("Details done"), "");
  check("My Florist, which has no owner, offers Invite owner", r.body.includes('action="/super/shops/1/invite-owner"'), "");
  r = await go("POST", "/super/shops/1/invite-owner", { cookie: david, form: { email: "dave+myflorist@example.com" } });
  check("an owner is invited for the existing shop", r.status === 303 && r.location === "/super?notice=invited", `${r.status} ${r.location}`);
  r = await go("POST", "/invite", { form: { token: lastLink("/invite"), name: "Dave", accept: "yes" } });
  const owner1 = r.cookie;
  r = await go("GET", "/admin", { cookie: owner1 });
  check("they sign in to the existing shop, with its data", r.status === 200 && r.body.includes("My Florist") && !r.body.includes("This is recorded"), r.status);
  r = await go("GET", "/super", { cookie: david });
  check("the existing shop keeps its stage", /My Florist[\s\S]*?<td>Live/.test(r.body), "");

  // A reviewer link for Meta's App Review.
  r = await go("POST", "/super/review-links", { cookie: david, form: { shopId: "1", days: "14" } });
  const reviewLink = r.body.match(/value="(http:\/\/localhost:\d+\/review\/[\w-]{43})"/)?.[1];
  check("David creates a reviewer link, shown once on the page", r.status === 200 && Boolean(reviewLink) && r.body.includes("isn't shown again"), r.status);
  const reviewPath = reviewLink ? new URL(reviewLink).pathname : "/review/none";
  r = await go("GET", reviewPath);
  check("opening the reviewer link shows a Sign in button and doesn't sign in", r.status === 200 && r.body.includes("App Review") && !r.cookie, r.status);
  r = await go("POST", "/review", { form: { token: reviewPath.split("/").at(-1) } });
  const reviewer = r.cookie;
  check("pressing Sign in signs the reviewer in to the shop's console", r.status === 303 && r.location === "/admin" && Boolean(reviewer), `${r.status} ${r.location}`);
  r = await go("GET", "/admin", { cookie: reviewer });
  check("the reviewer sees My Florist without being asked for terms or a code", r.status === 200 && r.body.includes("My Florist"), `${r.status} ${r.location}`);
  r = await go("GET", "/super", { cookie: reviewer });
  check("a reviewer can't open /super", r.status === 403, r.status);
  r = await go("GET", "/account/authenticator", { cookie: reviewer });
  check("a reviewer can't set up an authenticator", r.status === 303 && r.location === "/account", `${r.status} ${r.location}`);
  r = await go("POST", "/api/instagram/disconnect", { cookie: reviewer, form: {} });
  check("a reviewer can't disconnect Instagram", r.status === 303 && /owners_only/.test(r.location ?? ""), `${r.status} ${r.location}`);
  r = await go("GET", "/super", { cookie: david });
  const linkId = r.body.match(/action="\/super\/review-links\/(\d+)\/revoke"/)?.[1];
  check("All shops lists the link with its use", Boolean(linkId) && r.body.includes("review_link_used"), "");
  r = await go("POST", `/super/review-links/${linkId}/revoke`, { cookie: david, form: {} });
  check("David revokes the link", r.status === 303 && r.location === "/super?notice=review_link_revoked", `${r.status} ${r.location}`);
  r = await go("GET", "/admin", { cookie: reviewer });
  check("revoking ends the reviewer's session", r.status === 303 && r.location === "/login", `${r.status} ${r.location}`);
  r = await go("GET", reviewPath);
  check("a revoked link says it has expired", r.status === 410, r.status);

  // Protections, and the retired shared password.
  r = await go("POST", "/login", { form: { email: "x@example.com" }, headers: { origin: "https://evil.example" } });
  check("a form posted from another site is refused", r.status === 403, r.status);
  r = await go("GET", "/admin");
  check("without a session the console sends you to sign in, even with ADMIN_PASSWORD still set", r.status === 303 && r.location === "/login", `${r.status} ${r.location}`);
  r = await go("POST", "/admin/login", { form: { password: "pw-no-longer-used" } });
  check("the old password login is gone", r.status === 303 && r.location === "/login" && !r.cookie?.startsWith("fm_admin"), `${r.status} ${r.location}`);
  r = await go("GET", "/admin/api/conversations", { cookie: "sc_session=made-up", headers: { "x-requested-with": "inbox" } });
  check("a bad session gets 401 from the inbox API", r.status === 401, r.status);

  // Signing out.
  r = await go("POST", "/logout", { cookie: sally, form: {} });
  check("signing out clears the cookie", r.status === 303 && r.cookie === "sc_session=", `${r.status} ${r.cookie}`);
  r = await go("GET", "/admin", { cookie: sally });
  check("the old session no longer works", r.status === 303 && r.location === "/login", `${r.status} ${r.location}`);
} finally {
  server.kill();
  fs.rmSync(dir, { recursive: true, force: true });
}
const failed = results.filter((l) => l.startsWith("FAIL"));
for (const line of results) console.log(line.replace(/^PASS  /, "ok - ").replace(/^FAIL  /, "not ok - "));
const errors = log.split("\n").filter((l) => /Error/.test(l));
if (errors.length) console.log("Server errors:\n" + errors.join("\n"));
if (failed.length || errors.length) process.exit(1);
console.log(`\n${results.length} tests passed`);
