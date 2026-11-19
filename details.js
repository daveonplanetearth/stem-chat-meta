// The Shop details page at /admin/details (W2): everything the assistant needs to know about the
// shop, in sections that each save on their own, so an owner can fill it in a bit at a time.
//   about     name, town, address, reply time and opening hours (parseSettingsForm in admin.js)
//   delivery  delivery areas: postcode areas, charge and same-day cut-off per area
//   messages  greeting, what the assistant must never say, and the inbox's quick replies
//   alerts    the florist's own mobile for alerts, and how long the assistant stays quiet after a reply

import { adminHeader, esc, footer, page, PRODUCT } from "./layout.js";

export const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
export const REPLY_TIMES = ["within 15 minutes", "within 30 minutes", "within an hour", "within 2 hours", "the same day"];
export const SECTIONS = ["about", "delivery", "messages", "alerts"];
const MAX_ZONES = 8;
const OUTCODE = /^[A-Z]{1,2}\d[A-Z\d]?$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

// A shop's details are done once the assistant can answer the basics: where it is and where it delivers.
export function detailsComplete(settings) {
  return Boolean(settings.town && settings.collectionAddress && (settings.deliveryZones ?? []).length > 0);
}

// --- Reading each section's form. Each returns { settings, errors }. ---

export function parseDeliveryForm(form, current) {
  const errors = [];
  const zones = [];
  for (let i = 0; i < MAX_ZONES; i++) {
    const name = String(form.get(`zone_name_${i}`) ?? "").trim();
    const outcodeText = String(form.get(`zone_outcodes_${i}`) ?? "").trim();
    const chargeText = String(form.get(`zone_charge_${i}`) ?? "").trim().replace(/^£/, "");
    const cutoff = String(form.get(`zone_cutoff_${i}`) ?? "").trim();
    if (!name && !outcodeText && !chargeText) continue;

    const label = name || `Area ${zones.length + 1}`;
    const outcodes = [...new Set(outcodeText.toUpperCase().split(/[\s,;]+/).filter(Boolean))];
    const charge = Number(chargeText);
    if (!name) errors.push(`${label}: give the area a name, e.g. "Horsham".`);
    if (name.length > 40) errors.push(`${label}: the name can be up to 40 characters.`);
    if (outcodes.length === 0) errors.push(`${label}: add at least one postcode area, e.g. RH12.`);
    const bad = outcodes.filter((o) => !OUTCODE.test(o));
    if (bad.length) errors.push(`${label}: ${bad.join(", ")} ${bad.length === 1 ? "isn't a" : "aren't"} postcode area${bad.length === 1 ? "" : "s"} (the first half of a postcode, like RH12).`);
    if (chargeText === "" || !Number.isFinite(charge) || charge < 0 || charge > 200) errors.push(`${label}: enter the delivery charge in pounds, e.g. 5 or 7.50.`);
    if (cutoff && !TIME.test(cutoff)) errors.push(`${label}: enter the same-day cut-off as a time, or leave it empty for no same-day delivery.`);
    zones.push({ name, outcodes, charge: Math.round(charge * 100) / 100, sameDayCutoff: cutoff || null });
  }
  const seen = new Map();
  for (const zone of zones) {
    for (const outcode of zone.outcodes) {
      if (seen.has(outcode) && seen.get(outcode) !== zone.name) errors.push(`${outcode} is in both ${seen.get(outcode)} and ${zone.name}.`);
      seen.set(outcode, zone.name);
    }
  }
  return { settings: { ...structuredClone(current), deliveryZones: zones }, errors };
}

