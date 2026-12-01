// The shared inbox in the Admin Console, at /admin/inbox.
// The team sees every customer conversation, the enquiry details beside it, and replies
// (text or photos) from the shop's WhatsApp number.
//
// Pages and data (all behind the Admin Console login):
//   GET  /admin/inbox[/<number>]                         the inbox page
//   GET  /admin/inbox.js                                 the page's script (inbox-client.js)
//   GET  /admin/api/conversations                        conversation list
//   GET  /admin/api/conversations/<number>               one conversation
//   POST /admin/api/conversations/<number>/reply         { text }
//   POST /admin/api/conversations/<number>/photo         { data (base64), mimeType, caption }
//   POST /admin/api/conversations/<number>/follow-up     sends the follow-up template
//   POST /admin/api/conversations/<number>/hand-back     turns the assistant back on
//   POST /admin/api/conversations/<number>/done          marks it answered
//   POST /admin/api/conversations/<number>/delete        deletes everything stored about the customer
//   GET  /admin/media/<media id>                         shows a customer's photo (WhatsApp's, or a kept Instagram one)

import fs from "node:fs";
import { TYPE_LABELS, describeEnquiry, enquiryLabel } from "./flows.js";
import { formatPhone } from "./florist.js";
import { features } from "./features.js";
import { instagramWindow, isInstagramKey } from "./instagram.js";
import { PRODUCT, adminHeader, esc, page } from "./layout.js";
import { UNTIL_HANDED_BACK } from "./time.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// A customer: a WhatsApp number, or "ig-" and an Instagram-scoped ID.
const WA_ID = /^(\d{6,15}|ig-\d{1,30})$/;
const KEY = "(\\d{6,15}|ig-\\d{1,30})";

// How the inbox names a customer and which channel they're on.
function who(waId, name, username) {
  if (isInstagramKey(waId)) {
    const handle = username ? `@${username}` : "Instagram customer";
    return { channel: "instagram", name: name ?? handle, phone: handle };
  }
  return { channel: "whatsapp", name: name ?? formatPhone(waId), phone: formatPhone(waId) };
}

// The reply window for the customer's channel: WhatsApp's 24 hours, or Instagram's 7 days for people.
const windowFor = (waId, lastInbound, now) => (isInstagramKey(waId) ? instagramWindow(lastInbound, now) : windowInfo(lastInbound, now));
const MAX_PHOTO_BYTES = 5 * 1024 * 1024; // WhatsApp's limit for images
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const CLIENT_SCRIPT = fs.readFileSync(new URL("./inbox-client.js", import.meta.url), "utf8");

// --- Data ---

// How long until WhatsApp stops allowing free-form replies to this customer.
export function windowInfo(lastInbound, now = new Date()) {
  if (!lastInbound) return { open: false, remainingMinutes: 0 };
  const remaining = DAY - (now - new Date(lastInbound));
  return { open: remaining > 0, remainingMinutes: Math.max(0, Math.floor(remaining / MINUTE)) };
}

function preview(type, body) {
  if (body) return body.length > 90 ? `${body.slice(0, 87)}...` : body;
  const labels = { image: "📷 Photo", audio: "🎤 Voice note", video: "🎬 Video", document: "📄 Document", location: "📍 Location" };
  return labels[type] ?? "Message";
}

// Only Instagram conversations are shown while WhatsApp is switched off (features.js).
const shown = (waId) => features.whatsapp || isInstagramKey(waId);

// How many customers are waiting for a reply from the team.
export function waitingCount(store) {
  return new Set(store.openEnquiries().map((e) => e.wa_id).filter(shown)).size;
}

// How many customer messages nobody from the shop has seen yet (the conversation not opened in the inbox
// since, nor replied to), across all conversations: each message counts, so a customer who messages
// again counts again. A DM the assistant answered doesn't make an enquiry, but someone should look.
export function unreadCount(store, { floristId = "", now = new Date() } = {}) {
  return conversationList(store, { floristId, now }).reduce((sum, c) => sum + c.unread, 0);
}

