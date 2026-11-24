// The Shop details page at /admin/details (W2): everything the assistant needs to know about the
// shop, in sections that each save on their own, so an owner can fill it in a bit at a time.
//   about     name, town, address, reply time and opening hours (parseSettingsForm in admin.js)
//   delivery  delivery areas: postcode areas, charge and same-day cut-off per area
//   messages  greeting, what the assistant must never say, and the inbox's quick replies
//   bouquets  the bouquets the assistant offers: name, price, description, and a photo and web page for
//             Instagram's product cards (instagram.js)
//   alerts    how long the assistant stays quiet after a reply (the florist's own alert mobile was
//             taken off the form; a number already saved still gets alerts, see florist.js)

import { features } from "./features.js";
import { adminHeader, esc, footer, page, PRODUCT } from "./layout.js";

export const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
export const REPLY_TIMES = ["within 15 minutes", "within 30 minutes", "within an hour", "within 2 hours", "the same day"];
export const SECTIONS = ["about", "delivery", "messages", "bouquets", "alerts"];
const MAX_ZONES = 8;
// Instagram shows up to 10 cards in a carousel.
export const MAX_BOUQUETS = 10;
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

// A link the florist pastes: must be a full https address.
function webLink(text) {
  if (!text) return { value: null };
  try {
    const url = new URL(text);
    if (url.protocol !== "https:" || text.length > 500) return { error: true };
    return { value: url.toString() };
  } catch {
    return { error: true };
  }
}

const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "bouquet";

export function parseBouquetsForm(form, current) {
  const errors = [];
  const products = [];
  for (let i = 0; i < MAX_BOUQUETS; i++) {
    const field = (name) => String(form.get(`bouquet_${name}_${i}`) ?? "").trim();
    const name = field("name");
    const priceText = field("price").replace(/^£/, "");
    const description = field("description");
    const imageText = field("image");
    const urlText = field("url");
    if (!name && !priceText && !description && !imageText && !urlText) continue;

    const label = name || `Bouquet ${products.length + 1}`;
    const price = Number(priceText);
    if (!name) errors.push(`${label}: give the bouquet a name.`);
    if (name.length > 60) errors.push(`${label}: the name can be up to 60 characters.`);
    if (priceText === "" || !Number.isFinite(price) || price < 0 || price > 10000) errors.push(`${label}: enter the price in pounds, e.g. 45 or 39.50.`);
    if (description.length > 200) errors.push(`${label}: the description can be up to 200 characters.`);
    const image = webLink(imageText);
    const url = webLink(urlText);
    if (image.error) errors.push(`${label}: the photo link must be a full web address starting https://`);
    if (url.error) errors.push(`${label}: the web page must be a full web address starting https://`);
    const existing = (current.products ?? []).find((p) => p.name === name);
    products.push({
      id: existing?.id ?? slug(name),
      name,
      price: Math.round(price * 100) / 100,
      description: description || null,
      image: image.value,
      url: url.value,
    });
  }
  return { settings: { ...structuredClone(current), products }, errors };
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

function bouquetsSection(s) {
  const products = s.products ?? [];
  const rows = Array.from({ length: Math.min(MAX_BOUQUETS, Math.max(products.length + 1, 2)) }, (_, i) => products[i] ?? {});
  return `<p class="muted">The assistant offers these when a customer asks about bouquets and prices. On Instagram each one is
      shown as a card with its photo and a <strong>View bouquet</strong> button that opens its web page. Leave a row empty to remove it.</p>
    <div class="zones">${rows
      .map(
        (p, i) => `<fieldset class="zone"><legend>Bouquet ${i + 1}</legend>
        <div class="grid">
          <div><label for="bouquet_name_${i}">Name</label>
            <input id="bouquet_name_${i}" name="bouquet_name_${i}" type="text" maxlength="60" value="${esc(p.name ?? "")}" placeholder="e.g. Spring Garden"></div>
          <div><label for="bouquet_price_${i}">Price (£)</label>
            <input id="bouquet_price_${i}" name="bouquet_price_${i}" type="text" inputmode="decimal" value="${p.price === undefined ? "" : esc(Number(p.price).toFixed(2))}" placeholder="45.00"></div>
        </div>
        <label for="bouquet_description_${i}">Description</label>
        <input id="bouquet_description_${i}" name="bouquet_description_${i}" type="text" maxlength="200" value="${esc(p.description ?? "")}" placeholder="e.g. Tulips and ranunculus, hand-tied">
        <label for="bouquet_image_${i}">Photo link</label>
        <input id="bouquet_image_${i}" name="bouquet_image_${i}" type="url" value="${esc(p.image ?? "")}" placeholder="https://yourshop.co.uk/photos/spring-garden.jpg">
        <label for="bouquet_url_${i}">Web page</label>
        <input id="bouquet_url_${i}" name="bouquet_url_${i}" type="url" value="${esc(p.url ?? "")}" placeholder="https://yourshop.co.uk/bouquets/spring-garden">
        <p class="muted">The photo link must open the picture itself (it usually ends .jpg or .png). Without a photo the bouquet is still listed in the chat.</p>
      </fieldset>`
      )
      .join("")}</div>`;
}

function alertsSection(s) {
  return `<label for="quietHoursAfterReply">After you reply in a chat, the assistant stays quiet for (hours)</label>
    <input id="quietHoursAfterReply" name="quietHoursAfterReply" type="text" inputmode="numeric" value="${esc(s.quietHoursAfterReply ?? 24)}">
    <p class="muted">So it never talks over you, whether you reply from the inbox${features.whatsapp ? ", the WhatsApp Business app, the Instagram app or a phone alert" : " or the Instagram app"}.</p>`;
}

const TITLES = {
  about: "About the shop and opening hours",
  delivery: "Delivery areas",
  messages: "What the assistant says",
  bouquets: "Bouquets",
  alerts: "Quiet time after you reply",
};

// errors and formValues belong to `section` (the one just submitted), so its typing isn't lost.
export function renderDetails({ settings, section = null, errors = [], formValues = null, notice = null, waiting = 0, account = null, complete = false }) {
  const values = (name) => (name === section && formValues ? formValues : settings);
  const builders = { about: aboutSection, delivery: deliverySection, messages: messagesSection, bouquets: bouquetsSection, alerts: alertsSection };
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
