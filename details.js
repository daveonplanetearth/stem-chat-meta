// The Shop details page at /admin/details (W2): everything the assistant needs to know about the
// shop, in sections that each save on their own, so an owner can fill it in a bit at a time.
//   about     name, address, website and opening hours (parseSettingsForm in admin.js)
//   messages  greeting, whether it says if you're open and when you'll reply, the shop's own words for
//             that when open and when closed, a preview of the greeting, and the inbox's quick replies
// The bouquets and "quiet time after you reply" sections were taken off (30 Nov 2026): bouquets were
// cleared (migration 16), and after the shop replies the assistant now stays quiet until it's handed
// back in the inbox (time.js), so there's no quiet time to set. Town was taken off too (migration 20):
// it was only in the footer of WhatsApp's menu, and the address can now hold it. Delivery areas were taken off too, with
// the postcode check (migration 19): Delivery question on the Enquiries tab sends the shop's own words. "We usually reply" was taken off too:
// while the shop's open, the assistant says the team will reply "soon" (hours.js).

import { menuMessage } from "./conversation.js";
import { features } from "./features.js";
import { greetingParts, PLACEHOLDERS, placeholderValues, showsOpenStatus, standardStatus } from "./hours.js";
import { quickReplyTitle } from "./instagram.js";
import { adminHeader, esc, footer, page, PRODUCT } from "./layout.js";

export const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
export const SECTIONS = ["about", "messages"];

// A shop's details are done once the assistant can answer the basics: where it is and where it delivers.
export function detailsComplete(settings) {
  return Boolean(settings.collectionAddress);
}

// --- Reading each section's form. Each returns { settings, errors }. ---

export function parseMessagesForm(form, current) {
  const errors = [];
  const settings = structuredClone(current);
  const greeting = String(form.get("greeting") ?? "").trim();
  if (greeting.length > 300) errors.push("The greeting can be up to 300 characters.");
  settings.greeting = greeting || null;
  settings.showOpenStatus = form.get("showOpenStatus") === "on";
  for (const [field, label] of [["openLine", "When you're open"], ["closedLine", "When you're closed"]]) {
    const text = String(form.get(field) ?? "").trim();
    if (text.length > 300) errors.push(`${label}: up to 300 characters, please.`);
    settings[field] = text || null;
  }

  const lines = String(form.get("quickReplies") ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > 10) errors.push("Up to 10 quick replies, please.");
  if (lines.some((l) => l.length > 300)) errors.push("Each quick reply can be up to 300 characters.");
  settings.quickReplies = lines.slice(0, 10);
  return { settings, errors };
}

// UK numbers can be typed as 07700 900999 or +44 7700 900999; stored as digits with the country code.
export function normalisePhone(text) {
  let digits = String(text ?? "").replace(/[^\d+]/g, "");
  if (digits.startsWith("+")) digits = digits.slice(1);
  else if (digits.startsWith("00")) digits = digits.slice(2);
  else if (digits.startsWith("0")) digits = `44${digits.slice(1)}`;
  return digits;
}

// --- The page ---

function aboutSection(s) {
  const hoursRows = DAYS.map((day) => {
    const h = s.openingHours?.[day];
    return `<span class="day">${day}</span>
      <input type="time" name="open_${day}" value="${esc(h?.open ?? "09:00")}" aria-label="${day} opening time">
      <input type="time" name="close_${day}" value="${esc(h?.close ?? "17:00")}" aria-label="${day} closing time">
      <label><input type="checkbox" name="closed_${day}" ${h ? "" : "checked"}> Closed</label>`;
  }).join("");
  return `<div class="grid">
      <div>
        <label for="shopName">Shop name</label>
        <input id="shopName" name="shopName" type="text" value="${esc(s.shopName)}" maxlength="40" required>
      </div>
      <div>
        <label for="collectionAddress">Address</label>
        <textarea id="collectionAddress" name="collectionAddress" rows="5" maxlength="200" autocomplete="street-address" required>${esc(s.collectionAddress ?? "")}</textarea>
        <p class="muted small">Include the postcode, and the assistant can send customers a Google Maps link.</p>
      </div>
    </div>
    <label for="website">Your website (optional)</label>
    <input id="website" name="website" type="text" value="${esc(s.website ? s.website.replace(/^https?:\/\//, "") : "")}" maxlength="100" placeholder="e.g. yourshop.co.uk" inputmode="url" autocomplete="url" autocapitalize="off" spellcheck="false">
    <p class="muted small">With your website here, you can find a flower's page by its name when you add a link to a post.</p>
    <label>Opening hours</label>
    <p class="muted small">The assistant uses these to tell customers whether you're open, and when you'll reply if
      you're closed (e.g. "when we open tomorrow at 8:30am"). They're also what it sends when someone asks for your
      opening hours.</p>
    <div class="hours">${hoursRows}</div>`;
}