export function conversationList(store, { now = new Date(), floristId = "", days = 30, limit = 100 } = {}) {
  const rows = store.conversationList({ since: new Date(now.getTime() - days * DAY), excludeWaId: floristId, limit });
  return rows.filter((r) => shown(r.wa_id)).map((r) => ({
    waId: r.wa_id,
    ...who(r.wa_id, r.name, r.username),
    lastAt: r.last_at,
    // For conversations waiting on the team, show what the customer said, not the assistant's reply.
    preview: r.waiting_since ? preview(r.last_in_type, r.last_in_body) : preview(r.last_type, r.last_body),
    previewFrom: r.waiting_since ? "customer" : r.last_sender,
    needsReply: Boolean(r.waiting_since),
    waitingMinutes: r.waiting_since ? Math.max(0, Math.round((now - new Date(r.waiting_since)) / MINUTE)) : null,
    type: r.latest_type ?? null,
    typeLabel: r.latest_title ?? TYPE_LABELS[r.latest_type] ?? (r.latest_type ? enquiryLabel(r.latest_type) : null),
    window: windowFor(r.wa_id, r.last_in, now),
    assistantPaused: Boolean(r.handover_until) && now < new Date(r.handover_until),
    // First messaged the shop in the last 3 days (past chats imported from the WhatsApp Business app
    // count, so a regular from before Stem Chat isn't new). Highlighted until the team replies.
    // Customer messages nobody from the shop has seen yet (not opened in the inbox, not replied to).
    unread: Number(r.unread ?? 0),
    newCustomer: isNewCustomer(r.first_at, now),
    highlight: isNewCustomer(r.first_at, now) && !r.team_replied,
  }));
}

const NEW_CUSTOMER_DAYS = 3;
const isNewCustomer = (firstAt, now) => Boolean(firstAt) && now - new Date(firstAt) < NEW_CUSTOMER_DAYS * DAY;

export function conversationDetail(store, waId, { now = new Date() } = {}) {
  const name = store.customerName(waId);
  const messages = store.conversationMessages(waId, 200);
  if (!name && messages.length === 0) return null;

  const state = store.getState(waId);
  const enquiry = store.latestEnquiryFor(waId);
  const needsReply = store.openEnquiries().some((e) => e.wa_id === waId);

  return {
    customer: { waId, ...who(waId, name, store.customerProfile(waId)?.username) },
    messages: messages.map((m) => ({
      id: m.id,
      at: m.created_at,
      direction: m.direction,
      sender: m.sender ?? (m.direction === "in" ? "customer" : "assistant"),
      type: m.type,
      body: m.body,
      mediaId: m.media_id,
      origin: m.origin ?? null,
    })),
    enquiry: enquiry
      ? {
          type: enquiry.type,
          label: enquiryLabel(enquiry.type, enquiry.details),
          lines: describeEnquiry(enquiry.details).filter((l) => !l.startsWith("lastMessage")),
          status: enquiry.status,
        }
      : null,
    needsReply,
    // neverMessaged: an Instagram customer Stem Chat messaged first (a comment keyword's DM), who hasn't answered.
    window: { ...windowFor(waId, store.lastInboundAt(waId), now), neverMessaged: !store.lastInboundAt(waId) },
    assistantPaused: Boolean(state.handover_until) && now < new Date(state.handover_until),
  };
}

// Records a message the team sent from the WhatsApp Business app (coexistence "message echoes"),
// so it appears in the inbox and counts as the team replying: the assistant goes quiet in that chat
// until it's handed back.
export function recordAppEcho(store, echo, now = new Date()) {
  const waId = echo.to;
  if (!waId) return false;
  const saved = store.saveMessage({
    id: echo.id,
    waId,
    direction: "out",
    type: echo.type ?? "text",
    body: echo.text?.body ?? echo.image?.caption ?? null,
    at: echo.timestamp ? new Date(Number(echo.timestamp) * 1000) : now,
    sender: "team",
    mediaId: echo.image?.id ?? null,
    origin: "app",
  });
  if (saved) {
    store.markAnswered(waId, now);
    store.setHandover(waId, "team_replied", UNTIL_HANDED_BACK);
  }
  return saved;
}

// --- Page ---

