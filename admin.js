// Stem Chat, the Admin Console at /admin: what a florist sees for their shop.
// - People sign in with their own account (account.js); the old shared ADMIN_PASSWORD is being retired
// - Switch WhatsApp automation on or off
// - See the last 30 days: enquiries, ones caught while closed, reply times
// - See recent enquiries
// - Edit the shop's name, address, reply time and opening hours

import crypto from "node:crypto";
import { DAYS, SECTIONS, detailsComplete, parseAlertsForm, parseDeliveryForm, parseMessagesForm, renderDetails } from "./details.js";
import { TYPE_LABELS, shortSummary } from "./flows.js";
import { formatOpeningHours, isOpenNow, nextOpening } from "./hours.js";
import { handleInbox, waitingCount } from "./inbox.js";
import { PRODUCT, adminHeader, esc, footer, loginBrand, page } from "./layout.js";
import { formatMinutes, summarise } from "./stats.js";

const SESSION_HOURS = 12;
const COOKIE = "fm_admin";
const SHORT_TYPES = { wedding: "Wedding", funeral: "Funeral", florist: "Talk to florist", general: "Message" };

// --- Login sessions: a signed cookie holding the expiry time ---

function sessionKey(password, secret) {
  return crypto.createHash("sha256").update(`${password}:${secret}`).digest();
}

export function signSession(password, secret, now = Date.now()) {
  const expires = now + SESSION_HOURS * 60 * 60 * 1000;
  const mac = crypto.createHmac("sha256", sessionKey(password, secret)).update(String(expires)).digest("hex");
  return `${expires}.${mac}`;
}