export function parseMessagesForm(form, current) {
  const errors = [];
  const settings = structuredClone(current);
  const greeting = String(form.get("greeting") ?? "").trim();
  const neverSay = String(form.get("neverSay") ?? "").trim();
  if (greeting.length > 300) errors.push("The greeting can be up to 300 characters.");
  if (neverSay.length > 1000) errors.push("“Never say” can be up to 1,000 characters.");
  settings.greeting = greeting || null;
  settings.neverSay = neverSay || null;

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

export function parseAlertsForm(form, current) {
  const errors = [];
  const settings = structuredClone(current);
  const phoneText = String(form.get("floristAlertPhone") ?? "").trim();
  if (phoneText) {
    const phone = normalisePhone(phoneText);
    if (!/^\d{10,15}$/.test(phone) || (phone.startsWith("44") && phone.length !== 12)) {
      errors.push("Enter your mobile number, e.g. 07700 900999.");
    }
    settings.floristAlertPhone = phone;
  } else {
    delete settings.floristAlertPhone;
  }
  const hours = Number(String(form.get("quietHoursAfterReply") ?? "").trim());
  if (!Number.isInteger(hours) || hours < 1 || hours > 72) errors.push("Quiet time after a reply: enter a whole number of hours from 1 to 72.");
  settings.quietHoursAfterReply = hours;
  return { settings, errors };
}

// --- The page ---

function aboutSection(s) {
  const replyOptions = [...new Set([...REPLY_TIMES, s.usualReplyTime].filter(Boolean))]
    .map((t) => `<option ${t === s.usualReplyTime ? "selected" : ""}>${esc(t)}</option>`)
    .join("");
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
        <label for="town">Town</label>
        <input id="town" name="town" type="text" value="${esc(s.town)}" maxlength="40" required>
      </div>
      <div>
        <label for="collectionAddress">Address (for collections)</label>
        <input id="collectionAddress" name="collectionAddress" type="text" value="${esc(s.collectionAddress)}" maxlength="120" required>
        <label for="usualReplyTime">We usually reply</label>
        <select id="usualReplyTime" name="usualReplyTime">${replyOptions}</select>
      </div>
    </div>
    <label>Opening hours</label>
    <div class="hours">${hoursRows}</div>
    <p class="muted">Delivery days follow the days you're open.</p>`;
}

function deliverySection(s) {
  const zones = s.deliveryZones ?? [];
  const rows = Array.from({ length: Math.min(MAX_ZONES, Math.max(zones.length + 1, 2)) }, (_, i) => zones[i] ?? {});
  return `<p class="muted">The assistant checks a customer's postcode against these areas, then tells them the
      charge and the next delivery day. Leave a row empty to remove it.</p>
    <div class="zones">${rows
      .map(
        (z, i) => `<fieldset class="zone"><legend>Area ${i + 1}</legend>
        <label for="zone_name_${i}">Name</label>
        <input id="zone_name_${i}" name="zone_name_${i}" type="text" maxlength="40" value="${esc(z.name ?? "")}" placeholder="e.g. Horsham">
        <label for="zone_outcodes_${i}">Postcode areas</label>
        <input id="zone_outcodes_${i}" name="zone_outcodes_${i}" type="text" value="${esc((z.outcodes ?? []).join(", "))}" placeholder="e.g. RH12, RH13" autocapitalize="characters">
        <div class="grid">
          <div><label for="zone_charge_${i}">Charge (£)</label>
            <input id="zone_charge_${i}" name="zone_charge_${i}" type="text" inputmode="decimal" value="${z.charge === undefined ? "" : esc(Number(z.charge).toFixed(2))}" placeholder="5.00"></div>
          <div><label for="zone_cutoff_${i}">Same-day if ordered by</label>
            <input id="zone_cutoff_${i}" name="zone_cutoff_${i}" type="time" value="${esc(z.sameDayCutoff ?? "")}"></div>
        </div>
        <p class="muted">Leave the time empty if there's no same-day delivery to this area.</p>
      </fieldset>`
      )
      .join("")}</div>`;
}

function messagesSection(s) {
  return `<label for="greeting">Greeting</label>
    <textarea id="greeting" name="greeting" rows="2" maxlength="300" placeholder="Hi {name}! Thanks for messaging ${esc(s.shopName)}.">${esc(s.greeting ?? "")}</textarea>
    <p class="muted">The first thing customers see. {name} becomes their name. The assistant still adds whether you're
      open and when you'll reply. Leave empty for the standard greeting.</p>
    <label for="neverSay">What the assistant must never say</label>
    <textarea id="neverSay" name="neverSay" rows="3" maxlength="1000" placeholder="e.g. Never promise a particular design. Never approve pictures made by AI.">${esc(s.neverSay ?? "")}</textarea>
    <p class="muted">Today's replies use fixed wording, so this is kept for when the assistant writes its own replies.</p>
    <label for="quickReplies">Quick replies for the inbox (one per line)</label>
    <textarea id="quickReplies" name="quickReplies" rows="5">${esc((s.quickReplies ?? []).join("\n"))}</textarea>`;
}

function alertsSection(s) {
  return `<label for="floristAlertPhone">Your own mobile, for new-enquiry alerts</label>
    <input id="floristAlertPhone" name="floristAlertPhone" type="tel" autocomplete="tel" value="${esc(s.floristAlertPhone ? `+${s.floristAlertPhone}` : "")}" placeholder="07700 900999">
    <p class="muted">Not the shop's WhatsApp number. Leave empty to use only the inbox.</p>
    <label for="quietHoursAfterReply">After you reply in a chat, the assistant stays quiet for (hours)</label>
    <input id="quietHoursAfterReply" name="quietHoursAfterReply" type="text" inputmode="numeric" value="${esc(s.quietHoursAfterReply ?? 12)}">
    <p class="muted">So it never talks over you. (Coming soon: for now it pauses for 24 hours after any reply from the shop, whether from the inbox, the WhatsApp Business app or a phone alert.)</p>`;
}

const TITLES = {
  about: "About the shop and opening hours",
  delivery: "Delivery areas",
  messages: "What the assistant says",
  alerts: "Alerts and quiet time",
};

// errors and formValues belong to `section` (the one just submitted), so its typing isn't lost.
export function renderDetails({ settings, section = null, errors = [], formValues = null, notice = null, waiting = 0, account = null, complete = false }) {
  const values = (name) => (name === section && formValues ? formValues : settings);
  const builders = { about: aboutSection, delivery: deliverySection, messages: messagesSection, alerts: alertsSection };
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
    : `<div class="notice ok">Add your town, address and at least one delivery area, and the assistant is ready to answer
        customers. Each section saves on its own, so you can come back to the rest later.</div>`;

  return page(
    `Shop details – ${settings.shopName} – ${PRODUCT}`,
    `${adminHeader({ shopName: settings.shopName, active: "details", waiting, account })}
    <main class="wrap" style="max-width:820px">
      <h1>Shop details</h1>
      ${intro}
      ${cards}
    </main>
    ${footer()}`
  );
}