const INBOX_STYLE = `
  body.inbox-page { height:100vh; height:100dvh; display:flex; flex-direction:column; overflow:hidden; }
  .inbox { flex:1; min-height:0; display:grid; grid-template-columns:340px 1fr; width:100%; max-width:1280px; margin:0 auto; background:var(--card); border-left:1px solid var(--line); border-right:1px solid var(--line); box-shadow:var(--shadow); }
  .list { display:flex; flex-direction:column; min-height:0; border-right:1px solid var(--line); }
  .list-head { padding:14px 16px; display:flex; justify-content:space-between; align-items:center; gap:8px; border-bottom:1px solid var(--line); }
  .list-head strong { font-family:var(--serif); font-size:20px; font-weight:600; }
  .list-head label { margin:0; font-weight:500; display:flex; gap:6px; align-items:center; font-size:14px; color:var(--muted); }
  .filters { display:flex; gap:6px; padding:10px 16px; border-bottom:1px solid var(--line); }
  .filters button { min-height:36px; padding:6px 14px; font-size:14px; background:transparent; color:var(--ink); border:1px solid var(--line); }
  .filters button:hover { background:var(--bg); }
  .filters button[aria-pressed=true] { background:var(--petal-bg); color:var(--rose); border-color:var(--rose-soft); }
  #conversations { overflow-y:auto; flex:1; }
  .conv { display:grid; gap:2px; padding:13px 16px; border-bottom:1px solid var(--line); color:inherit; text-decoration:none; }
  .conv:hover { background:var(--bg); }
  .conv.unread .name { font-weight:800; color:var(--ink); }
  .conv.unread .prev { color:var(--ink); font-weight:700; }
  .conv .when { display:flex; gap:6px; align-items:center; }
  .conv .count { background:var(--rose); color:var(--card); border-radius:999px; min-width:20px; padding:1px 6px; font-size:12px; font-weight:800; text-align:center; }
  .conv.new { background:var(--ok-bg); box-shadow:inset 4px 0 0 var(--stem); }
  .conv.new .name { color:var(--stem); }
  .pill.new { background:var(--stem); color:var(--card); }
  .pill.ig { background:var(--petal-bg); color:var(--rose); }
  .conv[aria-current=true] { background:var(--petal-bg); box-shadow:inset 4px 0 0 var(--rose); }
  .conv .row1 { display:flex; justify-content:space-between; gap:8px; }
  .conv .name { font-weight:700; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .conv .time { color:var(--muted); font-size:13px; white-space:nowrap; }
  .conv .prev { color:var(--muted); font-size:14px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .conv .tags { display:flex; gap:6px; flex-wrap:wrap; margin-top:2px; }
  .pill.tag { background:var(--ok-bg); color:var(--ok); }
  .thread { display:flex; flex-direction:column; min-width:0; min-height:0; background-color:var(--chat-bg); background-image:radial-gradient(circle at 20px 20px, color-mix(in srgb, var(--rose-soft) 22%, transparent) 2.5px, transparent 3px), radial-gradient(circle at 60px 60px, color-mix(in srgb, var(--leaf) 22%, transparent) 2.5px, transparent 3px); background-size:80px 80px; }
  .thread-head { background:var(--card); padding:10px 16px; border-bottom:1px solid var(--line); display:flex; gap:12px; align-items:center; flex-wrap:wrap; }
  .thread-head .who { flex:1; min-width:140px; }
  .thread-head .who strong { font-family:var(--serif); font-size:19px; font-weight:600; }
  .thread-head .head-actions { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
  .small { font-size:13px; }
  .enquiry { background:var(--card); margin:12px 16px 0; border-radius:16px; padding:8px 16px; border:1px solid var(--line); border-left:4px solid var(--rose-soft); font-size:14px; box-shadow:var(--shadow); }
  .enquiry summary { font-weight:800; color:var(--rose); cursor:pointer; padding:4px 0; }
  .enquiry ul { margin:4px 0 6px; padding-left:18px; }
  .messages { flex:1; min-height:0; overflow-y:auto; padding:16px; display:flex; flex-direction:column; gap:6px; }
  .bubble { max-width:min(78%, 560px); padding:9px 13px; border-radius:16px; white-space:pre-wrap; overflow-wrap:anywhere; font-size:15px; box-shadow:0 1px 2px rgba(80,55,40,0.08); }
  .bubble.customer { align-self:flex-start; background:var(--bubble-in); border-top-left-radius:4px; }
  .bubble.team { align-self:flex-end; background:var(--bubble-team); border-top-right-radius:4px; }
  .bubble.assistant { align-self:flex-end; background:var(--bubble-bot); border-top-right-radius:4px; border:1px dashed var(--line); }
  .bubble .meta { font-size:12px; color:var(--muted); margin-top:4px; text-align:right; }
  .bubble img { max-width:100%; max-height:320px; border-radius:12px; display:block; margin-bottom:4px; background:var(--bg); }
  .day-sep { align-self:center; font-size:12px; font-weight:700; color:var(--muted); background:var(--card); border:1px solid var(--line); padding:2px 12px; border-radius:999px; margin:8px 0; }
  .composer { background:var(--card); border-top:1px solid var(--line); padding:10px 12px; }
  .quick { display:flex; gap:6px; overflow-x:auto; padding-bottom:8px; }
  .quick button { white-space:nowrap; font-size:13px; font-weight:600; padding:6px 12px; min-height:36px; background:var(--petal-bg); color:var(--ink); border:1px solid transparent; }
  .quick button:hover { background:var(--petal-bg); border-color:var(--rose-soft); }
  .compose-row { display:flex; gap:8px; align-items:flex-end; }
  .compose-row textarea { flex:1; resize:none; max-height:160px; border-radius:22px; padding-left:16px; }
  .compose-status { min-height:20px; margin-top:4px; }
  .compose-status.err { color:var(--warn); }
  .empty { margin:auto; text-align:center; color:var(--muted); padding:24px; font-family:var(--serif); font-size:18px; font-style:italic; }
  .back { display:none; }
  @media (max-width:760px) {
    .inbox { grid-template-columns:1fr; border:0; }
    .inbox.has-selection .list { display:none; }
    .inbox:not(.has-selection) .thread { display:none; }
    .back { display:inline-flex; }
    .bubble { max-width:88%; }
  }
`;