export function verifySession(token, password, secret, now = Date.now()) {
  if (!token || !password) return false;
  const [expires, mac] = String(token).split(".");
  if (!expires || !mac || Number(expires) < now) return false;
  const expected = crypto.createHmac("sha256", sessionKey(password, secret)).update(expires).digest("hex");
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function samePassword(given, actual) {
  const a = crypto.createHash("sha256").update(String(given)).digest();
  const b = crypto.createHash("sha256").update(String(actual)).digest();
  return crypto.timingSafeEqual(a, b);
}

function readCookie(req, name) {
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

function isHttps(req) {
  return req.headers["x-forwarded-proto"] === "https";
}

// --- Settings form ---

// Reads the submitted settings form. Returns { settings, errors }.
export function parseSettingsForm(form, current) {
  const errors = [];
  const text = (field, label, max = 80) => {
    const value = String(form.get(field) ?? "").trim();
    if (!value) errors.push(`${label} can't be empty.`);
    else if (value.length > max) errors.push(`${label} is too long (max ${max} characters).`);
    return value;
  };

  const settings = structuredClone(current);
  settings.shopName = text("shopName", "Shop name", 40);
  settings.town = text("town", "Town", 40);
  settings.collectionAddress = text("collectionAddress", "Address", 120);
  settings.usualReplyTime = text("usualReplyTime", "Usual reply time", 40);

  const time = /^([01]\d|2[0-3]):[0-5]\d$/;
  const openingHours = {};
  for (const day of DAYS) {
    if (form.get(`closed_${day}`)) {
      openingHours[day] = null;
      continue;
    }
    const open = String(form.get(`open_${day}`) ?? "");
    const close = String(form.get(`close_${day}`) ?? "");
    if (!time.test(open) || !time.test(close)) {
      errors.push(`${day}: enter opening and closing times, or tick Closed.`);
    } else if (open >= close) {
      errors.push(`${day}: closing time must be after opening time.`);
    }
    openingHours[day] = { open, close };
  }
  settings.openingHours = openingHours;

  // Quick replies: one per line, up to 10, each up to 300 characters.
  if (form.has("quickReplies")) {
    const lines = String(form.get("quickReplies"))
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length > 10) errors.push("Up to 10 quick replies, please.");
    if (lines.some((l) => l.length > 300)) errors.push("Each quick reply can be up to 300 characters.");
    settings.quickReplies = lines.slice(0, 10);
  }
  // Delivery days follow the opening days.
  settings.closedDays = DAYS.filter((d) => openingHours[d] === null);
  if (settings.closedDays.length === 7) errors.push("The shop needs to be open at least one day.");

  return { settings, errors };
}

// --- Page rendering ---

function formatWhen(iso) {
  return new Date(iso).toLocaleString("en-GB", {
    timeZone: "Europe/London",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function renderLogin({ error, configured = true } = {}) {
  const message = configured
    ? error
      ? `<div class="notice err">${esc(error)}</div>`
      : ""
    : `<div class="notice err">Set ADMIN_PASSWORD in .env (or your host's settings) to use ${PRODUCT}.</div>`;
  return page(
    `${PRODUCT} – log in`,
    `<main class="wrap login">
      <div class="card">
        ${loginBrand()}
        <p class="muted">The WhatsApp assistant for your flower shop. Every enquiry, beautifully arranged.</p>
        ${message}
        <form method="post" action="/admin/login">
          <label for="password">Password</label>
          <input id="password" name="password" type="password" autocomplete="current-password" required>
          <p><button type="submit">Log in</button></p>
        </form>
      </div>
    </main>`
  );
}

export function renderDashboard({ settings, summary, status, errors = [], notice = null, formValues = null, account = null }) {
  const next = nextOpening(settings);
  const shopNow = status.shopOpen ? "Open now" : `Closed${next ? `, opens ${next.when} at ${next.time}` : ""}`;
  const maxType = Math.max(1, ...Object.values(summary.byType));

  const bars = Object.entries(SHORT_TYPES)
    .map(([type, label]) => {
      const count = summary.byType[type] ?? 0;
      return `<div class="bar"><span>${label}</span><span class="track"><span class="fill" style="width:${Math.round((count / maxType) * 100)}%"></span></span><strong>${count}</strong></div>`;
    })
    .join("");

  const recentRows = summary.recent.length
    ? summary.recent
        .map((e) => {
          const state =
            e.status === "open"
              ? `<span class="pill off">Open</span>`
              : `<span class="pill on">Answered in ${formatMinutes(Math.round((new Date(e.answered_at) - new Date(e.created_at)) / 60000))}</span>`;
          const details = e.type === "florist" && !Object.keys(e.details ?? {}).length ? "–" : shortSummary(e.type, e.details);
          return `<tr><td>${esc(formatWhen(e.created_at))}</td><td>${esc(e.name ?? e.wa_id)}<small>${esc(TYPE_LABELS[e.type] ?? e.type)}</small></td><td>${esc(details)}</td><td>${state}</td></tr>`;
        })
        .join("")
    : `<tr><td colspan="4" class="muted">No enquiries yet.</td></tr>`;

  const noticeHtml = notice ? `<div class="notice ok">${esc(notice)}</div>` : "";
  const errorHtml = errors.length
    ? `<div class="notice err">Settings not saved:<ul>${errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul></div>`
    : "";

  return page(
    `${settings.shopName} – ${PRODUCT}`,
    `${adminHeader({ shopName: settings.shopName, active: "dashboard", waiting: status.waiting ?? 0, account })}
    <main class="wrap">
      <p class="eyebrow">${esc(settings.shopName)}</p>
      <h1>Your WhatsApp, in full bloom</h1>
      <p class="muted">Instant replies, wedding and funeral enquiry forms and alerts, all tended for you.</p>
      ${noticeHtml}${errorHtml}

      <div class="grid">
        <section class="card">
          <h2>Status <span class="pill ${status.enabled ? "on" : "off"}">${status.enabled ? "On" : "Off"}</span></h2>
          <p>${
            status.enabled
              ? "Customers get instant replies, enquiry forms and delivery answers. Your team is alerted to new enquiries."
              : "Messages are still saved, but customers get no automatic replies and your team gets no alerts."
          }</p>
          <form method="post" action="/admin/toggle">
            <input type="hidden" name="enabled" value="${status.enabled ? "false" : "true"}">
            <button type="submit" class="${status.enabled ? "secondary" : ""}">${status.enabled ? "Turn off" : "Turn on"}</button>
          </form>
          <dl class="rows">
            <dt>Inbox</dt><dd><a href="/admin/inbox">${
              status.waiting ? `${status.waiting} waiting for a reply` : "Nothing waiting"
            }</a></dd>
            <dt>Shop</dt><dd>${esc(shopNow)}</dd>
            <dt>WhatsApp number</dt><dd>${esc(status.number || "Not set")}</dd>
            <dt>Team alerts</dt><dd>${status.relay ? "On" : "Off"}</dd>
            <dt>Enquiry forms</dt><dd>${esc(status.forms)}</dd>
            <dt>Templates</dt><dd>${status.templates ? "Set up" : "Not set up"}</dd>
          </dl>
        </section>

        <section class="card">
          <h2>Last ${summary.days} days</h2>
          <div class="stats">
            <div class="stat"><div class="num">${summary.enquiries}</div><div class="label">Enquiries</div></div>
            <div class="stat"><div class="num">${summary.whileClosed}</div><div class="label">Caught while closed</div></div>
            <div class="stat"><div class="num">${esc(formatMinutes(summary.averageReplyOpen))}</div><div class="label">Average reply in opening hours</div></div>
            <div class="stat"><div class="num">${summary.customers}</div><div class="label">Customers messaged</div></div>
          </div>
          <h2 style="margin-top:18px">By type</h2>
          <div class="bars">${bars}</div>
          <p class="muted" style="margin-bottom:0">${summary.messagesReceived} messages received · ${summary.open} enquiries open now</p>
        </section>
      </div>

      <section class="card">
        <h2>Recent enquiries</h2>
        <div class="table-scroll"><table>
          <thead><tr><th>When</th><th>Customer</th><th>Details</th><th>Status</th></tr></thead>
          <tbody>${recentRows}</tbody>
        </table></div>
      </section>

      <section class="card">
        <h2>Shop details</h2>
        <p class="muted">Used in replies straight away:</p>
        <p>${esc(formatOpeningHours(settings)).replace(/\n/g, "<br>")}</p>
        <p>${(settings.deliveryZones ?? []).length
          ? `Delivering to ${esc(settings.deliveryZones.map((z) => z.name).join(", "))}.`
          : "No delivery areas yet, so the assistant can't answer delivery questions."}</p>
        <p><a href="/admin/details">Change your shop details</a></p>
      </section>
    </main>
    ${footer()}`
  );
}

// --- Routes ---

// Handles /admin pages. Returns true if it handled the request.
export async function handleAdmin({ req, res, url, readBody, ctx }) {
  if (!url.pathname.startsWith("/admin")) return false;
  const { password, secret } = ctx;

  const send = (status, html, headers = {}) => {
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      ...headers,
    });
    res.end(html);
  };
  const redirect = (to, headers = {}) => {
    res.writeHead(303, { Location: to, "Cache-Control": "no-store", ...headers });
    res.end();
  };

  // People signed in with their own account (account.js) have already been checked by the server.
  // Everyone else uses the old shared password, which is being retired.
  const signedIn = Boolean(ctx.account);
  if (!signedIn && !password) {
    send(503, renderLogin({ configured: false }));
    return true;
  }

  // Log in and out.
  if (!signedIn && url.pathname === "/admin/login") {
    if (req.method === "POST") {
      const form = new URLSearchParams((await readBody(req)).toString("utf8"));
      if (samePassword(form.get("password") ?? "", password)) {
        const cookie = `${COOKIE}=${encodeURIComponent(signSession(password, secret))}; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=${SESSION_HOURS * 3600}${isHttps(req) ? "; Secure" : ""}`;
        redirect("/admin", { "Set-Cookie": cookie });
      } else {
        await new Promise((r) => setTimeout(r, 800)); // slow down guessing
        send(401, renderLogin({ error: "That password isn't right." }));
      }
      return true;
    }
    send(200, renderLogin());
    return true;
  }

  if (!signedIn && !verifySession(readCookie(req, COOKIE), password, secret)) {
    if (url.pathname.startsWith("/admin/api/") || url.pathname.startsWith("/admin/media/")) {
      res.writeHead(401, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ error: "logged_out" }));
    } else {
      redirect("/admin/login");
    }
    return true;
  }

  // The inbox, its data and photos.
  if (await handleInbox({ req, res, url, readBody, ctx })) return true;

  if (url.pathname === "/admin/logout" && req.method === "POST") {
    redirect("/admin/login", { "Set-Cookie": `${COOKIE}=; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=0` });
    return true;
  }

  if (url.pathname === "/admin/toggle" && req.method === "POST") {
    const form = new URLSearchParams((await readBody(req)).toString("utf8"));
    const enabled = form.get("enabled") === "true";
    ctx.setEnabled(enabled);
    console.log(`Admin: WhatsApp automation turned ${enabled ? "on" : "off"}`);
    redirect(`/admin?notice=${enabled ? "on" : "off"}`);
    return true;
  }

  const dashboard = (extra = {}) => {
    const settings = ctx.getSettings();
    send(
      extra.errors?.length ? 400 : 200,
      renderDashboard({
        settings,
        summary: summarise({ store: ctx.store, settings, floristId: ctx.floristId }),
        status: {
          enabled: ctx.isEnabled(),
          shopOpen: isOpenNow(settings),
          number: ctx.shopNumber,
          relay: Boolean(ctx.floristId),
          forms: ctx.forms,
          templates: ctx.templates,
          waiting: waitingCount(ctx.store),
        },
        account: ctx.account ?? null,
        ...extra,
      })
    );
  };

  // Shop details: one page, four sections that each save on their own.
  const details = (status, extra = {}) =>
    send(
      status,
      renderDetails({
        settings: ctx.getSettings(),
        waiting: waitingCount(ctx.store),
        account: ctx.account ?? null,
        complete: detailsComplete(ctx.getSettings()),
        ...extra,
      })
    );

  if (url.pathname === "/admin/details" && req.method === "GET") {
    const saved = url.searchParams.get("saved");
    details(200, {
      section: SECTIONS.includes(saved) ? saved : null,
      notice: SECTIONS.includes(saved) ? "Saved. Replies use it straight away." : null,
    });
    return true;
  }

  const detailsSection = url.pathname.match(/^\/admin\/details\/(about|delivery|messages|alerts)$/);
  if (detailsSection && req.method === "POST") {
    const section = detailsSection[1];
    const form = new URLSearchParams((await readBody(req)).toString("utf8"));
    const parse = { about: parseSettingsForm, delivery: parseDeliveryForm, messages: parseMessagesForm, alerts: parseAlertsForm }[section];
    const { settings, errors } = parse(form, ctx.getSettings());
    if (errors.length) {
      details(400, { section, errors, formValues: settings });
      return true;
    }
    ctx.saveSettings(settings);
    console.log(`Admin: shop details saved (${section})`);
    redirect(`/admin/details?saved=${section}#${section}`);
    return true;
  }

  if (url.pathname === "/admin" && req.method === "GET") {
    const notices = {
      on: "WhatsApp automation is on.",
      off: "WhatsApp automation is off. Messages are still saved.",
    };
    dashboard({ notice: notices[url.searchParams.get("notice")] ?? null });
    return true;
  }

  send(404, page("Not found", `<main class="wrap"><p>Not found. <a href="/admin">Back to ${PRODUCT}</a></p></main>`));
  return true;
}
