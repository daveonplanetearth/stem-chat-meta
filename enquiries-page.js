// The Enquiries tab at /admin/enquiries (the Enquiry questions PRD, E1–E3): the shop's enquiry types
// (enquiry-types.js) in menu order, built-in ones (delivery, opening hours, talk to the florist)
// included, and an editor for each, with a live preview of the chat.
//
//   GET  /admin/enquiries                  the list
//   POST /admin/enquiries/<id>/up|down     move a type in the menu
//   POST /admin/enquiries/<id>/remove      remove a type
//   POST /admin/enquiries/<id>/restore     put a removed built-in type back, at the end of the menu
//   GET  /admin/enquiries/new | /<id>      the editor
//   POST /admin/enquiries/new | /<id>      the editor's buttons: Save, or add / move / remove a question
//                                          (which redraw the editor with the florist's typing, unsaved)
//   POST /admin/enquiries/<id>/reset       back to Stem Chat's questions (the button is on wedding and funeral)
//
// It works without JavaScript; the preview is drawn by a small script as the florist types.

import { BUILT_IN_TYPES, LIMITS, MAP_BUTTON, builtInType, mapLink, typeToSave, checkEnquiryTypes, defaultEnquiryType, enquiryTypesFor, newTypeId } from "./enquiry-types.js";
import { formatOpeningHours, nextOpening, OPEN_REPLY } from "./hours.js";
import { features } from "./features.js";
import { adminHeader, esc, footer, page, PRODUCT } from "./layout.js";

const STYLE = `
  .types { list-style:none; padding:0; margin:0; }
  .types li { display:flex; gap:12px; align-items:center; justify-content:space-between; flex-wrap:wrap; padding:12px 0; border-bottom:1px solid var(--line); }
  .types .what { flex:1; min-width:200px; }
  .types .actions { display:flex; gap:6px; flex-wrap:wrap; }
  .types form { margin:0; }
  .types .arrow-gap { visibility:hidden; }
  .editor { display:grid; grid-template-columns:minmax(0,1fr) 320px; gap:20px; align-items:start; }
  @media (max-width: 860px) { .editor { grid-template-columns:1fr; } }
  .question .row-actions { display:flex; gap:6px; flex-wrap:wrap; margin-top:8px; }
  .question textarea { min-height:90px; }
  .check { display:flex; gap:8px; align-items:center; font-weight:600; margin-top:10px; }
  .check input { width:auto; min-height:0; }
  .preview { position:sticky; top:12px; background:var(--chat-bg, var(--bg)); border:1px solid var(--line); border-radius:18px; padding:14px; max-height:80vh; overflow-y:auto; }
  .preview h2 { font-size:16px; margin:0 0 8px; }
  .bubble { background:var(--card); border-radius:14px; padding:9px 12px; margin:8px 0; box-shadow:var(--shadow); white-space:pre-wrap; font-size:14px; max-width:92%; }
  .bubble.them { margin-left:auto; background:var(--petal-bg); }
  .bubble a { word-break:break-all; }
  .bubble .link-button { display:block; margin:10px -12px -9px; padding:9px 12px; border-top:1px solid var(--line); text-align:center;
    font-weight:700; color:var(--accent); text-decoration:none; word-break:normal; }
  .chips { display:flex; flex-wrap:wrap; gap:6px; margin:4px 0 10px; }
  .chip { border:1px solid var(--rose-soft); color:var(--rose); border-radius:999px; padding:3px 10px; font-size:13px; font-weight:700; background:var(--card); }
  .muted.small { font-size:13px; }
`;

// --- Reading the editor's form ---

