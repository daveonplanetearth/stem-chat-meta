// The Channels page at /admin/connect. WhatsApp (W3): what will happen, the button that opens Meta's
// Embedded Signup pop-up, progress while the set-up job runs, and the outcome; the page's script
// talks to /api/whatsapp/* (connect.js) and the pop-up comes from Facebook's JavaScript SDK.
// Instagram (the Instagram PRD's WI1): a card with Connect Instagram, which goes to Instagram's
// login page and back (instagram-connect.js), and the connected account.

import { features } from "./features.js";
import { INSTAGRAM_OUTCOMES } from "./instagram-connect.js";
import { PRODUCT, adminHeader, esc, footer, page } from "./layout.js";

const STYLE = `
  .steps { list-style:none; padding:0; margin:12px 0; }
  .steps li { padding:6px 0; display:flex; gap:10px; align-items:center; }
  .steps li::before { content:"○"; width:18px; text-align:center; color:var(--muted); }
  .steps li.done::before { content:"✓"; color:var(--ok); }
  .steps li.running::before { content:"…"; color:var(--accent); }
  .steps li.failed::before { content:"✕"; color:var(--warn); }
  .limits li { margin:4px 0; }
  h2.channel { margin:26px 0 10px; font-size:15px; letter-spacing:.06em; text-transform:uppercase; color:var(--muted); }
  .ig-account { display:flex; gap:12px; align-items:center; }
  .ig-account img { width:48px; height:48px; border-radius:50%; object-fit:cover; }
  form.inline { display:inline; }
`;

const when = (iso) => new Date(iso).toLocaleString("en-GB", { timeZone: "Europe/London", dateStyle: "medium", timeStyle: "short" });

// Why Stem Chat can't see the account's DMs (instagram-connect.js's checkMessagesVisible).
const MESSAGES_PROBLEMS = {
  no_conversations: `<strong>${PRODUCT} can't see this account's messages yet.</strong> If people have messaged the shop on Instagram,
    Meta has probably connected it under a different business portfolio. Press Reconnect Instagram and, on Meta's
    "choose a business portfolio" screen, pick the one the shop's Instagram account belongs to. If nobody has ever messaged
    the account, send it a message from another Instagram account to check. This warning goes by itself once ${PRODUCT} can see them.`,
  access_off: `<strong>Instagram is blocking ${PRODUCT} from your messages.</strong> In the Instagram app: Settings and activity →
    Messages and story replies → Message controls → Connected tools → turn on <strong>Allow access to messages</strong>.
    This warning goes by itself once ${PRODUCT} can see them.`,
};

// The Instagram card. instagram: { configured, connection (instagram_connections row), outcome,
// messagesProblem ({ kind, at } or null) }.
function instagramCard({ configured = false, connection = null, outcome = null, messagesProblem = null } = {}, isOwner) {
  const said = INSTAGRAM_OUTCOMES[outcome];
  const notice = said ? `<div class="notice ${said.ok ? "ok" : "err"}" id="instagram-outcome">${esc(said.text)}</div>` : "";
  const connectButton = (label) =>
    !configured
      ? `<div class="notice err">Connecting Instagram isn't set up on this server yet.</div>`
      : !isOwner
        ? `<p class="muted">Only the shop's owner can connect Instagram.</p>`
        : `<p><a class="button" id="connect-instagram" href="/api/instagram/connect">${label}</a></p>`;
  const disconnect = `<form class="inline" method="post" action="/api/instagram/disconnect"><button type="submit" class="secondary">Disconnect Instagram</button></form>`;
  const account = (c) =>
    `<div class="ig-account">${c.profile_picture_url ? `<img src="${esc(c.profile_picture_url)}" alt="" referrerpolicy="no-referrer">` : ""}
      <div><strong>@${esc(c.username ?? c.ig_user_id)}</strong>${c.name ? ` · ${esc(c.name)}` : ""}</div></div>`;

  let inner;
  if (connection?.health === "red") {
    inner = `<h2>Disconnected <span class="pill off">Instagram</span></h2>
      ${account(connection)}
      <p>${connection.problem === "TOKEN_EXPIRED" ? "Meta's permission for Stem Chat ran out." : "Meta stopped letting Stem Chat use this account."} Reconnect to carry on.</p>
      <p class="muted">Until then, Instagram messages aren't answered by ${PRODUCT}. Your inbox is kept.</p>
      ${connectButton("Reconnect Instagram")}`;
  } else if (connection) {
    const problem = MESSAGES_PROBLEMS[messagesProblem?.kind];
    inner = `<h2>Connected <span class="pill on">Instagram</span></h2>
      ${account(connection)}
      ${problem ? `<div class="notice err" id="instagram-messages-problem">${problem}</div>${messagesProblem.kind === "no_conversations" ? connectButton("Reconnect Instagram") : ""}` : ""}
      <p class="muted">Connected ${esc(when(connection.connected_at))}. Customers who message the shop on Instagram get instant replies, and appear in your inbox.</p>
      <p class="muted">Wedding and funeral enquiries: customers are asked a few quick questions in the chat.</p>
      <p class="muted">You can reply from the inbox for 7 days after a customer's last message, so a closed Sunday or bank holiday is fine.</p>
      <p>${disconnect}</p>`;
  } else {
    inner = `<h2>Instagram</h2>
      <p>Customers who message your shop on Instagram get instant replies, and you answer them from your ${PRODUCT} inbox.
        You keep using the Instagram app as well: replies you send there show here too.</p>
      <p><strong>You'll need:</strong> to log in with the shop's Instagram or your Facebook, then choose your business portfolio and
        the shop's Instagram account. It must be a professional account: in the Instagram app, Settings → Account type and tools →
        Switch to professional account → Business. It's free and keeps your posts and followers.</p>
      ${connectButton("Connect Instagram")}`;
  }
  return `${notice}<section class="card" id="instagram">${inner}</section>`;
}