export function renderInboxPage({ settings, waiting, followUp, selected, account = null }) {
  // Settings for the page's script. "<" is escaped so the JSON can't close the script tag.
  const config = JSON.stringify({
    shopName: settings.shopName,
    quickReplies: settings.quickReplies ?? [],
    followUp: Boolean(followUp),
  }).replace(/</g, "\\u003c");

  return page(
    `Inbox – ${settings.shopName} · ${PRODUCT}`,
    `${adminHeader({ shopName: settings.shopName, active: "inbox", waiting, account })}
    <main class="inbox${selected ? " has-selection" : ""}" id="inbox">
      <section class="list" aria-label="Conversations">
        <div class="list-head">
          <strong>Conversations</strong>
          <label><input type="checkbox" id="sound"> Sound</label>
        </div>
        <div class="filters" role="group" aria-label="Show">
          <button type="button" data-filter="all" aria-pressed="true">All</button>
          <button type="button" data-filter="waiting" aria-pressed="false">Waiting for a reply</button>
        </div>
        <div id="conversations"><p class="empty">Loading…</p></div>
      </section>
      <section class="thread" id="thread" aria-label="Conversation">
        <p class="empty">Choose a conversation.</p>
      </section>
    </main>
    <script id="inbox-config" type="application/json">${config}</script>
    <script src="/admin/inbox.js" defer></script>`,
    { extraStyle: INBOX_STYLE }
  ).replace("<body>", '<body class="inbox-page">');
}

// --- Routes ---

const ERRORS = {
  window_closed: "This customer last messaged too long ago to reply: more than 24 hours on WhatsApp (use the follow-up message), or 7 days on Instagram.",
  not_on_instagram: "That can't be sent on Instagram yet.",
  empty: "Type a message first.",
  too_long: "That message is too long.",
  bad_photo: "Please choose a JPEG or PNG photo.",
  photo_too_big: "That photo is too big. Photos can be up to 5 MB.",
  no_template: "The follow-up template isn't set up yet (CUSTOMER_FOLLOWUP_TEMPLATE).",
  not_found: "Conversation not found.",
  send_failed: "Meta didn't accept the message. Check the server log for details.",
  forbidden: "Not allowed.",
  too_large: "That's too large to send.",
};

function firstName(name) {
  return String(name ?? "").split(" ")[0] || "there";
}

