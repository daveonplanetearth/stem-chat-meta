// Shared look for the Stem Chat pages (dashboard, inbox, login).

import { channelsName } from "./features.js";

export const PRODUCT = "Stem Chat";

export function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// The Stem Chat mark: a tulip on a stem, inside a speech bubble.
export const LOGO = `<svg class="logo" viewBox="0 0 40 40" aria-hidden="true" focusable="false">
  <path d="M20 3C10.6 3 3 9.9 3 18.4c0 4.6 2.2 8.7 5.7 11.5L7 37l7.6-3.9c1.7.5 3.5.7 5.4.7 9.4 0 17-6.9 17-15.4S29.4 3 20 3z" fill="var(--petal-bg)" stroke="var(--rose)" stroke-width="1.6"/>
  <path d="M20 29V18" stroke="var(--stem)" stroke-width="1.8" stroke-linecap="round"/>
  <path d="M20 25c-3.2 0-5.4-1.6-6.2-4 3 0 5.1 1.2 6.2 4z" fill="var(--stem)"/>
  <path d="M14.5 9.5c1.6 1.2 3.2 2.8 3.9 4.5l1.6-4.5 1.6 4.5c.7-1.7 2.3-3.3 3.9-4.5.6 2.6.3 6.2-1.3 7.9-1.1 1.1-2.6 1.6-4.2 1.6s-3.1-.5-4.2-1.6c-1.6-1.7-1.9-5.3-1.3-7.9z" fill="var(--rose)"/>
</svg>`;

// A soft sprig drawn in the corner of the login card.
const SPRIG = `<svg class="sprig" viewBox="0 0 120 120" aria-hidden="true" focusable="false">
  <path d="M10 112C40 90 62 62 78 18" fill="none" stroke="var(--stem)" stroke-width="2" stroke-linecap="round"/>
  <path d="M38 88c-10-2-17-9-19-18 9 1 16 7 19 18zM50 72c-2-10 2-19 9-24 2 9-2 18-9 24zM58 58c-9-4-14-12-14-21 8 3 13 11 14 21zM68 40c0-9 5-17 13-20 0 9-5 17-13 20z" fill="var(--leaf)"/>
  <circle cx="80" cy="15" r="7" fill="var(--rose)"/><circle cx="74" cy="11" r="4.5" fill="var(--rose-soft)"/><circle cx="86" cy="10" r="4.5" fill="var(--rose-soft)"/>
</svg>`;