// The name the greeting preview uses for {name}.
const PREVIEW_NAME = "Emma";

// What customers see when they first message: the greeting when open and when closed, built from the
// same parts as the real one (hours.js). The parts are marked, and the placeholder values and standard
// words are on the page, so its script can update the preview as the owner types, before saving.
function greetingPreview(s) {
  const on = showsOpenStatus(s);
  const withStatus = { ...s, showOpenStatus: true };
  const values = placeholderValues(s, PREVIEW_NAME);
  const bubble = (open) => {
    const standard = greetingParts({ ...withStatus, greeting: null }, PREVIEW_NAME, { open });
    const parts = greetingParts(withStatus, PREVIEW_NAME, { open });
    // On one line: the bubble keeps line breaks (a greeting can have them), so none can come from here.
    return (
      `<div class="greet-bubble"><span data-hello data-standard="${esc(standard.hello)}">${esc(parts.hello)}</span>` +
      `<span data-status="${open ? "openLine" : "closedLine"}" data-standard="${esc(standardStatus(s, values, open))}"${on ? "" : " hidden"}> ${esc(parts.status)}</span>` +
      ` <span>${esc(parts.invite)}</span></div>`
    );
  };
  // The menu sent with the greeting: the shop's enquiry types, then the options it always has, titled
  // as Instagram's quick-reply buttons show them.
  const rows = menuMessage(s, "").sections[0].rows;
  const options = `<div class="greet-options" aria-label="Options sent with the greeting">${rows
    .map((r) => `<span class="greet-option">${esc(quickReplyTitle(r.title))}</span>`)
    .join("")}</div>`;
  return `<div class="greet-preview" aria-live="polite" data-values="${esc(JSON.stringify(values))}">
      <p class="small muted" data-open-label>${on ? "When you're open" : "Every conversation starts with"}</p>
      ${bubble(true)}
      ${options}
      <div data-closed${on ? "" : " hidden"}>
        <p class="small muted">When you're closed</p>
        ${bubble(false)}
        ${options}
      </div>
      <p class="small muted">Shown with the name ${PREVIEW_NAME}. ${features.whatsapp ? "On Instagram the options are buttons under the message; on WhatsApp they're in a See options list." : "The options are buttons under the message."}
        Change your enquiry types on the <a href="/admin/enquiries">Enquiries page</a>.</p>
    </div>`;
}

const PREVIEW_STYLE = `
  label.check { display:flex; align-items:center; gap:8px; font-weight:600; }
  .small { font-size:13px; }
  [hidden] { display:none !important; }
  .status-lines { border-left:3px solid var(--line); padding-left:12px; margin:4px 0 8px; }
  .greet-preview { background:var(--chat-bg); border-radius:14px; padding:12px 14px; margin:8px 0 18px; }
  .greet-preview p { margin:4px 0; }
  .greet-bubble { background:var(--bubble-bot); border-radius:14px; padding:10px 12px; margin:4px 0 8px; max-width:560px;
    white-space:pre-wrap; overflow-wrap:anywhere; }
  .greet-options { display:flex; flex-wrap:wrap; gap:6px; margin:0 0 14px; }
  .greet-option { border:1px solid var(--accent); color:var(--accent); background:var(--card); border-radius:999px;
    padding:5px 12px; font-size:14px; font-weight:600; }
`;

