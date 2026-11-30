// The Posts tab at /admin/posts (the Comment keywords PRD, W1–W4): Instagram posts with a keyword
// that people comment to get a public reply and one DM (keywords.js).
//
//   GET  /admin/posts                       the list, with totals
//   GET  /admin/posts/new                   a new post: photo, caption, keyword, reply, DM, when
//   POST /admin/posts/new                   publish now or schedule it
//   GET  /admin/posts/existing              the account's recent posts, to add a keyword to one
//   GET  /admin/posts/existing/<media ID>   the keyword form for one of them
//   POST /admin/posts/existing/<media ID>   save it
//   GET  /admin/posts/<id>                  one post: edit, pause, activity and totals
//   POST /admin/posts/<id>                  save edits
//   POST /admin/posts/<id>/pause|resume|cancel|retry
//   GET  /admin/posts/website-pages?q=…     pages on the shop's website matching what was typed (JSON)
//   GET  /admin/posts/link-preview?url=…    a page's title and photo, to check a pasted link (JSON)
//
// The photo is cropped or padded and made into a JPEG in the browser (a small script), and sent as a
// data URL in the form; publishing.js checks it again. Everything else works without JavaScript.
//
// The link under the DM: if the shop has added its website in Shop details, the florist can search it
// and tap the right flower (website.js), or paste a link. Pasted links are forgiving (no https://
// needed), show the page's title and photo to check, and get tracking tags added when saved.
//
// ctx (from server.js's adminContextFor): store, getSettings, account, instagramApi (or null),
// instagramUsername, photoDir, publicUrl, publishSoon().

import fs from "node:fs";
import path from "node:path";
import { POST_PERMISSIONS } from "./instagram.js";
import { checkPhoto } from "./jpeg.js";
import {
  DEFAULT_BUTTON_LABEL,
  DEFAULT_DM,
  DEFAULT_LINK,
  DEFAULT_PUBLIC_REPLY,
  LIMITS,
  SKIP_REASONS,
  captionWithKeyword,
  checkPostFields,
  normaliseKeyword,
} from "./keywords.js";
import { adminHeader, esc, footer, page, PRODUCT } from "./layout.js";
import { savePhoto } from "./publishing.js";
import { TIME_ZONE } from "./time.js";
import { findPages, normaliseLink, pagePreview, withTracking } from "./website.js";

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const HOUR = 60 * MINUTE;
const MAX_FORM_BYTES = 12 * 1024 * 1024; // an 8 MB photo as a data URL, and the rest
const PAGE_SIZE = 50;

const STYLE = `
  .posts { list-style:none; padding:0; margin:0; }
  .posts li { display:flex; gap:14px; align-items:center; padding:12px 0; border-bottom:1px solid var(--line); flex-wrap:wrap; }
  .posts img, .thumb { width:64px; height:64px; object-fit:cover; border-radius:10px; background:var(--line); flex:none; }
  .posts .what { flex:1; min-width:200px; }
  .pill { display:inline-block; border-radius:999px; padding:1px 10px; font-size:13px; font-weight:700; background:var(--bg); border:1px solid var(--line); }
  .pill.live { background:var(--ok-bg); color:var(--ok); border-color:transparent; }
  .pill.failed { background:var(--warn-bg); color:var(--warn); border-color:transparent; }
  .kw { font-weight:800; letter-spacing:0.04em; color:var(--rose); }
  .totals { display:flex; gap:10px; flex-wrap:wrap; margin:8px 0; }
  .totals div { background:var(--bg); border-radius:12px; padding:8px 14px; min-width:110px; }
  .totals strong { display:block; font-size:22px; }
  .editor { display:grid; grid-template-columns:minmax(0,1fr) 340px; gap:20px; align-items:start; }
  @media (max-width: 860px) { .editor { grid-template-columns:1fr; } }
  .shapes { display:flex; gap:6px; flex-wrap:wrap; margin:8px 0; }
  .shapes label { display:inline-flex; gap:6px; align-items:center; border:1px solid var(--line); border-radius:999px; padding:4px 12px; font-weight:600; margin:0; }
  .shapes input { width:auto; min-height:0; }
  .check { display:flex; gap:8px; align-items:center; font-weight:600; margin-top:10px; }
  .check input { width:auto; min-height:0; }
  .preview { position:sticky; top:12px; background:var(--chat-bg, var(--bg)); border:1px solid var(--line); border-radius:18px; padding:14px; max-height:85vh; overflow-y:auto; }
  .preview h2 { font-size:16px; margin:0 0 8px; }
  .preview h3 { font-size:13px; text-transform:uppercase; letter-spacing:0.06em; color:var(--muted); margin:14px 0 6px; }
  .ig-post { background:var(--card); border-radius:12px; overflow:hidden; box-shadow:var(--shadow); }
  .ig-post canvas, .ig-post img { display:block; width:100%; height:auto; background:var(--line); }
  .ig-post .cap { padding:8px 10px; font-size:14px; white-space:pre-wrap; overflow-wrap:anywhere; }
  .comment { font-size:14px; margin:6px 0; overflow-wrap:anywhere; }
  .comment.reply { margin-left:22px; }
  .ig-button { background:var(--card); border-radius:10px; padding:8px 12px; margin:-2px 0 8px; box-shadow:var(--shadow); text-align:center; font-weight:600; font-size:14px; max-width:92%; overflow-wrap:anywhere; }
  .bubble { background:var(--card); border-radius:14px; padding:9px 12px; margin:8px 0; box-shadow:var(--shadow); white-space:pre-wrap; font-size:14px; max-width:92%; overflow-wrap:anywhere; }
  table.activity { width:100%; border-collapse:collapse; font-size:14px; }
  table.activity th, table.activity td { text-align:left; padding:8px 6px; border-bottom:1px solid var(--line); vertical-align:top; }
  table.activity .err { color:var(--warn); font-size:13px; }
  @media (max-width: 640px) {
    table.activity thead { display:none; }
    table.activity tr { display:block; border-bottom:1px solid var(--line); padding:8px 0; }
    table.activity td { display:block; border:0; padding:2px 0; }
    table.activity td[data-label]::before { content:attr(data-label) ": "; font-weight:700; }
  }
  .muted.small { font-size:13px; }
  label.sub { font-weight:600; font-size:14px; margin-top:10px; }
  .page-choices { list-style:none; padding:0; margin:4px 0 8px; display:grid; gap:6px; }
  .page-choice { display:flex; justify-content:flex-start; gap:10px; align-items:center; width:100%; text-align:left; background:var(--card); color:var(--ink); border:1px solid var(--line); border-radius:12px; padding:6px 10px; min-height:56px; font:inherit; font-weight:600; cursor:pointer; box-shadow:none; }
  .page-choice:hover { border-color:var(--accent); }
  .page-choice[aria-pressed="true"] { border:2px solid var(--accent); background:var(--bg); }
  .page-choice img, .page-choice .noimg, .link-card img { width:44px; height:44px; object-fit:cover; border-radius:8px; background:var(--line); flex:none; }
  .page-choice .chosen { margin-left:auto; color:var(--accent); font-size:13px; }
  .link-card { display:flex; gap:10px; align-items:center; font-size:14px; margin:6px 0; padding:6px 10px; border-radius:12px; background:var(--bg); overflow-wrap:anywhere; }
  .link-card[hidden] { display:none; }
  .link-card.bad { background:var(--warn-bg); color:var(--warn); }
  details.how { font-size:14px; margin:4px 0 8px; }
  details.how summary { cursor:pointer; color:var(--accent); font-weight:600; }
`;