export const STYLE = `
  :root {
    --bg:#f8f3ec; --card:#fffdf9; --ink:#2f2925; --muted:#7a6e65; --line:#ebe0d3;
    --accent:#4e6b47; --accent-hover:#405a3a; --accent-ink:#fff;
    --rose:#c25b72; --rose-soft:#eeb8c3; --petal-bg:#fbe9ec; --stem:#4e6b47; --leaf:#9cb48d;
    --warn:#a3452a; --warn-bg:#fbe5dc; --ok-bg:#e6efdc; --ok:#3d6634;
    --bar:#9cb48d; --bubble-in:#ffffff; --bubble-team:#e2ecd7; --bubble-bot:#f6ede6; --chat-bg:#f4ece2;
    --shadow:0 1px 2px rgba(80,55,40,0.05), 0 6px 20px rgba(80,55,40,0.06);
    --serif:"Fraunces", "Cormorant Garamond", Georgia, "Times New Roman", serif;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg:#181d19; --card:#212822; --ink:#efe8df; --muted:#aaa196; --line:#343d35;
      --accent:#a8c49a; --accent-hover:#bcd4af; --accent-ink:#17210f;
      --rose:#e494a6; --rose-soft:#8f4b5a; --petal-bg:#3a272c; --stem:#a8c49a; --leaf:#5f7a55;
      --warn:#f3b29a; --warn-bg:#3d2219; --ok-bg:#24341f; --ok:#b4d7a3;
      --bar:#5f7a55; --bubble-in:#2a312b; --bubble-team:#33452e; --bubble-bot:#2f2a28; --chat-bg:#1c221d;
      --shadow:0 1px 2px rgba(0,0,0,0.3), 0 6px 20px rgba(0,0,0,0.2);
    }
  }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font:16px/1.55 "Nunito Sans", system-ui, -apple-system, "Segoe UI", sans-serif; }
  a { color:var(--accent); text-underline-offset:3px; }
  header.top { background:var(--card); border-bottom:1px solid var(--line); box-shadow:inset 0 -3px 0 var(--petal-bg); }
  .wrap { max-width:1040px; margin:0 auto; padding:16px; }
  header.top .wrap { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; padding-top:10px; padding-bottom:10px; }
  .brand { display:flex; align-items:center; gap:10px; text-decoration:none; color:var(--ink); }
  .brand .logo { width:38px; height:38px; flex:none; }
  .brand .name { font-family:var(--serif); font-weight:600; font-size:22px; line-height:1.1; letter-spacing:-0.01em; }
  .brand .shop { display:block; color:var(--muted); font-size:13px; font-weight:600; letter-spacing:0.04em; }
  nav.tabs { display:flex; gap:4px; align-items:center; flex-wrap:wrap; }
  nav.tabs a { color:var(--ink); text-decoration:none; padding:10px 16px; border-radius:999px; font-weight:700; min-height:44px; display:inline-flex; align-items:center; gap:6px; }
  nav.tabs a[aria-current=page] { background:var(--petal-bg); color:var(--rose); }
  nav.tabs a:hover { background:var(--bg); }
  nav.tabs a[aria-current=page]:hover { background:var(--petal-bg); }
  .count { background:var(--rose); color:#fff; border-radius:999px; font-size:12px; padding:1px 8px; font-weight:800; }
  h1, h2 { font-family:var(--serif); font-weight:600; letter-spacing:-0.01em; }
  h1 { font-size:34px; line-height:1.15; margin:18px 0 4px; }
  h2 { font-size:21px; margin:0 0 12px; display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
  .eyebrow { color:var(--rose); font-size:13px; font-weight:800; letter-spacing:0.12em; text-transform:uppercase; margin:18px 0 0; }
  .eyebrow + h1 { margin-top:2px; }
  .muted { color:var(--muted); }
  .grid { display:grid; gap:18px; grid-template-columns:repeat(auto-fit, minmax(min(100%, 300px), 1fr)); }
  .card { background:var(--card); border:1px solid var(--line); border-radius:20px; padding:22px; margin-top:18px; box-shadow:var(--shadow); }
  .stats { display:grid; gap:12px; grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); }
  .stat { border-radius:16px; padding:14px 16px; background:var(--bg); border:1px solid var(--line); }
  .stat:nth-child(1) { background:var(--petal-bg); border-color:transparent; }
  .stat:nth-child(4) { background:var(--ok-bg); border-color:transparent; }
  .stat .num { font-family:var(--serif); font-size:32px; font-weight:600; line-height:1.15; }
  .stat .label { color:var(--muted); font-size:14px; }
  .pill { display:inline-block; padding:3px 11px; border-radius:999px; font-size:13px; font-weight:700; font-family:"Nunito Sans", system-ui, sans-serif; letter-spacing:0; }
  .pill.on { background:var(--ok-bg); color:var(--ok); }
  .pill.off { background:var(--warn-bg); color:var(--warn); }
  .rows { display:grid; grid-template-columns:auto 1fr; gap:8px 16px; margin:16px 0 0; padding-top:14px; border-top:1px dashed var(--line); }
  .rows dt { color:var(--muted); }
  .rows dd { margin:0; font-weight:600; }
  button, .button { font:inherit; font-weight:700; border:0; border-radius:999px; padding:10px 20px; cursor:pointer; background:var(--accent); color:var(--accent-ink); min-height:44px; text-decoration:none; display:inline-flex; align-items:center; justify-content:center; transition:background .15s, border-color .15s; }
  button:hover, .button:hover { background:var(--accent-hover); }
  button.secondary, .button.secondary { background:transparent; color:var(--ink); border:1px solid var(--line); }
  button.secondary:hover, .button.secondary:hover { background:var(--bg); border-color:var(--rose-soft); }
  button:disabled { opacity:0.5; cursor:not-allowed; }
  button.link { background:none; border:0; padding:0; min-height:0; font-weight:inherit; color:var(--accent); text-decoration:underline; text-underline-offset:3px; display:inline; border-radius:0; }
  button.link:hover { background:none; }
  input[type=file] { font:inherit; color:var(--muted); max-width:100%; }
  input[type=file]::file-selector-button { font:inherit; font-weight:700; border:0; border-radius:999px; padding:10px 20px; margin-right:12px; cursor:pointer; background:var(--accent); color:var(--accent-ink); min-height:44px; transition:background .15s; }
  input[type=file]::file-selector-button:hover { background:var(--accent-hover); }
  button:focus-visible, a:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible { outline:3px solid var(--rose-soft); outline-offset:2px; }
  .bars { display:grid; gap:10px; }
  .bar { display:grid; grid-template-columns:130px 1fr 32px; align-items:center; gap:10px; font-size:14px; }
  .bar .track { display:block; background:var(--bg); border:1px solid var(--line); border-radius:999px; height:14px; overflow:hidden; }
  .bar .fill { display:block; background:linear-gradient(90deg, var(--leaf), var(--rose-soft)); height:100%; border-radius:999px; }
  td small { display:block; color:var(--muted); font-size:13px; }
  .table-scroll { overflow-x:auto; }
  table { width:100%; border-collapse:collapse; font-size:14px; }
  th, td { text-align:left; padding:10px 8px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { color:var(--muted); font-weight:700; font-size:12px; letter-spacing:0.08em; text-transform:uppercase; }
  tbody tr:last-child td { border-bottom:0; }
  label { display:block; font-weight:700; font-size:14px; margin:14px 0 4px; }
  input[type=text], input[type=url], input[type=password], input[type=number], select, input[type=time], textarea { font:inherit; width:100%; padding:9px 12px; border-radius:12px; border:1px solid var(--line); background:var(--card); color:var(--ink); min-height:44px; }
  input:focus, select:focus, textarea:focus { border-color:var(--rose-soft); }
  input[type=checkbox] { accent-color:var(--accent); width:18px; height:18px; }
  .hours { display:grid; grid-template-columns:110px 1fr 1fr auto; gap:8px; align-items:center; }
  .hours .day { font-weight:700; font-size:14px; }
  .hours label { margin:0; font-weight:600; display:flex; align-items:center; gap:6px; }
  .notice { padding:12px 16px; border-radius:14px; margin-top:16px; }
  .notice.ok { background:var(--ok-bg); color:var(--ok); }
  .notice.err { background:var(--warn-bg); color:var(--warn); }
  .notice ul { margin:6px 0 0; padding-left:20px; }
  .login { max-width:400px; margin:10vh auto; }
  .login .card { position:relative; overflow:hidden; padding:32px 28px 26px; }
  .login .brand { margin-bottom:6px; }
  .login .brand .logo { width:52px; height:52px; }
  .login .brand .name { font-size:30px; }
  .login .sprig { position:absolute; right:-10px; top:8px; width:104px; height:104px; opacity:0.55; pointer-events:none; }
  .login button { width:100%; }
  input[type=email] { font:inherit; width:100%; padding:9px 12px; border-radius:12px; border:1px solid var(--line); background:var(--card); color:var(--ink); min-height:44px; }
  .viewing-as { background:var(--warn-bg); color:var(--warn); font-size:14px; }
  .viewing-as .wrap { display:flex; flex-wrap:wrap; gap:8px 14px; align-items:center; padding-top:8px; padding-bottom:8px; }
  .viewing-as form { margin:0; }
  .qr { display:flex; justify-content:center; margin:12px 0; }
  .qr svg { max-width:100%; height:auto; border-radius:8px; }
  .setup-fallback { margin:8px 0 4px; font-size:14px; }
  .setup-fallback summary { cursor:pointer; color:var(--muted); }
  .zones { display:grid; gap:12px; }
  fieldset.zone { border:1px solid var(--line); border-radius:14px; padding:4px 14px 10px; margin:0; }
  fieldset.zone legend { font-weight:700; font-size:14px; padding:0 6px; }
  .code-input { font-size:24px; letter-spacing:6px; text-align:center; }
  .setup-key { font-family:ui-monospace,monospace; font-size:18px; letter-spacing:2px; word-break:break-all; background:var(--bg); padding:10px 12px; border-radius:12px; }
  table.shops { width:100%; border-collapse:collapse; font-size:14px; }
  table.shops th, table.shops td { text-align:left; padding:8px 6px; border-bottom:1px solid var(--line); vertical-align:top; }
  table.shops form { display:inline; margin:0; }
  table.shops form.invite-owner { display:flex; gap:6px; margin-top:6px; }
  table.shops form.invite-owner input { min-height:36px; padding:6px 10px; }
  .terms { display:flex; gap:10px; align-items:flex-start; margin-top:14px; }
  .terms label { margin:0; font-weight:400; }
  footer.foot { text-align:center; color:var(--muted); font-size:13px; padding:28px 16px 36px; }
  footer.foot .logo { width:18px; height:18px; vertical-align:-4px; margin-right:4px; }
  @media (max-width:560px) {
    h1 { font-size:28px; }
    .hours { grid-template-columns:1fr 1fr; }
    .hours .day { grid-column:1 / -1; margin-top:6px; }
    .bar { grid-template-columns:100px 1fr 28px; }
    .brand .name { font-size:20px; }
  }
`;