const lines = (text) => String(text ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
const list = (text) => String(text ?? "").split(/[,\n]/).map((k) => k.trim()).filter(Boolean);

// The type as the florist has it in the editor (unsaved). existing: the saved type, if any.
export function typeFromForm(form, existing = null) {
  if (existing?.action) {
    const text = (name) => String(form.get(name) ?? "").trim().replace(/\r\n/g, "\n");
    return {
      id: existing.id,
      action: existing.action,
      menuTitle: text("menuTitle"),
      menuDescription: form.has("menuDescription") ? text("menuDescription") : existing.menuDescription,
      keywords: list(form.get("keywords")).map((k) => k.toLowerCase()),
      reply: text("reply"),
      replyClosed: text("replyClosed"),
      ...(existing.action === "hours" ? { mapButton: form.get("mapButton") === "on" } : {}),
    };
  }
  const count = Math.min(LIMITS.questions + 1, Number(form.get("q_count") ?? 0) || 0);
  const questions = [];
  for (let i = 0; i < count; i++) {
    const field = (name) => String(form.get(`q_${name}_${i}`) ?? "").trim();
    if (form.get(`q_present_${i}`) !== "1") continue;
    const kind = field("kind") === "choice" ? "choice" : "text";
    const required = form.get(`q_required_${i}`) === "on";
    questions.push({
      id: field("id") || null,
      label: field("label"),
      ask: field("ask"),
      kind,
      ...(kind === "choice" ? { options: lines(form.get(`q_options_${i}`)) } : {}),
      required,
      ...(!required ? { skipLabel: field("skip") || "Skip" } : {}),
    });
  }
  // Every question keeps its id; new ones get the next free one.
  const used = new Set(questions.map((q) => q.id).filter(Boolean));
  let n = 1;
  for (const q of questions) {
    if (q.id) continue;
    while (used.has(`q${n}`)) n++;
    q.id = `q${n}`;
    used.add(q.id);
  }
  return {
    id: existing?.id ?? null,
    menuTitle: String(form.get("menuTitle") ?? "").trim(),
    menuDescription: form.has("menuDescription") ? String(form.get("menuDescription")).trim() : (existing?.menuDescription ?? ""),
    keywords: list(form.get("keywords")).map((k) => k.toLowerCase()),
    intro: String(form.get("intro") ?? "").trim(),
    thanks: String(form.get("thanks") ?? "").trim(),
    questions,
  };
}

// The editor's buttons other than Save: add, move or remove a question. Returns the changed type.
export function applyEditorAction(type, action) {
  const questions = [...type.questions];
  const [what, at] = String(action).split(":");
  const i = Number(at);
  if (what === "add" && questions.length < LIMITS.questions) {
    questions.push({ id: null, label: "", ask: "", kind: "text", required: false, skipLabel: "Not sure yet" });
  } else if (what === "up" && i > 0) {
    [questions[i - 1], questions[i]] = [questions[i], questions[i - 1]];
  } else if (what === "down" && i < questions.length - 1) {
    [questions[i + 1], questions[i]] = [questions[i], questions[i + 1]];
  } else if (what === "remove") {
    questions.splice(i, 1);
  }
  return { ...type, questions };
}

// --- Pages ---

// Where a row has no up or down arrow (the first and last), an invisible one of the same size, so every
// row's buttons line up.
const arrowGap = (arrow) => `<button class="secondary arrow-gap" type="button" disabled aria-hidden="true" tabindex="-1">${arrow}</button>`;

export function renderEnquiriesList({ settings, notice = null, errors = [], waiting = 0, account = null }) {
  const types = enquiryTypesFor(settings);
  const missing = BUILT_IN_TYPES.filter((b) => !types.some((t) => t.action === b.action));
  const what = (t) =>
    t.action ? `Built in: ${esc(t.does.charAt(0).toLowerCase() + t.does.slice(1))}` : `${t.questions.length} question${t.questions.length === 1 ? "" : "s"}`;
  const rows = types
    .map(
      (t, i) => `<li>
        <div class="what"><strong>${esc(t.menuTitle)}</strong><br>
          <span class="muted small">${what(t)}${t.keywords?.length ? ` · starts with: ${esc(t.keywords.join(", "))}` : ""}</span></div>
        <div class="actions">
          <a class="button" href="/admin/enquiries/${esc(t.id)}">Edit</a>
          ${i > 0 ? `<form method="post" action="/admin/enquiries/${esc(t.id)}/up"><button class="secondary" type="submit" aria-label="Move ${esc(t.menuTitle)} up">↑</button></form>` : arrowGap("↑")}
          ${i < types.length - 1 ? `<form method="post" action="/admin/enquiries/${esc(t.id)}/down"><button class="secondary" type="submit" aria-label="Move ${esc(t.menuTitle)} down">↓</button></form>` : arrowGap("↓")}
          <form method="post" action="/admin/enquiries/${esc(t.id)}/remove" onsubmit="return confirm('Remove this enquiry type? Enquiries already made keep their answers.')"><button class="secondary" type="submit" aria-label="Remove ${esc(t.menuTitle)}">Remove</button></form>
        </div>
      </li>`
    )
    .join("");
  const notices = `${notice ? `<div class="notice ok">${esc(notice)}</div>` : ""}${
    errors.length ? `<div class="notice err">Not saved:<ul>${errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul></div>` : ""
  }`;
  return page(
    `Enquiries – ${settings.shopName} – ${PRODUCT}`,
    `${adminHeader({ shopName: settings.shopName, active: "enquiries", waiting, account })}
    <main class="wrap" style="max-width:820px">
      <h1>Enquiries</h1>
      ${notices}
      <section class="card">
        <p class="muted">Your chat menu, in this order. When a customer picks one, or types one of its words, the assistant
          asks your questions one at a time, then passes the answers to you. The built-in ones do a job of their own:
          you can change their words, move them or remove them.</p>
        ${types.length ? `<ul class="types">${rows}</ul>` : `<p class="muted">Your menu is empty: customers can still type their message.</p>`}
        ${types.length < LIMITS.types ? `<p><a class="button" href="/admin/enquiries/new">Add an enquiry type</a></p>` : `<p class="muted">Your menu is full: it can hold ${LIMITS.types} options.</p>`}
        ${
          missing.length
            ? `<p class="muted small">Removed from your menu:</p><div class="actions">${missing
                .map((b) => `<form method="post" action="/admin/enquiries/${b.id}/restore"><button class="secondary" type="submit"${types.length >= LIMITS.types ? " disabled" : ""}>Put back ${esc(b.menuTitle)}</button></form>`)
                .join(" ")}</div>`
            : ""
        }
      </section>
    </main>
    ${footer()}`,
    { extraStyle: STYLE }
  );
}

function questionFields(q, i, count) {
  const choice = q.kind === "choice";
  return `<fieldset class="zone question" data-question="${i}"><legend>Question ${i + 1}</legend>
      <input type="hidden" name="q_present_${i}" value="1">
      <input type="hidden" name="q_id_${i}" value="${esc(q.id ?? "")}">
      <label for="q_ask_${i}">The question</label>
      <input id="q_ask_${i}" name="q_ask_${i}" type="text" maxlength="${LIMITS.ask}" value="${esc(q.ask ?? "")}" placeholder="e.g. Where's the venue?">
      <div class="grid">
        <div><label for="q_label_${i}">Label in your inbox</label>
          <input id="q_label_${i}" name="q_label_${i}" type="text" maxlength="${LIMITS.label}" value="${esc(q.label ?? "")}" placeholder="e.g. Venue"></div>
        <div><label for="q_kind_${i}">Answer</label>
          <select id="q_kind_${i}" name="q_kind_${i}">
            <option value="text"${choice ? "" : " selected"}>Typed</option>
            <option value="choice"${choice ? " selected" : ""}>Tap to choose</option>
          </select></div>
      </div>
      <div class="options"${choice ? "" : " hidden"}>
        <label for="q_options_${i}">Options to tap (one per line, up to ${LIMITS.options}, ${LIMITS.option} characters each)</label>
        <textarea id="q_options_${i}" name="q_options_${i}" rows="4">${esc((q.options ?? []).join("\n"))}</textarea>
      </div>
      <label class="check"><input type="checkbox" name="q_required_${i}"${q.required ? " checked" : ""}> Must answer</label>
      <div class="skip"${q.required || choice ? " hidden" : ""}>
        <label for="q_skip_${i}">Skip button</label>
        <input id="q_skip_${i}" name="q_skip_${i}" type="text" maxlength="${LIMITS.skipLabel}" value="${esc(q.skipLabel ?? "Not sure yet")}">
      </div>
      <div class="row-actions">
        ${i > 0 ? `<button class="secondary" type="submit" name="action" value="up:${i}" aria-label="Move question ${i + 1} up">↑ Up</button>` : ""}
        ${i < count - 1 ? `<button class="secondary" type="submit" name="action" value="down:${i}" aria-label="Move question ${i + 1} down">↓ Down</button>` : ""}
        <button class="secondary" type="submit" name="action" value="remove:${i}">Remove question</button>
      </div>
    </fieldset>`;
}

// The menu description: shown under the title in WhatsApp's menu only (Instagram's quick replies have
// just a title), so it's hidden while WhatsApp is off. Saving without it keeps what's saved.
function descriptionField(type, placeholder) {
  if (!features.whatsapp) return "";
  return `<label for="menuDescription">Description (up to ${LIMITS.menuDescription})</label>
          <input id="menuDescription" name="menuDescription" type="text" maxlength="${LIMITS.menuDescription}" value="${esc(type.menuDescription ?? "")}" placeholder="${esc(placeholder)}">`;
}

// The editor for a built-in type: its words, but not what it does.
function renderBuiltInEditor({ settings, type, errors = [], waiting = 0, account = null }) {
  const original = builtInType(type.action);
  const next = nextOpening(settings, new Date());
  const sample = {
    name: "Emma",
    whenOpen: OPEN_REPLY,
    whenClosed: next ? `when we open ${next.when} at ${next.time}` : "as soon as we can",
    hours: formatOpeningHours(settings),
    address: settings.collectionAddress ?? "",
    map: mapLink(settings.collectionAddress) ?? "",
    button: MAP_BUTTON,
  };
  const errorHtml = errors.length ? `<div class="notice err">Not saved:<ul>${errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul></div>` : "";
  const placeholders = ["{name} becomes the customer's first name", "{when} when you'll reply"];
  if (type.action === "hours") {
    placeholders.push("{hours} your opening hours", "{address} your address (from Shop details)");
  }
  const mapButton =
    type.action === "hours"
      ? `<label class="check"><input type="checkbox" id="mapButton" name="mapButton"${type.mapButton !== false ? " checked" : ""}>
            Add an "${esc(MAP_BUTTON)}" button</label>
          <p class="muted small">It opens your address in Google Maps. It needs the full postcode in your address in
            <a href="/admin/details#about">Shop details</a>; without one, there's no button.</p>`
      : "";
  return page(
    `${esc(type.menuTitle)} – ${settings.shopName} – ${PRODUCT}`,
    `${adminHeader({ shopName: settings.shopName, active: "enquiries", waiting, account })}
    <main class="wrap" style="max-width:1120px">
      <p><a href="/admin/enquiries">← Enquiries</a></p>
      <h1>${esc(type.menuTitle)}</h1>
      ${errorHtml}
      <div class="editor">
        <form method="post" action="/admin/enquiries/${esc(type.id)}" id="editor" class="card" data-built-in>
          <p class="muted">Built in: ${esc(original.does)} You can change its words; what it does stays the same.</p>
          <h2>In your chat menu</h2>
          <label for="menuTitle">Menu title (up to ${LIMITS.menuTitle} characters)</label>
          <input id="menuTitle" name="menuTitle" type="text" maxlength="${LIMITS.menuTitle}" value="${esc(type.menuTitle ?? "")}" placeholder="${esc(original.menuTitle)}" required>
          <p class="muted small">On Instagram, titles longer than 20 characters are cut short.</p>
          ${descriptionField(type, original.menuDescription)}
          <label for="keywords">Words that start it when typed (separated by commas)</label>
          <input id="keywords" name="keywords" type="text" value="${esc((type.keywords ?? []).join(", "))}" placeholder="${esc(original.keywords.slice(0, 3).join(", "))}">

          <h2>The reply</h2>
          <label for="reply">${type.action === "delivery" ? "Reply" : "Reply when you're open"}</label>
          <textarea id="reply" name="reply" rows="${type.action === "delivery" ? 16 : 7}" maxlength="${LIMITS.reply}" required>${esc(type.reply ?? "")}</textarea>
          <label for="replyClosed">Reply when you're closed (leave empty to send the same)</label>
          <textarea id="replyClosed" name="replyClosed" rows="7" maxlength="${LIMITS.reply}">${esc(type.replyClosed ?? "")}</textarea>
          <p class="muted small">${esc(placeholders.join(", "))}.</p>
          ${mapButton}

          <p><button type="submit" name="action" value="save">Save</button> <a href="/admin/enquiries">Cancel</a></p>
        </form>
        <aside class="preview" aria-label="Preview">
          <h2>Preview</h2>
          <div id="preview" data-sample="${esc(JSON.stringify(sample))}"><p class="muted small">Your chat appears here as you type.</p></div>
        </aside>
      </div>
    </main>
    ${footer()}`,
    { extraStyle: STYLE, script: PREVIEW_SCRIPT }
  );
}

export function renderEnquiryEditor({ settings, type, isNew = false, errors = [], waiting = 0, account = null }) {
  if (type.action) return renderBuiltInEditor({ settings, type, errors, waiting, account });
  const action = `/admin/enquiries/${isNew ? "new" : esc(type.id)}`;
  const questions = type.questions ?? [];
  const canReset = !isNew && Boolean(defaultEnquiryType(type.id));
  const errorHtml = errors.length ? `<div class="notice err">Not saved:<ul>${errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul></div>` : "";
  return page(
    `${isNew ? "New enquiry type" : esc(type.menuTitle)} – ${settings.shopName} – ${PRODUCT}`,
    `${adminHeader({ shopName: settings.shopName, active: "enquiries", waiting, account })}
    <main class="wrap" style="max-width:1120px">
      <p><a href="/admin/enquiries">← Enquiries</a></p>
      <h1>${isNew ? "New enquiry type" : esc(type.menuTitle)}</h1>
      ${errorHtml}
      <div class="editor">
        <form method="post" action="${action}" id="editor" class="card">
          <h2>In your chat menu</h2>
          <label for="menuTitle">Menu title (up to ${LIMITS.menuTitle} characters)</label>
          <input id="menuTitle" name="menuTitle" type="text" maxlength="${LIMITS.menuTitle}" value="${esc(type.menuTitle ?? "")}" placeholder="e.g. Corporate flowers" required>
          ${descriptionField(type, "e.g. Offices, receptions and events")}
          <label for="keywords">Words that start it when typed (separated by commas)</label>
          <input id="keywords" name="keywords" type="text" value="${esc((type.keywords ?? []).join(", "))}" placeholder="e.g. office, corporate, reception">
          <p class="muted small">So "do you do office flowers?" starts these questions too.</p>

          <h2>Messages</h2>
          <label for="intro">Opening message, before the first question</label>
          <textarea id="intro" name="intro" rows="3" maxlength="${LIMITS.message}" placeholder="e.g. Congratulations! A few quick questions, so the team has what they need.">${esc(type.intro ?? "")}</textarea>
          <label for="thanks">Thank-you message, after the last question</label>
          <textarea id="thanks" name="thanks" rows="3" maxlength="${LIMITS.message}" placeholder="e.g. Thank you, {name}! One of the team will be in touch {when}.">${esc(type.thanks ?? "")}</textarea>
          <p class="muted small">{name} becomes the customer's first name, and {when} when you'll reply ("soon" while you're open, or e.g. "when we open on Tuesday at 8:30am" if you're closed).</p>

          <h2>Questions</h2>
          <input type="hidden" name="q_count" value="${questions.length}">
          ${questions.map((q, i) => questionFields(q, i, questions.length)).join("")}
          ${questions.length > 5 ? `<p class="muted small">Customers often give up after about 5 questions.</p>` : ""}
          ${questions.length < LIMITS.questions ? `<p><button class="secondary" type="submit" name="action" value="add">Add a question</button></p>` : `<p class="muted small">That's the most questions (${LIMITS.questions}).</p>`}

          <p><button type="submit" name="action" value="save">Save</button> <a href="/admin/enquiries">Cancel</a></p>
        </form>
        <aside class="preview" aria-label="Preview">
          <h2>Preview</h2>
          <div id="preview"><p class="muted small">Your chat appears here as you type.</p></div>
        </aside>
      </div>
      ${
        canReset
          ? `<form method="post" action="/admin/enquiries/${esc(type.id)}/reset" onsubmit="return confirm('Put back Stem Chat\\'s wording and questions for this type?')">
          <p><button class="secondary" type="submit">Back to Stem Chat's questions</button></p></form>`
          : ""
      }
    </main>
    ${footer()}`,
    { extraStyle: STYLE, script: PREVIEW_SCRIPT }
  );
}

// The live preview (E3): reads the editor's fields and draws the chat as the customer will see it.
const PREVIEW_SCRIPT = `
(function () {
  var form = document.getElementById("editor");
  var out = document.getElementById("preview");
  if (!form || !out) return;
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; }
  function val(name) { var f = form.elements[name]; return f ? String(f.value || "").trim() : ""; }
  function fill(text, when) {
    var sample = JSON.parse(out.getAttribute("data-sample") || "{}");
    return text.replace(/\\{name\\}/g, sample.name).replace(/\\{when\\}/g, when).replace(/\\{hours\\}/g, sample.hours).replace(/\\{address\\}/g, sample.address)
      .replace(/\\{map link\\}/g, "").replace(/[ \\t]+$/gm, "").replace(/\\n{3,}/g, "\\n\\n").trim();
  }
  function drawBuiltIn() {
    var sample = JSON.parse(out.getAttribute("data-sample") || "{}");
    out.replaceChildren();
    out.append(el("div", "bubble them", val("menuTitle") || "(taps the option)"));
    var open = val("reply");
    var closed = val("replyClosed") || open;
    // Opening hours: the Google Maps button under each reply, as customers see it, if it's ticked and
    // the address has a full postcode; if not, why not.
    var box = form.elements["mapButton"];
    var withButton = box && box.checked && sample.map;
    out.append(el("p", "muted small", "When you're open"));
    out.append(bubble(fill(open, sample.whenOpen), withButton));
    out.append(el("p", "muted small", "When you're closed"));
    out.append(bubble(fill(closed, sample.whenClosed), withButton));
    if (box && box.checked && !sample.map) {
      var note = el("p", "muted small", "No Google Maps button: your address in ");
      var link = el("a", "", "Shop details");
      link.href = "/admin/details#about";
      note.append(link, " needs a full postcode, e.g. RH12 1EE.");
      out.append(note);
    }
  }
  // A message bubble, with links as customers see them: tappable.
  function bubble(text, withButton) {
    var b = el("div", "bubble");
    text.split(/(https:\\/\\/\\S+)/).forEach(function (part, i) {
      if (i % 2 === 0) { if (part) b.append(part); return; }
      var a = el("a", "", part);
      a.href = part;
      a.target = "_blank";
      a.rel = "noopener";
      b.append(a);
    });
    if (withButton) {
      var sample = JSON.parse(out.getAttribute("data-sample") || "{}");
      var button = el("a", "link-button", sample.button);
      button.href = sample.map;
      button.target = "_blank";
      button.rel = "noopener";
      b.append(button);
    }
    return b;
  }
  function draw() {
    if (form.hasAttribute("data-built-in")) return drawBuiltIn();
    out.replaceChildren();
    var title = val("menuTitle") || "Your enquiry type";
    out.append(el("div", "bubble them", title));
    var count = Number(val("q_count")) || 0;
    var first = true;
    for (var i = 0; i < count; i++) {
      if (!form.elements["q_ask_" + i]) continue;
      var ask = val("q_ask_" + i) || "Your question";
      var text = first && val("intro") ? val("intro") + "\\n\\n" + ask : ask;
      first = false;
      out.append(el("div", "bubble", text));
      var chips = el("div", "chips");
      var kind = val("q_kind_" + i);
      var required = form.elements["q_required_" + i] && form.elements["q_required_" + i].checked;
      if (kind === "choice") {
        val("q_options_" + i).split(/\\n/).map(function (o) { return o.trim(); }).filter(Boolean).forEach(function (o) { chips.append(el("span", "chip", o)); });
      } else if (!required) {
        chips.append(el("span", "chip", val("q_skip_" + i) || "Skip"));
      }
      if (chips.childNodes.length) out.append(chips);
      out.append(el("div", "bubble them", kind === "choice" ? "(taps an option)" : "(types an answer)"));
    }
    var thanks = val("thanks").replace(/\\{name\\}/g, "Emma").replace(/\\{when\\}/g, "soon");
    if (thanks) out.append(el("div", "bubble", thanks));
  }
  // Show options or the skip button to match each question's settings.
  function toggles() {
    form.querySelectorAll(".question").forEach(function (q) {
      var i = q.getAttribute("data-question");
      var kind = form.elements["q_kind_" + i];
      var req = form.elements["q_required_" + i];
      var options = q.querySelector(".options");
      var skip = q.querySelector(".skip");
      if (options && kind) options.hidden = kind.value !== "choice";
      if (skip && req) skip.hidden = req.checked || (kind && kind.value === "choice");
    });
  }
  form.addEventListener("input", function () { toggles(); draw(); });
  form.addEventListener("change", function () { toggles(); draw(); });
  toggles();
  draw();
})();
`;

// --- Routes ---

// ctx: the Admin Console's (getSettings, saveSettings, account). send(status, html), redirect(to).
export async function handleEnquiries({ req, res, url, readBody, ctx, send, redirect, waiting = 0 }) {
  const p = url.pathname;
  if (p !== "/admin/enquiries" && !p.startsWith("/admin/enquiries/")) return false;
  const settings = ctx.getSettings();
  const types = enquiryTypesFor(settings);
  const save = (next, message) => {
    ctx.saveSettings({ ...settings, enquiryTypes: next.map(typeToSave) });
    console.log(`Admin: enquiry types saved (${message})`);
  };
  const common = { settings, waiting, account: ctx.account ?? null };

  if (p === "/admin/enquiries" && req.method === "GET") {
    const saved = url.searchParams.get("saved");
    const notices = {
      saved: "Saved. Customers get the new questions straight away.",
      removed: "Removed.",
      reset: "Stem Chat's words are back.",
      restored: "Put back, at the end of your menu.",
    };
    send(200, renderEnquiriesList({ ...common, notice: notices[saved] ?? null }));
    return true;
  }

  const match = p.match(/^\/admin\/enquiries\/([a-z0-9-]{1,40})(?:\/(up|down|remove|reset|restore))?$/);
  if (!match) return false;
  const [, id, action] = match;

  // A removed built-in type, back at the end of the menu.
  if (action === "restore" && req.method === "POST") {
    const original = builtInType(id);
    if (original && !types.some((t) => t.action === original.action) && types.length < LIMITS.types) {
      const { does, ...type } = original;
      const next = [...types, type];
      const errors = checkEnquiryTypes(next);
      if (errors.length) {
        send(400, renderEnquiriesList({ ...common, errors }));
        return true;
      }
      save(next, `put back ${id}`);
      redirect("/admin/enquiries?saved=restored");
    } else redirect("/admin/enquiries");
    return true;
  }

  const isNew = id === "new" && !action;
  const index = types.findIndex((t) => t.id === id);
  if (!isNew && index === -1) {
    redirect("/admin/enquiries");
    return true;
  }

  if (action && req.method === "POST") {
    const next = [...types];
    if (action === "up" && index > 0) [next[index - 1], next[index]] = [next[index], next[index - 1]];
    if (action === "down" && index < next.length - 1) [next[index + 1], next[index]] = [next[index], next[index + 1]];
    if (action === "remove") next.splice(index, 1);
    if (action === "reset") {
      const original = defaultEnquiryType(id);
      if (!original) {
        redirect("/admin/enquiries");
        return true;
      }
      // Its keywords mustn't clash with another type's.
      next[index] = original;
      const errors = checkEnquiryTypes(next);
      if (errors.length) {
        send(400, renderEnquiriesList({ ...common, errors }));
        return true;
      }
    }
    save(next, `${action} ${id}`);
    redirect(`/admin/enquiries?saved=${action === "remove" ? "removed" : action === "reset" ? "reset" : "saved"}`);
    return true;
  }

  if (req.method === "GET") {
    if (isNew && types.length >= LIMITS.types) {
      redirect("/admin/enquiries");
      return true;
    }
    const type = isNew
      ? { id: null, menuTitle: "", menuDescription: "", keywords: [], intro: "", thanks: "Thank you, {name}! One of the team will be in touch {when}.", questions: [{ id: null, label: "", ask: "", kind: "text", required: false, skipLabel: "Not sure yet" }] }
      : types[index];
    send(200, renderEnquiryEditor({ ...common, type, isNew }));
    return true;
  }

  if (req.method === "POST") {
    const form = new URLSearchParams((await readBody(req)).toString("utf8"));
    const draft = typeFromForm(form, isNew ? null : types[index]);
    const button = String(form.get("action") ?? "save");
    if (button !== "save") {
      send(200, renderEnquiryEditor({ ...common, type: applyEditorAction(draft, button), isNew }));
      return true;
    }
    const others = types.filter((_, i) => i !== index);
    if (isNew) draft.id = newTypeId(draft.menuTitle, types.map((t) => t.id));
    const next = isNew ? [...types, draft] : types.map((t, i) => (i === index ? draft : t));
    const errors = checkEnquiryTypes(next);
    if (isNew && others.length >= LIMITS.types) errors.unshift(`You have the most enquiry types the chat menu can hold (${LIMITS.types}).`);
    if (errors.length) {
      send(400, renderEnquiryEditor({ ...common, type: draft, isNew, errors }));
      return true;
    }
    save(next, `${isNew ? "added" : "edited"} ${draft.id}`);
    redirect("/admin/enquiries?saved=saved");
    return true;
  }

  return false;
}