// The page's script: start an attempt, open Meta's pop-up, send back what it returns, then follow
// the set-up job until it finishes. Meta's session message and the login callback can arrive in
// either order, so it waits for both (or for the pop-up to close without a code: a cancel).
const SCRIPT = `
(function () {
  var button = document.getElementById("connect");
  var panel = document.getElementById("progress");
  var message = document.getElementById("message");
  var retry = document.getElementById("retry-forms");
  if (retry) retry.addEventListener("click", function () {
    retry.disabled = true;
    retry.textContent = "Trying…";
    post("/api/whatsapp/forms/retry").then(function (r) {
      if (r.ok) return location.reload();
      retry.disabled = false;
      retry.textContent = "Try again";
      show(r.message, "err");
    }).catch(function () {
      retry.disabled = false;
      retry.textContent = "Try again";
      show("Couldn't reach Stem Chat. Check your connection and try again.", "err");
    });
  });
  if (!button && !panel) return;

  function show(text, kind) {
    message.className = "notice " + (kind || "ok");
    message.textContent = text;
    message.hidden = false;
  }
  function post(path, body) {
    return fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) })
      .then(function (r) { return r.json(); });
  }
  function follow() {
    fetch("/api/whatsapp/status").then(function (r) { return r.json(); }).then(function (s) {
      if (s.connection && s.shopStatus !== "connecting") return location.reload();
      if (!s.attempt || s.attempt.status !== "running") return location.reload();
      var list = document.getElementById("steps");
      list.innerHTML = "";
      s.attempt.steps.forEach(function (step) {
        var li = document.createElement("li");
        li.className = step.status;
        li.textContent = step.label;
        list.appendChild(li);
      });
      setTimeout(follow, 3000);
    }).catch(function () { setTimeout(follow, 5000); });
  }
  if (panel) return follow();

  var sdkReady = new Promise(function (resolve) {
    window.fbAsyncInit = resolve;
    var s = document.createElement("script");
    s.src = "https://connect.facebook.net/en_US/sdk.js";
    s.async = true;
    s.crossOrigin = "anonymous";
    document.head.appendChild(s);
  });

  button.addEventListener("click", function () {
    button.disabled = true;
    message.hidden = true;
    post("/api/whatsapp/connect/start").then(function (start) {
      if (!start.ok) { button.disabled = false; return show(start.message, "err"); }
      var attemptId = start.attemptId, signup = start.signup;
      var got = { event: null, code: null, closed: false }, sent = false;

      function send() {
        if (sent) return;
        var cancelled = got.event && got.event.event === "CANCEL";
        var failed = got.event && got.event.event === "ERROR";
        if (!cancelled && !failed && !(got.code && got.event) && !got.closed) return;
        sent = true;
        window.removeEventListener("message", onMessage);
        var event = got.event || { type: "WA_EMBEDDED_SIGNUP", event: "CANCEL", data: { current_step: "pop-up closed" } };
        post("/api/whatsapp/connect", { attemptId: attemptId, code: got.code, event: event }).then(function (r) {
          if (r.outcome === "running") return location.reload();
          button.disabled = false;
          if (r.outcome === "cancelled") return show("No problem, you can connect any time.");
          show(r.message || "Something went wrong. Please try again.", "err");
        });
      }
      function onMessage(e) {
        if (!/(^|\\.)facebook\\.com$/.test(new URL(e.origin).hostname)) return;
        var data;
        try { data = typeof e.data === "string" ? JSON.parse(e.data) : e.data; } catch (err) { return; }
        if (!data || data.type !== "WA_EMBEDDED_SIGNUP") return;
        got.event = data;
        send();
      }
      window.addEventListener("message", onMessage);

      sdkReady.then(function () {
        FB.init({ appId: signup.appId, autoLogAppEvents: true, xfbml: false, version: signup.graphVersion });
        FB.login(function (response) {
          got.code = response && response.authResponse && response.authResponse.code;
          // Give Meta's session message a few seconds to arrive after the login callback.
          setTimeout(function () { got.closed = true; send(); }, got.code ? 4000 : 1500);
          send();
        }, { config_id: signup.configId, response_type: "code", override_default_response_type: true, extras: signup.extras });
      });
    }).catch(function () { button.disabled = false; show("Couldn't reach Stem Chat. Check your connection and try again.", "err"); });
  });
})();
`;

