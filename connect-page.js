// The Connect WhatsApp page at /admin/connect (W3): what will happen, the button that opens Meta's
// Embedded Signup pop-up, progress while the set-up job runs, and the outcome. The page's script
// talks to /api/whatsapp/* (connect.js); the pop-up comes from Facebook's JavaScript SDK.

import { PRODUCT, adminHeader, esc, footer, page } from "./layout.js";

const STYLE = `
  .steps { list-style:none; padding:0; margin:12px 0; }
  .steps li { padding:6px 0; display:flex; gap:10px; align-items:center; }
  .steps li::before { content:"○"; width:18px; text-align:center; color:var(--muted); }
  .steps li.done::before { content:"✓"; color:var(--ok); }
  .steps li.running::before { content:"…"; color:var(--accent); }
  .steps li.failed::before { content:"✕"; color:var(--warn); }
  .limits li { margin:4px 0; }
`;

// The page's script: start an attempt, open Meta's pop-up, send back what it returns, then follow
// the set-up job until it finishes. Meta's session message and the login callback can arrive in
// either order, so it waits for both (or for the pop-up to close without a code: a cancel).
const SCRIPT = `
(function () {
  var button = document.getElementById("connect");
  var panel = document.getElementById("progress");
  var message = document.getElementById("message");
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

// state: { shopStatus, connection, attempt, steps, configured, isOwner }
export function renderConnectPage({ settings, waiting = 0, account = null, shopStatus, connection, attempt, steps = [], configured, isOwner }) {
  let body;
  if (connection && shopStatus !== "connecting") {
    body = `<section class="card">
        <h2>Connected <span class="pill on">WhatsApp</span></h2>
        <p><strong>+${esc(connection.display_number ?? "")}</strong>${connection.verified_name ? ` · ${esc(connection.verified_name)}` : ""}</p>
        <p class="muted">Connected ${esc(new Date(connection.connected_at).toLocaleString("en-GB", { timeZone: "Europe/London", dateStyle: "medium", timeStyle: "short" }))}.
          Next, you'll send a test message from your own phone and go live (coming soon).</p>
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
    const action = !configured
      ? `<div class="notice err">Connecting WhatsApp isn't set up on this server yet.</div>`
      : !isOwner
        ? `<p class="muted">Only the shop's owner can connect WhatsApp.</p>`
        : `<p><button id="connect" type="button">Connect WhatsApp</button></p>`;
    body = `${lastTry}${explainer()}<section class="card"><h2>Ready?</h2>${action}</section>`;
  }

  return page(
    `WhatsApp – ${settings.shopName} – ${PRODUCT}`,
    `${adminHeader({ shopName: settings.shopName, active: "connect", waiting, account })}
    <main class="wrap" style="max-width:820px">
      <h1>WhatsApp</h1>
      <div id="message" class="notice" hidden></div>
      ${body}
    </main>
    ${footer()}`,
    { extraStyle: STYLE, script: SCRIPT }
  );
}