const PREVIEW_SCRIPT = `
(() => {
  const preview = document.querySelector(".greet-preview"), box = document.getElementById("showOpenStatus");
  if (!preview || !box) return;
  const placeholders = ${JSON.stringify(PLACEHOLDERS)};
  const values = JSON.parse(preview.dataset.values);
  const fill = (text) => Object.entries(placeholders).reduce((t, [key, token]) => t.replaceAll(token, values[key]), text);
  const field = (id) => document.getElementById(id);
  const update = () => {
    const own = field("greeting").value.trim();
    document.querySelectorAll("[data-hello]").forEach((el) => { el.textContent = own ? fill(own) : el.dataset.standard; });
    document.querySelectorAll("[data-status]").forEach((el) => {
      const line = field(el.dataset.status).value.trim();
      el.textContent = " " + (line ? fill(line) : el.dataset.standard);
    });
    document.querySelectorAll("[data-status], [data-closed], .status-lines").forEach((el) => { el.hidden = !box.checked; });
    document.querySelector("[data-open-label]").textContent = box.checked ? "When you're open" : "Every conversation starts with";
  };
  ["greeting", "openLine", "closedLine"].forEach((id) => field(id).addEventListener("input", update));
  box.addEventListener("change", update);
})();
`;

function messagesSection(s) {
  const on = showsOpenStatus(s);
  const { name, nextOpening } = PLACEHOLDERS;
  return `<label for="greeting">Greeting</label>
    <textarea id="greeting" name="greeting" rows="2" maxlength="300" placeholder="Hi ${name}! Thanks for messaging ${esc(s.shopName)}.">${esc(s.greeting ?? "")}</textarea>
    <p class="muted">The first thing customers see. ${name} becomes their name. Leave empty for the standard greeting.</p>
    <label class="check"><input type="checkbox" id="showOpenStatus" name="showOpenStatus"${on ? " checked" : ""}>
      Say whether you're open and when you'll reply</label>
    <div class="status-lines"${on ? "" : " hidden"}>
      <label for="openLine">When you're open</label>
      <textarea id="openLine" name="openLine" rows="2" maxlength="300" placeholder="One of the team will reply soon.">${esc(s.openLine ?? "")}</textarea>
      <label for="closedLine">When you're closed</label>
      <textarea id="closedLine" name="closedLine" rows="2" maxlength="300" placeholder="${esc(s.shopName)} is closed right now. We'll reply when we open ${nextOpening}.">${esc(s.closedLine ?? "")}</textarea>
      <p class="muted">${nextOpening} becomes when you next open (e.g. tomorrow at 8:30am), from your opening hours.
        ${name} works here too. Leave empty for the standard words.</p>
    </div>
    <p><strong>Preview</strong></p>
    ${greetingPreview(s)}
    <label for="quickReplies">Quick replies for the inbox (one per line)</label>
    <textarea id="quickReplies" name="quickReplies" rows="5">${esc((s.quickReplies ?? []).join("\n"))}</textarea>`;
}

const TITLES = {
  about: "About the shop and opening hours",
  messages: "What the assistant says",
};

// errors and formValues belong to `section` (the one just submitted), so its typing isn't lost.
export function renderDetails({ settings, section = null, errors = [], formValues = null, notice = null, waiting = 0, account = null, complete = false }) {
  const values = (name) => (name === section && formValues ? formValues : settings);
  const builders = { about: aboutSection, messages: messagesSection };
  const cards = SECTIONS.map((name) => {
    const errorHtml =
      name === section && errors.length
        ? `<div class="notice err">Not saved:<ul>${errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul></div>`
        : "";
    const saved = name === section && notice ? `<div class="notice ok">${esc(notice)}</div>` : "";
    return `<section class="card" id="${name}">
      <h2>${TITLES[name]}</h2>${errorHtml}${saved}
      <form method="post" action="/admin/details/${name}#${name}">
        ${builders[name](values(name))}
        <p><button type="submit">Save</button></p>
      </form>
    </section>`;
  }).join("");

  const intro = complete
    ? `<p class="muted">Changes are used in replies straight away.</p>`
    : `<div class="notice ok">Add your address, and the assistant is ready to answer
        customers. Each section saves on its own, so you can come back to the rest later.</div>`;

  return page(
    `Shop details – ${settings.shopName} – ${PRODUCT}`,
    `${adminHeader({ shopName: settings.shopName, active: "details", waiting, account })}
    <main class="wrap" style="max-width:820px">
      <h1>Shop details</h1>
      ${intro}
      ${cards}
    </main>
    ${footer()}`,
    { extraStyle: PREVIEW_STYLE, script: PREVIEW_SCRIPT }
  );
}