function explainer() {
  return `<section class="card">
      <h2>What happens</h2>
      <p>Meta opens a window where you log in with Facebook and choose your shop's WhatsApp Business number.
        Stem Chat then links it and sets up your menus. It takes a couple of minutes.</p>
      <p><strong>You'll need:</strong> the shop phone with the WhatsApp Business app (updated recently), and your Facebook login.</p>
      <p><strong>You keep using the WhatsApp Business app.</strong> Messages appear both on the phone and here in ${PRODUCT}.</p>
      <p><strong>Past chats:</strong> Meta will ask whether to share up to 180 days of past chats. We recommend yes, so your inbox
        isn't empty. Only text comes across, not photos or other media, and group chats are left out. You choose in Meta's window, not ours.</p>
      <h2 style="margin-top:18px">Good to know</h2>
      <ul class="limits">
        <li>Keep the WhatsApp Business app open on the shop phone while connecting.</li>
        <li>Linked devices (WhatsApp Web or Desktop) are unlinked. WhatsApp for Windows isn't supported afterwards, so reply from the phone app or ${PRODUCT}.</li>
        <li>Broadcast lists become read-only, and disappearing, view-once and live-location messages are switched off for one-to-one chats.</li>
        <li>Open the WhatsApp Business app on the shop phone at least every couple of weeks, or Meta may disconnect it.</li>
      </ul>
    </section>`;
}

// Why Meta disconnected a number (account_update reasons), in plain words with the next step.
export const DISCONNECT_REASONS = {
  PRIMARY_INACTIVITY: "The WhatsApp Business app on the shop phone hasn't been opened for a while. Open it on the phone, then reconnect.",
  COMPANION_INACTIVITY: "A linked device hasn't been used for a while. Open the WhatsApp Business app on the shop phone, then reconnect.",
  ACCOUNT_DISCONNECTED: `The number was disconnected from ${PRODUCT} in WhatsApp Business. Reconnect to carry on.`,
  BUSINESS_DOWNGRADE: "The WhatsApp Business account changed and was disconnected. Reconnect to carry on.",
  CHANGE_NUMBER: "The shop's WhatsApp number changed. Reconnect with the new number.",
  USER_RE_REGISTERED: "WhatsApp was set up again on the shop phone. Reconnect to carry on.",
  ACCOUNT_OFFBOARDED: `${PRODUCT} was removed from your WhatsApp Business account. Reconnect to carry on.`,
};