// Handles inbox pages and data. Returns true if it handled the request. Assumes the user is logged in.
export async function handleInbox({ req, res, url, readBody, ctx }) {
  const p = url.pathname;
  const isInbox =
    p === "/admin/inbox" ||
    p.startsWith("/admin/inbox/") ||
    p === "/admin/inbox.js" ||
    p.startsWith("/admin/api/") ||
    p.startsWith("/admin/media/");
  if (!isInbox) return false;

  const now = new Date();
  const { store } = ctx;
  const json = (status, data) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(data));
    return true;
  };
  const fail = (status, code) => json(status, { error: code, message: ERRORS[code] ?? code });

  // The page and its script.
  if (req.method === "GET" && p === "/admin/inbox.js") {
    res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" });
    res.end(CLIENT_SCRIPT);
    return true;
  }
  const pageMatch = p.match(new RegExp(`^/admin/inbox(?:/${KEY})?$`));
  if (req.method === "GET" && pageMatch) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY" });
    res.end(
      renderInboxPage({
        settings: ctx.getSettings(),
        waiting: waitingCount(store),
        followUp: ctx.followUpTemplate,
        selected: pageMatch[1] ?? null,
        account: ctx.account ?? null,
      })
    );
    return true;
  }

  // Customers' photos: WhatsApp's are fetched from Meta when shown; Instagram's are kept (store.photo).
  const mediaMatch = p.match(/^\/admin\/media\/([\w.-]{1,100})$/);
  if (req.method === "GET" && mediaMatch) {
    // A kept Instagram photo is looked up in this shop's own messages only.
    const media = store.photo(mediaMatch[1]) ?? (mediaMatch[1].startsWith("igphoto-") ? null : await ctx.fetchMedia(mediaMatch[1]).catch(() => null));
    if (!media) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Photo not available");
      return true;
    }
    res.writeHead(200, { "Content-Type": media.mimeType, "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" });
    res.end(media.bytes);
    return true;
  }

  // Data. Changes must come from the inbox page itself: browsers won't let other sites add this header.
  if (req.method === "POST" && req.headers["x-requested-with"] !== "inbox") return fail(403, "forbidden");

  if (req.method === "GET" && p === "/admin/api/conversations") {
    return json(200, {
      conversations: conversationList(store, { now, floristId: ctx.floristId }),
      waiting: waitingCount(store),
    });
  }

  const match = p.match(new RegExp(`^/admin/api/conversations/${KEY}(?:/([a-z-]+))?$`));
  if (!match || !WA_ID.test(match[1])) return fail(404, "not_found");
  const [, waId, action] = match;

  const detail = conversationDetail(store, waId, { now });
  if (!detail) return fail(404, "not_found");

  if (req.method === "GET" && !action) {
    // ?seen=1: the inbox has it open on screen. The super-admin looking in doesn't count as the shop reading it.
    if (url.searchParams.get("seen") === "1" && !ctx.account?.superAdmin) store.markRead(waId, now);
    return json(200, detail);
  }
  if (req.method !== "POST") return fail(404, "not_found");

  if (Number(req.headers["content-length"] ?? 0) > MAX_REQUEST_BYTES) return fail(413, "too_large");
  let body = {};
  try {
    const raw = (await readBody(req)).toString("utf8");
    body = raw ? JSON.parse(raw) : {};
  } catch {
    body = {};
  }

  // The team takes over: answered, and the assistant stays quiet until they hand the chat back.
  const teamReplied = () => {
    store.markAnswered(waId, now);
    store.setHandover(waId, "team_replied", UNTIL_HANDED_BACK);
  };

  switch (action) {
    case "reply": {
      const text = String(body.text ?? "").trim();
      if (!text) return fail(400, "empty");
      if (text.length > 4096) return fail(400, "too_long");
      if (!detail.window.open) return fail(409, "window_closed");
      const result = await ctx.sendToCustomer(waId, { kind: "text", body: text, sender: "team" });
      if (!result.ok) return fail(502, "send_failed");
      teamReplied();
      return json(200, { ok: true });
    }

    case "photo": {
      if (isInstagramKey(waId)) return fail(400, "not_on_instagram");
      const mimeType = String(body.mimeType ?? "");
      if (!["image/jpeg", "image/png"].includes(mimeType) || typeof body.data !== "string") return fail(400, "bad_photo");
      const bytes = Buffer.from(body.data, "base64");
      if (bytes.length === 0) return fail(400, "bad_photo");
      if (bytes.length > MAX_PHOTO_BYTES) return fail(413, "photo_too_big");
      if (!detail.window.open) return fail(409, "window_closed");
      const caption = String(body.caption ?? "").trim().slice(0, 1024);
      let mediaId;
      try {
        mediaId = await ctx.uploadMedia(bytes, mimeType);
      } catch (err) {
        console.error("Photo upload failed:", err.message);
        return fail(502, "send_failed");
      }
      const result = await ctx.sendToCustomer(waId, { kind: "image", uploadedMediaId: mediaId, caption, sender: "team" });
      if (!result.ok) return fail(502, "send_failed");
      teamReplied();
      return json(200, { ok: true });
    }

    case "follow-up": {
      if (isInstagramKey(waId)) return fail(400, "not_on_instagram");
      if (!ctx.followUpTemplate) return fail(400, "no_template");
      const result = await ctx.sendToCustomer(waId, {
        kind: "template",
        name: ctx.followUpTemplate,
        language: ctx.templateLanguage ?? "en_GB",
        params: [firstName(detail.customer.name), ctx.getSettings().shopName],
        sender: "team",
      });
      if (!result.ok) return fail(502, "send_failed");
      return json(200, { ok: true });
    }

    case "hand-back":
      store.clearHandover(waId);
      store.setAwaiting(waId, null);
      return json(200, { ok: true });

    case "done":
      store.markAnswered(waId, now);
      return json(200, { ok: true });

    case "delete":
      store.deleteCustomer(waId);
      return json(200, { ok: true });

    default:
      return fail(404, "not_found");
  }
}