const STATE_WORDS = { scheduled: "Scheduled", publishing: "Publishing…", live: "Live", failed: "Failed", cancelled: "Cancelled", removed: "Removed from Instagram" };

// --- Times, in the shop's time zone (UK) ---

const londonFormat = new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

// "2026-11-25T14:30" for a datetime-local field.
export function toLocalInput(date) {
  const p = Object.fromEntries(londonFormat.formatToParts(new Date(date)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

// Posts are scheduled on the hour: the time picker offers whole hours (step="3600"), times shown are
// rounded up to the next hour, and minutes sent anyway are ignored. UK time is a whole number of
// hours from UTC, so rounding the moment rounds the UK time too.
export const onTheHour = (date) => new Date(Math.ceil(new Date(date).getTime() / HOUR) * HOUR);
const hourOnly = (value) => String(value ?? "").replace(/^(\d{4}-\d{2}-\d{2}T\d{2}):\d{2}(:\d{2}(\.\d+)?)?$/, "$1:00");

// A datetime-local value, read as UK time, as a Date (or null).
export function fromLocalInput(value) {
  const m = String(value ?? "").match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
  if (!m) return null;
  const asUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  let guess = asUtc;
  for (let i = 0; i < 2; i++) {
    const shown = new Date(toLocalInput(new Date(guess)) + ":00Z").getTime();
    guess += asUtc - shown;
  }
  return new Date(guess);
}

const whenText = (date) =>
  date
    ? new Date(date).toLocaleString("en-GB", { timeZone: TIME_ZONE, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })
    : "";

// --- Reading the forms ---

export function fieldsFromForm(form) {
  const text = (name) => String(form.get(name) ?? "").replace(/\r\n/g, "\n").trim();
  const link = normaliseLink(form.get("link"));
  return {
    keyword: normaliseKeyword(form.get("keyword")),
    product: text("product"),
    price: text("price").replace(/^£\s*/, ""),
    publicReply: text("publicReply"),
    dmText: text("dmText"),
    link: link ? withTracking(link, normaliseKeyword(form.get("keyword"))) : "",
    buttonLabel: text("buttonLabel"),
    caption: text("caption"),
    when: form.get("when") === "later" ? "later" : "now",
    at: hourOnly(form.get("at")),
    photo: String(form.get("photo") ?? ""),
  };
}

// A data URL from the browser → the JPEG's bytes, or null.
export function photoFromDataUrl(dataUrl) {
  const m = String(dataUrl ?? "").match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
  return m ? Buffer.from(m[1], "base64") : null;
}

// --- Pages ---

const errorsHtml = (errors) => (errors.length ? `<div class="notice err">Not saved:<ul>${errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul></div>` : "");

function shell({ settings, title, body, waiting, account, script = "" }) {
  return page(
    `${title} – ${settings.shopName} – ${PRODUCT}`,
    `${adminHeader({ shopName: settings.shopName, active: "posts", waiting, account })}
    <main class="wrap" style="max-width:1120px">${body}</main>
    ${footer()}`,
    { extraStyle: STYLE, script }
  );
}

const pill = (post) => {
  const word = post.paused && post.state === "live" ? "Paused" : STATE_WORDS[post.state] ?? post.state;
  const cls = post.paused ? "" : post.state === "live" ? "live" : post.state === "failed" ? "failed" : "";
  const extra = post.state === "scheduled" ? ` for ${whenText(post.scheduledAt)}` : "";
  return `<span class="pill ${cls}">${esc(word + extra)}</span>`;
};

const thumb = (post) => (post.thumbnailUrl ? `<img src="${esc(post.thumbnailUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : `<span class="thumb" aria-hidden="true"></span>`);

// Whether the connection can do comment keywords: null if fine, otherwise why not.
export function postsBlocked(ctx) {
  if (!ctx.instagramApi) return "not_connected";
  const granted = ctx.instagramApi.permissions;
  if (granted && POST_PERMISSIONS.some((p) => !granted.includes(p))) return "permissions";
  return null;
}

export function renderPostsList({ settings, posts, totals, blocked, notice = null, waiting = 0, account = null }) {
  const rows = posts
    .map((post) => {
      const t = totals[post.id] ?? { matched: 0, replies: 0, dms: 0 };
      const caption = String(post.caption ?? "").replace(/\s+/g, " ").trim();
      return `<li>
        ${thumb(post)}
        <div class="what"><a href="/admin/posts/${post.id}"><span class="kw">${esc(post.keyword)}</span></a> ${pill(post)}<br>
          <span class="muted small">${esc(caption ? (caption.length > 90 ? `${caption.slice(0, 89)}…` : caption) : post.product ?? "")}</span><br>
          <span class="small">${t.matched} matched · ${t.replies} replies · ${t.dms} DMs</span></div>
        <a class="button secondary" href="/admin/posts/${post.id}">Open</a>
      </li>`;
    })
    .join("");
  const actions =
    blocked === "not_connected"
      ? `<div class="notice">Connect your Instagram account first, on <a href="/admin/connect">Channels</a>.</div>`
      : blocked === "permissions"
        ? `<div class="notice">Instagram needs to give Stem Chat permission to publish posts and reply to comments.
            <p style="margin-top:8px"><a class="button" href="/api/instagram/connect">Reconnect Instagram</a></p></div>`
        : `<p><a class="button" href="/admin/posts/new">New post</a> <a class="button secondary" href="/admin/posts/existing">Add a keyword to a post</a></p>`;
  return shell({
    settings,
    title: "Posts",
    waiting,
    account,
    body: `<h1>Posts</h1>
      ${notice ? `<div class="notice ok">${esc(notice)}</div>` : ""}
      <section class="card">
        <p class="muted">Ask people to comment a word, like "Comment RUBY for prices". When they do, Stem Chat replies under their comment
          and sends them one DM. When they answer, the chat is yours: it appears in your inbox and the assistant stays quiet.</p>
        ${actions}
        ${posts.length ? `<ul class="posts">${rows}</ul>` : `<p class="muted">No posts with a keyword yet.</p>`}
      </section>`,
  });
}

// The keyword, product, price, reply, DM and its button: on every form. A new post's form starts with
// the default link; a saved post without one keeps it empty.
function keywordFields(f, settings) {
  const link = "link" in f ? f.link ?? "" : DEFAULT_LINK;
  const label = f.buttonLabel || DEFAULT_BUTTON_LABEL;
  return `<label for="keyword">Keyword people comment (one word)</label>
    <input id="keyword" name="keyword" type="text" maxlength="${LIMITS.keyword}" value="${esc(f.keyword ?? "")}" placeholder="e.g. RUBY" autocapitalize="characters" style="text-transform:uppercase" required>
    <p class="muted small" id="keyword-hint" hidden></p>
    <div class="grid">
      <div><label for="product">Product</label>
        <input id="product" name="product" type="text" maxlength="${LIMITS.product}" value="${esc(f.product ?? "")}" placeholder="e.g. Ruby Handtied"></div>
      <div><label for="price">Price from (£)</label>
        <input id="price" name="price" type="text" maxlength="${LIMITS.price}" value="${esc(f.price ?? "")}" placeholder="e.g. 80" inputmode="decimal"></div>
    </div>
    <label for="publicReply">Public reply, under their comment</label>
    <textarea id="publicReply" name="publicReply" rows="2" maxlength="${LIMITS.publicReply}">${esc(f.publicReply ?? DEFAULT_PUBLIC_REPLY)}</textarea>
    <label for="dmText">DM, sent to them privately</label>
    <textarea id="dmText" name="dmText" rows="4" maxlength="${LIMITS.dm}">${esc(f.dmText ?? DEFAULT_DM)}</textarea>
    <p class="muted small">{username} becomes their Instagram name, {product} and {price} what you typed above.</p>
    <label for="buttonLabel">Button under the DM</label>
    <input id="buttonLabel" name="buttonLabel" type="text" maxlength="${LIMITS.buttonLabel}" value="${esc(label)}" placeholder="e.g. Choose your size">
    ${linkFields(link, settings)}`;
}

// The web page the button opens: found on the shop's website, or pasted. The finder needs JavaScript,
// so it starts hidden and the script shows it.
function linkFields(link, settings) {
  const website = settings?.website ?? null;
  const finder = website
    ? `<label for="link-search">Web page the button opens</label>
    <div id="link-finder" hidden>
      <label for="link-search" class="sub">Search your website</label>
      <input id="link-search" type="text" maxlength="80" placeholder="The flower's name, e.g. Ruby Handtied" autocomplete="off">
      <p class="muted small" id="link-status" aria-live="polite"></p>
      <ul class="page-choices" id="link-results"></ul>
    </div>
    <label for="link" class="sub">Or paste a link</label>`
    : `<label for="link">Web page the button opens</label>`;
  return `${finder}
    <input id="link" name="link" type="text" maxlength="${LIMITS.link}" value="${esc(link)}" placeholder="e.g. ${esc(website ? website.replace(/^https?:\/\//, "") : "yourwebsite.co.uk")}/your-flower" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false">
    <div class="link-card" id="link-card" aria-live="polite" hidden></div>
    <p class="muted small">It opens in Instagram's browser. Leave it empty to send the DM without a button.${website ? "" : ` Add your website in <a href="/admin/details#about">Shop details</a> and Stem Chat can find the page for you.`}</p>
    <details class="how">
      <summary>How do I copy a link?</summary>
      <p><strong>On a phone:</strong> open the flower's page on your website. Tap the address at the top (or the Share button), then Copy. Come back here, press and hold the box above, and tap Paste.</p>
      <p><strong>On a computer:</strong> open the flower's page on your website. Click the address at the top, and press Ctrl+C (⌘+C on a Mac). Come back here, click the box above, and press Ctrl+V (⌘+V).</p>
    </details>`;
}

function previewPanel({ imageUrl = null } = {}) {
  return `<aside class="preview" aria-label="Preview">
    <h2>Preview</h2>
    <div class="ig-post">${imageUrl ? `<img src="${esc(imageUrl)}" alt="" referrerpolicy="no-referrer">` : `<canvas id="photo-preview" width="1080" height="1080" hidden></canvas>`}
      <div class="cap" id="pv-caption"></div></div>
    <h3>A comment</h3>
    <div class="comment"><strong>customer</strong> <span id="pv-comment"></span></div>
    <div class="comment reply"><strong id="pv-shop"></strong> <span id="pv-reply"></span></div>
    <h3>Their DM</h3>
    <div class="bubble" id="pv-dm"></div>
    <div class="ig-button" id="pv-button" hidden></div>
  </aside>`;
}

export function renderNewPost({ settings, fields = {}, errors = [], waiting = 0, account = null, shopUsername = "", now = new Date() }) {
  const f = fields;
  const later = f.when === "later";
  const at = f.at || toLocalInput(onTheHour(now.getTime() + DAY));
  return shell({
    settings,
    title: "New post",
    waiting,
    account,
    script: script(shopUsername, { photo: true }),
    body: `<p><a href="/admin/posts">← Posts</a></p>
      <h1>New post</h1>
      ${errorsHtml(errors)}
      <div class="editor">
        <form method="post" action="/admin/posts/new" id="editor" class="card">
          <h2>Photo</h2>
          <input id="file" type="file" accept="image/*">
          <noscript><p class="notice err">Choosing a photo needs JavaScript switched on.</p></noscript>
          <div class="shapes" role="radiogroup" aria-label="Shape">
            ${[["square", "Square"], ["portrait", "Portrait 4:5"], ["landscape", "Landscape"], ["fit", "Fit, with white edges"]]
              .map(([v, l], i) => `<label><input type="radio" name="shape" value="${v}"${i === 0 ? " checked" : ""}> ${l}</label>`)
              .join("")}
          </div>
          <p class="muted small" id="photo-status">${f.photo ? "Your photo is ready." : "Choose a photo. Instagram needs it between portrait (4:5) and landscape; Fit keeps the whole photo."}</p>
          <input type="hidden" name="photo" id="photo" value="${esc(f.photo ?? "")}">

          <label for="caption">Caption</label>
          <textarea id="caption" name="caption" rows="5" maxlength="${LIMITS.caption}" placeholder="e.g. Our new Ruby Handtied. Comment RUBY for prices and sizes!">${esc(f.caption ?? "")}</textarea>

          <h2>Keyword</h2>
          ${keywordFields(f, settings)}

          <h2>When</h2>
          <label class="check"><input type="radio" name="when" value="now"${later ? "" : " checked"}> Publish now</label>
          <label class="check"><input type="radio" name="when" value="later"${later ? " checked" : ""}> Schedule for</label>
          <input id="at" name="at" type="datetime-local" step="3600" value="${esc(at)}" aria-label="Date and time to publish (UK time)">
          <p><button type="submit" id="publish">Publish</button> <a href="/admin/posts">Cancel</a></p>
        </form>
        ${previewPanel()}
      </div>`,
  });
}

export function renderRecentMedia({ settings, media = [], keyed = new Set(), error = null, waiting = 0, account = null }) {
  const rows = media
    .map((m) => {
      const caption = String(m.caption ?? "").replace(/\s+/g, " ").trim();
      const img = m.media_type === "VIDEO" ? m.thumbnail_url : m.media_url ?? m.thumbnail_url;
      const has = keyed.has(String(m.id));
      return `<li>
        ${img ? `<img src="${esc(img)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : `<span class="thumb"></span>`}
        <div class="what">${esc(caption ? (caption.length > 90 ? `${caption.slice(0, 89)}…` : caption) : "No caption")}<br>
          <span class="muted small">${esc(whenText(m.timestamp))}${has ? " · already has a keyword" : ""}</span></div>
        ${has ? "" : `<a class="button secondary" href="/admin/posts/existing/${esc(m.id)}">Choose</a>`}
      </li>`;
    })
    .join("");
  return shell({
    settings,
    title: "Add a keyword to a post",
    waiting,
    account,
    body: `<p><a href="/admin/posts">← Posts</a></p>
      <h1>Add a keyword to a post</h1>
      <section class="card">
        <p class="muted">Your latest posts on Instagram. Choose one to answer people who comment a keyword on it.</p>
        ${error ? `<div class="notice err">${esc(error)}</div>` : media.length ? `<ul class="posts">${rows}</ul>` : `<p class="muted">No posts found on your Instagram account.</p>`}
      </section>`,
  });
}

export function renderExistingForm({ settings, media, fields = {}, errors = [], waiting = 0, account = null, shopUsername = "" }) {
  const img = media.media_type === "VIDEO" ? media.thumbnail_url : media.media_url ?? media.thumbnail_url;
  return shell({
    settings,
    title: "Add a keyword",
    waiting,
    account,
    script: script(shopUsername, { caption: media.caption ?? "" }),
    body: `<p><a href="/admin/posts/existing">← Your posts</a></p>
      <h1>Add a keyword</h1>
      ${errorsHtml(errors)}
      <div class="editor">
        <form method="post" action="/admin/posts/existing/${esc(media.id)}" id="editor" class="card">
          ${keywordFields(fields, settings)}
          <p><button type="submit">Save</button> <a href="/admin/posts">Cancel</a></p>
        </form>
        ${previewPanel({ imageUrl: img })}
      </div>`,
  });
}

function activityRows(matches) {
  const yesNo = (state, error, skipped) => {
    if (skipped) return "–";
    if (state === "sent") return "Yes";
    if (state === "pending") return error ? "Trying again" : "Sending";
    return "No";
  };
  return matches
    .map((m) => {
      const errors = [m.skipped ? SKIP_REASONS[m.skipped] ?? m.skipped : null, m.replyError && m.replyState !== "sent" ? `Reply: ${m.replyError}` : null, m.dmError && m.dmState !== "sent" ? `DM: ${m.dmError}` : null].filter(Boolean);
      return `<tr>
        <td data-label="Who">@${esc(m.username ?? m.commenterId ?? "someone")}</td>
        <td data-label="Comment">${esc(m.text ?? "")}</td>
        <td data-label="When">${esc(whenText(m.commentedAt ?? m.matchedAt))}</td>
        <td data-label="Reply">${yesNo(m.replyState, m.replyError, m.skipped)}</td>
        <td data-label="DM">${yesNo(m.dmState, m.dmError, m.skipped)}</td>
        <td>${errors.map((e) => `<div class="err">${esc(e)}</div>`).join("")}</td>
      </tr>`;
    })
    .join("");
}

export function renderPost({ settings, post, totals, matches, offset = 0, fields = null, errors = [], notice = null, waiting = 0, account = null, shopUsername = "" }) {
  const t = totals ?? { matched: 0, replies: 0, dms: 0 };
  const f = fields ?? post;
  const editableCaption = post.state === "scheduled";
  const refresh = post.state === "publishing" || (post.state === "scheduled" && new Date(post.scheduledAt) - Date.now() < 2 * MINUTE);
  const buttons = [
    post.state === "live" && !post.paused ? `<form method="post" action="/admin/posts/${post.id}/pause"><button class="secondary" type="submit">Pause</button></form>` : "",
    post.state === "live" && post.paused ? `<form method="post" action="/admin/posts/${post.id}/resume"><button type="submit">Resume</button></form>` : "",
    post.state === "scheduled" ? `<form method="post" action="/admin/posts/${post.id}/cancel" onsubmit="return confirm('Cancel this post? It won\\'t be published.')"><button class="secondary" type="submit">Cancel post</button></form>` : "",
    post.state === "failed" ? `<form method="post" action="/admin/posts/${post.id}/retry"><button type="submit">Try again</button></form>` : "",
  ].join(" ");
  return shell({
    settings,
    title: post.keyword,
    waiting,
    account,
    script: (refresh ? `setTimeout(function () { location.reload(); }, 4000);` : "") + script(shopUsername, { caption: editableCaption ? null : post.caption ?? "" }),
    body: `<p><a href="/admin/posts">← Posts</a></p>
      <h1><span class="kw">${esc(post.keyword)}</span> ${pill(post)}</h1>
      ${notice ? `<div class="notice ok">${esc(notice)}</div>` : ""}
      ${post.state === "failed" && post.error ? `<div class="notice err">${esc(post.error)}</div>` : ""}
      ${post.state === "publishing" && post.error ? `<div class="notice">${esc(post.error)}. Trying again shortly.</div>` : ""}
      ${errorsHtml(errors)}
      <section class="card">
        <div class="totals">
          <div><strong>${t.matched}</strong>comments matched</div>
          <div><strong>${t.replies}</strong>public replies</div>
          <div><strong>${t.dms}</strong>DMs sent</div>
        </div>
        ${post.permalink && post.state !== "removed" ? `<p><a href="${esc(post.permalink)}" target="_blank" rel="noopener">See it on Instagram</a></p>` : ""}
        <p style="display:flex;gap:8px;flex-wrap:wrap">${buttons}</p>
      </section>
      <div class="editor">
        <form method="post" action="/admin/posts/${post.id}" id="editor" class="card">
          <h2>${post.state === "scheduled" ? "Edit the post" : "Edit the keyword and messages"}</h2>
          ${
            editableCaption
              ? `<label for="caption">Caption</label>
                 <textarea id="caption" name="caption" rows="5" maxlength="${LIMITS.caption}">${esc(f.caption ?? "")}</textarea>
                 <label for="at">Publish at (UK time)</label>
                 <input id="at" name="at" type="datetime-local" step="3600" value="${esc(fields?.at ?? toLocalInput(onTheHour(post.scheduledAt)))}">`
              : `<p class="muted small">Instagram doesn't let apps change a post's photo or caption once it's published. Changes here apply to comments from now on.</p>`
          }
          ${keywordFields(f, settings)}
          <p><button type="submit">Save</button></p>
        </form>
        ${previewPanel({ imageUrl: post.thumbnailUrl ?? (post.photoPath ? `/admin/posts/${post.id}/photo` : null) })}
      </div>
      <section class="card">
        <h2>Activity</h2>
        ${
          matches.length
            ? `<table class="activity"><thead><tr><th>Who</th><th>Comment</th><th>When</th><th>Reply</th><th>DM</th><th></th></tr></thead><tbody>${activityRows(matches)}</tbody></table>
               <p>${offset > 0 ? `<a href="/admin/posts/${post.id}?from=${Math.max(0, offset - PAGE_SIZE)}">Newer</a> ` : ""}${matches.length === PAGE_SIZE ? `<a href="/admin/posts/${post.id}?from=${offset + PAGE_SIZE}">Older</a>` : ""}</p>`
            : `<p class="muted">No comments with the keyword yet.</p>`
        }
      </section>`,
  });
}

// The preview, the keyword hint and (on a new post) the photo: drawn by the browser as the florist types.
// caption: the post's fixed caption when it can't be edited (null to read the form's).
function script(shopUsername, { photo = false, caption = null } = {}) {
  const config = JSON.stringify({ shop: shopUsername || "yourshop", photo, caption, maxBytes: 8 * 1024 * 1024 }).replace(/</g, "\\u003c");
  return `
(function () {
  var cfg = ${config};
  var form = document.getElementById("editor");
  if (!form) return;
  function val(name) { var f = form.elements[name]; return f ? String(f.value || "") : ""; }
  function set(id, text) { var n = document.getElementById(id); if (n) n.textContent = text; }
  function fill(text) {
    return text.replace(/\\{username\\}/g, "customer").replace(/\\{product\\}/g, val("product").trim() || "{product}").replace(/\\{price\\}/g, val("price").trim().replace(/^£\\s*/, "") || "{price}");
  }
  // The same as captionAsksFor and captionWithKeyword in keywords.js.
  function words(text) { return String(text || "").toUpperCase().match(/[\\p{L}\\p{N}]+/gu) || []; }
  function asks(text, k) { var w = words(text); return w.indexOf(k) >= 0 && w.some(function (x) { return x.indexOf("COMMENT") === 0; }); }
  function line(k) { return "Comment " + k + " for more info 💬"; }
  function withKeyword(text, k) {
    text = String(text || "").replace(/\\s+$/, "");
    if (!/^[\\p{L}\\p{N}]+$/u.test(k) || asks(text, k)) return text;
    var tags = text.match(/(?:^|\\n\\s*\\n)((?:[ \\t]*#[\\p{L}\\p{N}_]+[ \\t]*\\n?)+)$/u);
    if (tags) return [text.slice(0, tags.index).replace(/\\s+$/, ""), line(k), tags[1].trim()].filter(Boolean).join("\\n\\n");
    return text ? text + "\\n\\n" + line(k) : line(k);
  }
  function draw() {
    var keyword = val("keyword").trim().toUpperCase();
    var editable = cfg.caption === null && Boolean(form.elements.caption);
    var caption = cfg.caption === null ? val("caption") : cfg.caption;
    var shown = editable ? withKeyword(caption, keyword) : caption;
    set("pv-caption", shown ? cfg.shop + " " + shown : cfg.shop);
    set("pv-comment", (keyword ? keyword.charAt(0) + keyword.slice(1).toLowerCase() : "…") + " 😍");
    set("pv-shop", cfg.shop);
    set("pv-reply", fill(val("publicReply")));
    set("pv-dm", fill(val("dmText")));
    var button = document.getElementById("pv-button");
    if (button) {
      button.hidden = !val("link").trim();
      button.textContent = val("buttonLabel").trim() || "Button";
    }
    var hint = document.getElementById("keyword-hint");
    if (hint) {
      var valid = /^[\\p{L}\\p{N}]+$/u.test(keyword);
      var missing = valid && caption !== null && !asks(caption, keyword);
      hint.hidden = !missing;
      hint.textContent = !missing ? ""
        : editable ? "Your caption doesn't ask people to comment " + keyword + ", so we'll add “" + line(keyword) + "”. Write your own in the caption if you prefer."
        : "This post's caption doesn't ask people to comment " + keyword + ". Instagram doesn't let apps change a published caption: add it in the Instagram app.";
    }
  }
  form.addEventListener("input", draw);
  form.addEventListener("change", draw);
  draw();

  // The web page the button opens: search the shop's website, or check a pasted link.
  var link = form.elements.link;
  var card = document.getElementById("link-card");
  function bare(address) { return String(address || "").trim().split("?")[0].split("#")[0].replace(/^https?:[/][/]/i, "").replace(/^www[.]/i, "").replace(/[/]$/, "").toLowerCase(); }
  function later(fn, ms) { var t = null; return function () { clearTimeout(t); t = setTimeout(fn, ms); }; }
  function getJson(address, done) {
    fetch(address, { credentials: "same-origin", headers: { accept: "application/json" } })
      .then(function (r) { return r.json(); })
      .then(done, function () { done({ error: "Stem Chat couldn't reach your website just now." }); });
  }
  function picture(src) {
    if (!src) { var none = document.createElement("span"); none.className = "noimg"; return none; }
    var img = document.createElement("img");
    img.src = src; img.alt = ""; img.referrerPolicy = "no-referrer"; img.loading = "lazy";
    return img;
  }
  var checked = null;
  function checkLink() {
    if (!link || !card) return;
    var value = link.value.trim();
    if (!value) { card.hidden = true; checked = null; return; }
    if (value === checked) return;
    checked = value;
    card.hidden = false; card.className = "link-card"; card.textContent = "Checking the link…";
    getJson("/admin/posts/link-preview?url=" + encodeURIComponent(value), function (page) {
      if (link.value.trim() !== value) return;
      card.textContent = "";
      if (page.error) { card.className = "link-card bad"; card.textContent = page.error; return; }
      card.appendChild(picture(page.image));
      var words = document.createElement("span");
      words.textContent = "The button opens: " + page.title;
      card.appendChild(words);
    });
  }
  if (link) {
    link.addEventListener("input", later(checkLink, 700));
    link.addEventListener("change", checkLink);
    checkLink();
  }

  var finder = document.getElementById("link-finder");
  if (finder && link) {
    finder.hidden = false;
    var search = document.getElementById("link-search");
    var linkStatus = document.getElementById("link-status");
    var results = document.getElementById("link-results");
    var ownSearch = false;
    var asked = null;
    function mark() {
      results.querySelectorAll("button").forEach(function (b) {
        var on = bare(b.dataset.url) === bare(link.value);
        b.setAttribute("aria-pressed", on ? "true" : "false");
        var tick = b.querySelector(".chosen"); if (tick) tick.hidden = !on;
      });
    }
    function find() {
      var q = search.value.trim();
      if (q === asked) return;
      asked = q;
      results.textContent = "";
      if (!q) { linkStatus.textContent = "Type the flower's name, and Stem Chat will look for it on your website."; return; }
      linkStatus.textContent = "Looking on your website…";
      getJson("/admin/posts/website-pages?q=" + encodeURIComponent(q), function (reply) {
        if (search.value.trim() !== q) return;
        if (reply.error) { linkStatus.textContent = reply.error + " You can paste a link instead."; return; }
        if (!reply.pages.length) { linkStatus.textContent = "Nothing on your website matches \u201c" + q + "\u201d. Try other words, or paste a link below."; return; }
        linkStatus.textContent = "Is it one of these? Tap the right one.";
        reply.pages.forEach(function (page) {
          var li = document.createElement("li");
          var b = document.createElement("button");
          b.type = "button"; b.className = "page-choice"; b.dataset.url = page.url;
          b.appendChild(picture(page.image));
          var words = document.createElement("span"); words.textContent = page.title; b.appendChild(words);
          var tick = document.createElement("span"); tick.className = "chosen"; tick.textContent = "\u2713 Chosen"; b.appendChild(tick);
          b.addEventListener("click", function () { link.value = page.url; mark(); draw(); checkLink(); });
          li.appendChild(b); results.appendChild(li);
        });
        mark();
      });
    }
    search.addEventListener("input", function () { ownSearch = search.value.trim() !== ""; });
    search.addEventListener("input", later(find, 400));
    var product = form.elements.product;
    function fromProduct() { if (!ownSearch && product) { search.value = product.value; find(); } }
    if (product) product.addEventListener("input", later(fromProduct, 500));
    link.addEventListener("input", mark);
    fromProduct();
  }

  if (!cfg.photo) return;
  var file = document.getElementById("file");
  var canvas = document.getElementById("photo-preview");
  var hidden = document.getElementById("photo");
  var status = document.getElementById("photo-status");
  var image = null;
  var SHAPES = { square: 1, portrait: 0.8, landscape: 1.91 };
  function shape() { var s = form.querySelector("input[name=shape]:checked"); return s ? s.value : "square"; }
  function render() {
    if (!image) return;
    var w = image.naturalWidth, h = image.naturalHeight, kind = shape();
    var ratio = kind === "fit" ? Math.min(1.91, Math.max(0.8, w / h)) : SHAPES[kind];
    var outW = Math.max(320, Math.min(1440, kind === "fit" ? Math.max(w, h * ratio) : Math.min(w, h * ratio)));
    var outH = Math.round(outW / ratio);
    outW = Math.round(outW);
    canvas.width = outW; canvas.height = outH;
    var c = canvas.getContext("2d");
    c.fillStyle = "#ffffff"; c.fillRect(0, 0, outW, outH);
    if (kind === "fit") {
      var scale = Math.min(outW / w, outH / h);
      c.drawImage(image, (outW - w * scale) / 2, (outH - h * scale) / 2, w * scale, h * scale);
    } else {
      var sw = w, sh = h;
      if (w / h > ratio) sw = h * ratio; else sh = w / ratio;
      c.drawImage(image, (w - sw) / 2, (h - sh) / 2, sw, sh, 0, 0, outW, outH);
    }
    canvas.hidden = false;
    var quality = 0.9, data = canvas.toDataURL("image/jpeg", quality);
    while (data.length * 0.75 > cfg.maxBytes && quality > 0.3) { quality -= 0.1; data = canvas.toDataURL("image/jpeg", quality); }
    hidden.value = data;
    status.textContent = "Your photo is ready (" + outW + " × " + outH + ").";
  }
  file.addEventListener("change", function () {
    var chosen = file.files && file.files[0];
    if (!chosen) return;
    status.textContent = "Getting your photo ready…";
    var img = new Image();
    img.onload = function () { image = img; render(); };
    img.onerror = function () { status.textContent = "That photo couldn't be opened. Try another, or a screenshot of it."; };
    img.src = URL.createObjectURL(chosen);
  });
  form.querySelectorAll("input[name=shape]").forEach(function (r) { r.addEventListener("change", render); });
  if (hidden.value) {
    var again = new Image();
    again.onload = function () { canvas.width = again.naturalWidth; canvas.height = again.naturalHeight; canvas.getContext("2d").drawImage(again, 0, 0); canvas.hidden = false; };
    again.src = hidden.value;
  }
  form.addEventListener("submit", function (e) {
    if (!hidden.value) { e.preventDefault(); status.textContent = "Choose a photo first."; file.focus(); return; }
    var b = document.getElementById("publish"); if (b) { b.disabled = true; b.textContent = "Publishing…"; }
  });
})();`;
}

// --- Handling requests ---

export async function handlePosts({ req, res, url, readBody, ctx, send, redirect, waiting = 0, now = () => new Date() }) {
  const p = url.pathname;
  if (p !== "/admin/posts" && !p.startsWith("/admin/posts/")) return false;
  const settings = ctx.getSettings();
  const posts = ctx.store.posts;
  const api = ctx.instagramApi ?? null;
  const shopUsername = ctx.instagramUsername ?? api?.username ?? "";
  const common = { settings, waiting, account: ctx.account ?? null, shopUsername };
  const blocked = postsBlocked(ctx);
  const takenBy = (except) => (keyword) => {
    const other = posts.postWithKeyword(keyword);
    return other && other.id !== except ? other : null;
  };
  const readForm = async () => {
    if (Number(req.headers?.["content-length"] ?? 0) > MAX_FORM_BYTES) return null;
    const body = await readBody(req);
    if (body.length > MAX_FORM_BYTES) return null;
    return new URLSearchParams(body.toString("utf8"));
  };

  if (p === "/admin/posts" && req.method === "GET") {
    const notices = { published: "Publishing your post now.", scheduled: "Scheduled.", saved: "Saved.", cancelled: "Cancelled." };
    send(200, renderPostsList({ ...common, posts: posts.listPosts(), totals: posts.totals(), blocked, notice: notices[url.searchParams.get("done")] ?? null }));
    return true;
  }

  // A scheduled post's photo, for its own page (before Instagram has it).
  const photoMatch = p.match(/^\/admin\/posts\/(\d+)\/photo$/);
  if (photoMatch && req.method === "GET") {
    const post = posts.getPost(photoMatch[1]);
    const file = post?.photoPath && ctx.photoDir ? path.join(ctx.photoDir, path.basename(post.photoPath)) : null;
    if (!file || !fs.existsSync(file)) {
      send(404, "Not found");
      return true;
    }
    res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "private, no-store" });
    fs.createReadStream(file).pipe(res);
    return true;
  }

  // The link finder (website.js): JSON for the post form's script.
  if ((p === "/admin/posts/website-pages" || p === "/admin/posts/link-preview") && req.method === "GET") {
    const json = (status, body) => send(status, JSON.stringify(body), { "Content-Type": "application/json; charset=utf-8" });
    const web = { fetch: ctx.fetch ?? globalThis.fetch, ...(ctx.lookup ? { lookup: ctx.lookup } : {}) };
    if (p === "/admin/posts/website-pages") {
      if (!settings.website) {
        json(400, { error: "Add your website in Shop details first." });
        return true;
      }
      const found = await findPages(settings.website, String(url.searchParams.get("q") ?? "").slice(0, 80), web);
      json(200, found.ok ? { pages: found.pages } : { error: found.error });
      return true;
    }
    const address = normaliseLink(url.searchParams.get("url")).slice(0, LIMITS.link);
    const preview = address ? await pagePreview(address, web) : { ok: false, error: "No link." };
    json(200, preview.ok ? { title: preview.title, image: preview.image } : { error: `${preview.error} Check the link, or choose the page again.` });
    return true;
  }

  if ((p === "/admin/posts/new" || p.startsWith("/admin/posts/existing")) && blocked) {
    redirect("/admin/posts");
    return true;
  }

  if (p === "/admin/posts/new") {
    if (req.method === "GET") {
      send(200, renderNewPost({ ...common, now: now() }));
      return true;
    }
    if (req.method !== "POST") return false;
    const form = await readForm();
    if (!form) {
      send(413, renderNewPost({ ...common, errors: ["The photo is too big. Choose it again: Stem Chat makes it smaller."], now: now() }));
      return true;
    }
    const f = fieldsFromForm(form);
    f.caption = captionWithKeyword(f.caption, f.keyword);
    const errors = checkPostFields(f, { takenBy: takenBy(null), withCaption: true });
    const photo = photoFromDataUrl(f.photo);
    const checked = checkPhoto(photo);
    if (!checked.ok) errors.unshift(checked.problem);
    let scheduledAt = now();
    if (f.when === "later") {
      const at = fromLocalInput(f.at);
      if (!at) errors.push("Choose the date and time to publish.");
      else if (at - now() < 10 * MINUTE) errors.push("Schedule the post at least 10 minutes ahead, or choose Publish now.");
      else if (at - now() > 60 * DAY) errors.push("Posts can be scheduled up to 60 days ahead.");
      else scheduledAt = at;
    }
    if (errors.length) {
      send(400, renderNewPost({ ...common, fields: checked.ok ? f : { ...f, photo: "" }, errors, now: now() }));
      return true;
    }
    const name = savePhoto(ctx.photoDir, photo);
    const id = posts.createPost({ state: "scheduled", caption: f.caption, photoPath: name, keyword: f.keyword, product: f.product || null, price: f.price || null, publicReply: f.publicReply, dmText: f.dmText, link: f.link || null, buttonLabel: f.buttonLabel || null, scheduledAt, at: now() });
    console.log(`Admin: post ${id} (${f.keyword}) ${f.when === "later" ? `scheduled for ${scheduledAt.toISOString()}` : "to publish now"}`);
    if (f.when === "now") ctx.publishSoon?.();
    redirect(`/admin/posts/${id}`);
    return true;
  }

  if (p === "/admin/posts/existing" && req.method === "GET") {
    const reply = await api.client.recentMedia(api.igUserId, api.token, 25);
    const keyed = new Set(posts.listPosts(500).filter((x) => x.igMediaId).map((x) => String(x.igMediaId)));
    send(200, renderRecentMedia({ ...common, media: reply.ok ? reply.data?.data ?? [] : [], keyed, error: reply.ok ? null : `Couldn't get your posts from Instagram: ${reply.error}` }));
    return true;
  }

  const existing = p.match(/^\/admin\/posts\/existing\/(\d{1,30})$/);
  if (existing) {
    const mediaId = existing[1];
    if (posts.postForMedia(mediaId)) {
      redirect(`/admin/posts/${posts.postForMedia(mediaId).id}`);
      return true;
    }
    const info = await api.client.media(mediaId, api.token);
    if (!info.ok) {
      send(404, renderRecentMedia({ ...common, error: `Couldn't find that post on Instagram: ${info.error}` }));
      return true;
    }
    const media = info.data;
    if (req.method === "GET") {
      send(200, renderExistingForm({ ...common, media }));
      return true;
    }
    if (req.method !== "POST") return false;
    const f = fieldsFromForm((await readForm()) ?? new URLSearchParams());
    const errors = checkPostFields(f, { takenBy: takenBy(null) });
    if (errors.length) {
      send(400, renderExistingForm({ ...common, media, fields: f, errors }));
      return true;
    }
    const id = posts.createPost({
      source: "instagram",
      state: "live",
      igMediaId: mediaId,
      permalink: media.permalink ?? null,
      thumbnailUrl: media.media_type === "VIDEO" ? media.thumbnail_url ?? null : media.media_url ?? media.thumbnail_url ?? null,
      caption: media.caption ?? null,
      keyword: f.keyword,
      product: f.product || null,
      price: f.price || null,
      publicReply: f.publicReply,
      dmText: f.dmText,
      link: f.link || null,
      buttonLabel: f.buttonLabel || null,
      publishedAt: media.timestamp ? new Date(String(media.timestamp).replace(/\+0000$/, "Z")) : null,
      at: now(),
    });
    console.log(`Admin: keyword ${f.keyword} added to Instagram post ${mediaId} (post ${id})`);
    redirect(`/admin/posts/${id}?done=saved`);
    return true;
  }

  const one = p.match(/^\/admin\/posts\/(\d+)(?:\/(pause|resume|cancel|retry))?$/);
  if (!one) return false;
  const post = posts.getPost(one[1]);
  if (!post) {
    redirect("/admin/posts");
    return true;
  }
  const action = one[2];
  const offset = Math.max(0, Number(url.searchParams.get("from")) || 0);
  const view = (extra = {}) => ({ ...common, post: posts.getPost(post.id), totals: posts.totals()[post.id], matches: posts.matchesForPost(post.id, { limit: PAGE_SIZE, offset }), offset, ...extra });

  if (action && req.method === "POST") {
    if (action === "pause" && post.state === "live") posts.updatePost(post.id, { paused: true }, now());
    if (action === "resume" && post.state === "live" && post.paused) {
      if (takenBy(post.id)(post.keyword)) {
        send(400, renderPost(view({ errors: [`"${post.keyword}" is now the keyword on another post. Change this post's keyword, or pause the other one first.`] })));
        return true;
      }
      posts.updatePost(post.id, { paused: false }, now());
    }
    if (action === "cancel" && post.state === "scheduled") {
      posts.updatePost(post.id, { state: "cancelled" }, now());
      console.log(`Admin: post ${post.id} cancelled`);
      redirect("/admin/posts?done=cancelled");
      return true;
    }
    if (action === "retry" && post.state === "failed") {
      if (takenBy(post.id)(post.keyword)) {
        send(400, renderPost(view({ errors: [`"${post.keyword}" is now the keyword on another post. Change this post's keyword first.`] })));
        return true;
      }
      posts.updatePost(post.id, { state: "scheduled", scheduledAt: now(), attempts: 0, error: null, nextTryAt: null }, now());
      ctx.publishSoon?.();
    }
    redirect(`/admin/posts/${post.id}`);
    return true;
  }

  if (req.method === "GET") {
    const notices = { saved: "Saved." };
    send(200, renderPost(view({ notice: notices[url.searchParams.get("done")] ?? null })));
    return true;
  }

  if (req.method === "POST") {
    const form = await readForm();
    const f = fieldsFromForm(form ?? new URLSearchParams());
    const scheduled = post.state === "scheduled";
    if (scheduled) f.caption = captionWithKeyword(f.caption, f.keyword);
    const errors = checkPostFields(f, { takenBy: takenBy(post.id), withCaption: scheduled });
    let scheduledAt = null;
    if (scheduled) {
      scheduledAt = fromLocalInput(f.at);
      if (!scheduledAt) errors.push("Choose the date and time to publish.");
      else if (scheduledAt - now() > 60 * DAY) errors.push("Posts can be scheduled up to 60 days ahead.");
    }
    if (errors.length) {
      send(400, renderPost(view({ fields: { ...post, ...f }, errors })));
      return true;
    }
    const changes = { keyword: f.keyword, product: f.product || null, price: f.price || null, publicReply: f.publicReply, dmText: f.dmText, link: f.link || null, buttonLabel: f.buttonLabel || null };
    if (scheduled) Object.assign(changes, { caption: f.caption, scheduledAt: scheduledAt < now() ? now() : scheduledAt });
    posts.updatePost(post.id, changes, now());
    console.log(`Admin: post ${post.id} edited`);
    redirect(`/admin/posts/${post.id}?done=saved`);
    return true;
  }

  return false;
}