// state: { shopStatus, connection, attempt, steps, configured, isOwner }
// On the Connected card: where the enquiry questions come from, and a warning if Meta wouldn't take
// all the message templates. formsProblem is the saved problem (shop-setup.js), if any; Meta's own
// words, codes and trace IDs are for the super-admin only.
function formsNotice(connection, formsProblem, isOwner) {
  const templates = formsProblem?.templates ?? [];
  const how = `<p class="muted">Enquiries are answered with the questions you set in <a href="/admin/enquiries">Enquiries</a>.</p>`;
  const warning = templates.length
    ? `<div class="notice err" id="forms-problem">
        <strong>Some message templates weren't accepted</strong>
        <p>Meta didn't accept everything ${PRODUCT} set up on your WhatsApp account. We've told the ${PRODUCT} team. You can also press Try again.</p>
        ${isOwner ? `<p><button id="retry-forms" type="button">Try again</button></p>` : ""}
      </div>`
    : "";
  if (isOwner || !templates.length) return how + warning;

  const health = (formsProblem?.health ?? []).map((h) => `${h.entity} ${h.status}: ${h.reasons.join(" ") || "no reason given"}`);
  return `${how}${warning}<details id="forms-details" open>
      <summary class="muted">Set-up details (only you see this)</summary>
      <ul>${[...templates, ...health].map((d) => `<li><code>${esc(d)}</code></li>`).join("")}</ul>
      <p class="muted">Last tried ${esc(new Date(formsProblem.at).toLocaleString("en-GB", { timeZone: "Europe/London", dateStyle: "medium", timeStyle: "short" }))}.</p>
      <p><button id="retry-forms" type="button">Try again</button></p>
    </details>`;
}

export function renderConnectPage({ settings, waiting = 0, account = null, shopStatus, connection, attempt, steps = [], configured, isOwner, formsProblem = null, instagram = null }) {
  let body;
  const disconnected = connection?.health === "red";
  const action = (label) =>
    !configured
      ? `<div class="notice err">Connecting WhatsApp isn't set up on this server yet.</div>`
      : !isOwner
        ? `<p class="muted">Only the shop's owner can connect WhatsApp.</p>`
        : `<p><button id="connect" type="button">${label}</button></p>`;
  if (disconnected && attempt?.status !== "running") {
    body = `<section class="card">
        <h2>Disconnected <span class="pill off">WhatsApp</span></h2>
        <p>${esc(DISCONNECT_REASONS[connection.problem] ?? "Meta disconnected the shop's number. Reconnect to carry on.")}</p>
        <p class="muted">Until then, messages to +${esc(connection.display_number ?? "")} aren't answered by ${PRODUCT}. Your settings and inbox are kept.</p>
        ${action("Reconnect WhatsApp")}
      </section>`;
  } else if (connection && shopStatus !== "connecting") {
    body = `<section class="card">
        <h2>Connected <span class="pill on">WhatsApp</span></h2>
        <p><strong>+${esc(connection.display_number ?? "")}</strong>${connection.verified_name ? ` · ${esc(connection.verified_name)}` : ""}</p>
        <p class="muted">Connected ${esc(new Date(connection.connected_at).toLocaleString("en-GB", { timeZone: "Europe/London", dateStyle: "medium", timeStyle: "short" }))}.
          Next, you'll send a test message from your own phone and go live (coming soon).</p>
        ${formsNotice(connection, formsProblem, isOwner)}
      </section>`;
  } else if (attempt?.status === "running") {
    body = `<section class="card" id="progress">
        <h2>Connecting…</h2>
        <p>Keep the WhatsApp Business app open on the shop phone. This page updates by itself.</p>
        <ul class="steps" id="steps">${steps.map((s) => `<li class="${esc(s.status)}">${esc(s.label)}</li>`).join("")}</ul>
      </section>`;
  } else {
    const lastTry =
      attempt?.status === "failed"
        ? `<div class="notice err">We couldn't finish connecting last time. Please try again; we've told the ${PRODUCT} team.</div>`
        : attempt?.status === "cancelled"
          ? `<div class="notice ok">No problem, you can connect any time.</div>`
          : "";
    body = `${lastTry}${explainer()}<section class="card"><h2>Ready?</h2>${action("Connect WhatsApp")}</section>`;
  }

  return page(
    `Channels – ${settings.shopName} – ${PRODUCT}`,
    `${adminHeader({ shopName: settings.shopName, active: "connect", waiting, account })}
    <main class="wrap" style="max-width:820px">
      <h1>Channels</h1>
      ${
        features.whatsapp
          ? `<h2 class="channel">WhatsApp</h2>
      <div id="message" class="notice" hidden></div>
      ${body}`
          : ""
      }
      <h2 class="channel">Instagram</h2>
      ${instagramCard(instagram ?? {}, isOwner)}
    </main>
    ${footer()}`,
    { extraStyle: STYLE, script: SCRIPT }
  );
}
