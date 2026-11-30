// Stem Chat, the Admin Console at /admin: what a florist sees for their shop.
// - Only for people signed in with their own account: the server checks that first (account.js)
// - Switch WhatsApp automation on or off
// - See the last 30 days: enquiries, ones caught while closed, reply times
// - See recent enquiries
// - Shop details, in details.js

import { handleEnquiries } from "./enquiries-page.js";
import { handlePosts } from "./posts-page.js";
import { features } from "./features.js";
import { DAYS, SECTIONS, detailsComplete, parseMessagesForm, renderDetails } from "./details.js";
import { enquiryTypesFor } from "./enquiry-types.js";
import { enquiryLabel, shortSummary } from "./flows.js";
import { formatOpeningHours, isOpenNow, nextOpening } from "./hours.js";
import { handleInbox, unreadCount, waitingCount } from "./inbox.js";
import { PRODUCT, adminHeader, esc, footer, page } from "./layout.js";
import { formatMinutes, summarise } from "./stats.js";
import { normaliseWebsite } from "./website.js";

// The dashboard's bars: the shop's enquiry types that ask questions, then talking to the florist (by the
// shop's name for it) and other messages. Delivery and opening hours don't make enquiries.
function typeBars(settings, byType) {
  const all = enquiryTypesFor(settings);
  const types = all.filter((t) => !t.action).map((t) => [t.id, t.menuTitle]);
  const known = new Set(types.map(([id]) => id));
  const others = Object.keys(byType).filter((id) => !known.has(id) && id !== "florist" && id !== "general" && byType[id] > 0);
  const florist = all.find((t) => t.action === "florist")?.menuTitle ?? "Talk to florist";
  return [...types, ...others.map((id) => [id, enquiryLabel(id)]), ["florist", florist], ["general", "Message"]];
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
  // The address can be on several lines: each is tidied, and empty ones dropped.
  form.set("collectionAddress", String(form.get("collectionAddress") ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join("\n"));
  settings.collectionAddress = text("collectionAddress", "Address", 200);
  // The website: optional, kept as its origin ("https://www.flowerscrawley.co.uk"), for finding pages
  // to link posts to (website.js).
  if (form.has("website")) {
    const typed = String(form.get("website")).trim();
    const website = normaliseWebsite(typed);
    if (typed && !website) errors.push("Your website should look like yourshop.co.uk.");
    else settings.website = website;
  }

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
  // The days the shop is closed, from the opening hours.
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

export function renderDashboard({ settings, summary, status, errors = [], notice = null, formValues = null, account = null }) {
  const next = nextOpening(settings);
  const shopNow = status.shopOpen ? "Open now" : `Closed${next ? `, opens ${next.when} at ${next.time}` : ""}`;
  const maxType = Math.max(1, ...Object.values(summary.byType));

  const bars = typeBars(settings, summary.byType)
    .map(([type, label]) => {
      const count = summary.byType[type] ?? 0;
      return `<div class="bar"><span>${esc(label)}</span><span class="track"><span class="fill" style="width:${Math.round((count / maxType) * 100)}%"></span></span><strong>${count}</strong></div>`;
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
          return `<tr><td>${esc(formatWhen(e.created_at))}</td><td>${esc(e.name ?? e.wa_id)}<small>${esc(enquiryLabel(e.type, e.details))}</small></td><td>${esc(details)}</td><td>${state}</td></tr>`;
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
      <h1>${features.whatsapp ? "Your WhatsApp, in full bloom" : "Your messages, in full bloom"}</h1>
      <p class="muted">Instant replies, wedding and funeral enquiry forms and alerts, all tended for you.</p>
      ${noticeHtml}${errorHtml}

      <div class="grid">
        <section class="card">
          <h2>Status <span class="pill ${status.enabled ? "on" : "off"}">${status.enabled ? "On" : "Off"}</span></h2>
          <p>${
            status.enabled
              ? "Customers get instant replies, enquiry questions and delivery answers. New enquiries show in your inbox."
              : "Messages are still saved in your inbox, but customers get no automatic replies."
          }</p>
          <form method="post" action="/admin/toggle">
            <input type="hidden" name="enabled" value="${status.enabled ? "false" : "true"}">
            <button type="submit" class="${status.enabled ? "secondary" : ""}">${status.enabled ? "Turn off" : "Turn on"}</button>
          </form>
          <dl class="rows">
            <dt>Inbox</dt><dd><a href="/admin/inbox">${inboxLine(status)}</a></dd>
            <dt>Shop</dt><dd>${esc(shopNow)}</dd>
            ${
              features.whatsapp
                ? `<dt>WhatsApp number</dt><dd>${esc(status.number || "Not set")}</dd>
            <dt>Templates</dt><dd>${status.templates ? "Set up" : "Not set up"}</dd>`
                : ""
            }
            <dt>Instagram</dt><dd>${status.instagram ? `@${esc(status.instagram)}` : `<a href="/admin/connect">Not connected</a>`}</dd>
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
        <p><a href="/admin/details">Change your shop details</a></p>
      </section>
    </main>
    ${footer()}`
  );
}

// The dashboard's Inbox line: customers waiting for a reply (an open enquiry), and customer messages
// nobody has looked at yet.
export function inboxLine({ waiting = 0, unread = 0 }) {
  const unreadText = unread ? `${unread} unread ${unread === 1 ? "message" : "messages"}` : "";
  if (waiting) return `${waiting} waiting for a reply${unread ? `, ${unreadText}` : ""}`;
  return unreadText || "Nothing waiting";
}

// --- Routes ---

// Handles /admin pages for the shop in ctx. The server only calls it for someone signed in, with
// ctx.account set (see requireAccount in account.js). Returns true if it handled the request.
export async function handleAdmin({ req, res, url, readBody, ctx }) {
  if (!url.pathname.startsWith("/admin")) return false;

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

  if (!ctx.account) {
    redirect("/login");
    return true;
  }

  // The inbox, its data and photos.
  if (await handleInbox({ req, res, url, readBody, ctx })) return true;

  // The Enquiries tab: the shop's enquiry types and their questions (enquiries-page.js).
  if (await handleEnquiries({ req, res, url, readBody, ctx, send, redirect, waiting: waitingCount(ctx.store) })) return true;

  // The Posts tab: Instagram posts with comment keywords (posts-page.js).
  if (await handlePosts({ req, res, url, readBody, ctx, send, redirect, waiting: waitingCount(ctx.store) })) return true;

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
          templates: ctx.templates,
          instagram: ctx.instagramUsername ?? null,
          waiting: waitingCount(ctx.store),
          unread: unreadCount(ctx.store, { floristId: ctx.floristId }),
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

  const detailsSection = url.pathname.match(/^\/admin\/details\/(about|messages)$/);
  if (detailsSection && req.method === "POST") {
    const section = detailsSection[1];
    const form = new URLSearchParams((await readBody(req)).toString("utf8"));
    const parse = { about: parseSettingsForm, messages: parseMessagesForm }[section];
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

  // Connecting WhatsApp (connect-page.js); the server supplies the shop's connection and progress.
  if (url.pathname === "/admin/connect" && req.method === "GET" && ctx.connectPage) {
    send(200, ctx.connectPage({ settings: ctx.getSettings(), waiting: waitingCount(ctx.store), account: ctx.account, instagramOutcome: url.searchParams.get("instagram") }));
    return true;
  }

  if (url.pathname === "/admin" && req.method === "GET") {
    const notices = {
      on: features.whatsapp ? "WhatsApp automation is on." : "Automatic replies are on.",
      off: features.whatsapp ? "WhatsApp automation is off. Messages are still saved." : "Automatic replies are off. Messages are still saved.",
    };
    dashboard({ notice: notices[url.searchParams.get("notice")] ?? null });
    return true;
  }

  send(404, page("Not found", `<main class="wrap"><p>Not found. <a href="/admin">Back to ${PRODUCT}</a></p></main>`));
  return true;
}