const FONTS = `<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,500;9..144,600&family=Nunito+Sans:opsz,wght@6..12,400;6..12,600;6..12,700;6..12,800&display=swap">`;

const FAVICON = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><path d="M20 3C10.6 3 3 9.9 3 18.4c0 4.6 2.2 8.7 5.7 11.5L7 37l7.6-3.9c1.7.5 3.5.7 5.4.7 9.4 0 17-6.9 17-15.4S29.4 3 20 3z" fill="#fbe9ec" stroke="#c25b72" stroke-width="1.6"/><path d="M20 29V18" stroke="#4e6b47" stroke-width="1.8" stroke-linecap="round"/><path d="M14.5 9.5c1.6 1.2 3.2 2.8 3.9 4.5l1.6-4.5 1.6 4.5c.7-1.7 2.3-3.3 3.9-4.5.6 2.6.3 6.2-1.3 7.9-1.1 1.1-2.6 1.6-4.2 1.6s-3.1-.5-4.2-1.6c-1.6-1.7-1.9-5.3-1.3-7.9z" fill="#c25b72"/></svg>`
)}`;

export function page(title, body, { extraStyle = "", script = "" } = {}) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="theme-color" content="#f8f3ec">
<title>${esc(title)}</title>
<link rel="icon" href="${FAVICON}">
${FONTS}
<style>${STYLE}${extraStyle}</style>
</head>
<body>${body}${script ? `<script>${script}</script>` : ""}</body>
</html>`;
}

// The Stem Chat name and mark, with the shop's name underneath.
export function brand(shopName) {
  return `<a class="brand" href="/admin">${LOGO}<span><span class="name">${PRODUCT}</span>${
    shopName ? `<span class="shop">${esc(shopName)}</span>` : ""
  }</span></a>`;
}

export function loginBrand() {
  return `${SPRIG}<div class="brand">${LOGO}<span class="name">${PRODUCT}</span></div>`;
}

export function footer() {
  return `<footer class="foot">${LOGO}${PRODUCT} · ${channelsName()} for florists</footer>`;
}

// The top bar shared by the dashboard and the inbox.
// account: { superAdmin, viewingAs } for the signed-in person (see account.js).
export function adminHeader({ shopName, active, waiting = 0, account = null }) {
  const current = (name) => (active === name ? ' aria-current="page"' : "");
  const badge = waiting > 0 ? ` <span class="count" id="nav-count">${waiting}</span>` : ` <span class="count" id="nav-count" hidden></span>`;
  const signOut = `<form method="post" action="/logout" style="margin:0"><button class="secondary" type="submit">Sign out</button></form>`;
  const banner = account?.viewingAs
    ? `<div class="viewing-as"><div class="wrap">You're viewing <strong>${esc(shopName)}</strong> as the ${PRODUCT} super-admin. This is recorded.
        <form method="post" action="/super/close"><button class="secondary" type="submit">Close shop</button></form></div></div>`
    : "";
  return `<header class="top"><div class="wrap">
    ${brand(shopName)}
    <nav class="tabs" aria-label="${PRODUCT}">
      <a href="/admin"${current("dashboard")}>Dashboard</a>
      <a href="/admin/inbox"${current("inbox")}>Inbox${badge}</a>
      <a href="/admin/details"${current("details")}>Shop details</a>
      <a href="/admin/enquiries"${current("enquiries")}>Enquiries</a>
      <a href="/admin/posts"${current("posts")}>Posts</a>
      <a href="/admin/connect"${current("connect")}>Channels</a>
      ${account?.superAdmin ? `<a href="/super">All shops</a>` : ""}
      ${account ? `<a href="/account"${current("account")}>Account</a>` : ""}
      ${signOut}
    </nav>
  </div></header>${banner}`;
}
