// Each shop's enquiry types (the Enquiry questions PRD): the options in its chat menu, in menu order,
// set on the Enquiries tab (enquiries-page.js). Until a shop changes them, it has Stem Chat's: wedding
// and funeral, then the three built-in ones (delivery, opening hours, talk to the florist). They're kept
// in the shop's settings as enquiryTypes. Most ask a few questions in the chat (questions.js):
//   { id, menuTitle, menuDescription, keywords: [..], intro, thanks, questions: [
//       { id, label, ask, kind: "text" | "choice", options: [..], required, skipLabel } ] }
// thanks may include {name} (the customer's first name) and {when} (when the team will reply).
// A built-in type does a job of its own instead of asking questions (conversation.js), named by its
// action. Its words can be changed, it can be moved or removed, and put back:
//   { id, action: "delivery" | "hours" | "florist", menuTitle, menuDescription, keywords: [..],
//     reply, replyClosed, mapButton (opening hours only) }
// Only what the shop changed needs saving: the rest comes from BUILT_IN_TYPES. reply and replyClosed
// (when the shop's closed; empty means the same as reply) may include {name}, {when}, {hours} and
// {address}. mapButton: opening hours' reply has an "Open in Google Maps" button (see mapLink).

import { findPostcodeInText } from "./postcode.js";
import { fillName } from "./hours.js";

export const LIMITS = {
  types: 10, // WhatsApp's list rows: the whole menu
  questions: 8,
  menuTitle: 24, // WhatsApp's list rows
  menuDescription: 72,
  keywords: 20,
  keyword: 30,
  message: 500,
  reply: 2000, // a built-in type's reply (delivery information can be long)
  ask: 300,
  label: 30,
  options: 10, // WhatsApp's list rows
  option: 20, // Instagram's quick replies (WhatsApp's buttons too)
  skipLabel: 20,
};

// Words and ids the chat keeps for itself: a new type can't use these ids, and no type's keywords can
// clash with these words (the menu, and the "made to order" reply about bouquets and prices).
export const FIXED_IDS = new Set(["menu", "delivery", "products", "hours", "florist", "general", "skip"]);
export const FIXED_INTENTS = [
  ["menu", /^(menu|options|help|start|main menu)$/],
  ["products", /\b(bouquet|bouquets|prices|price list|how much|what do you sell|range)\b/],
];
const FIXED_NAMES = { menu: "show the menu", products: "the reply about bouquets and prices" };

// The built-in types: what each does, and Stem Chat's words for it. Their keywords are the words the
// menu always answered to (30 Nov 2026).
export const BUILT_IN_TYPES = [
  {
    id: "delivery",
    action: "delivery",
    does: "Sends your delivery information.",
    menuTitle: "Delivery question",
    menuDescription: "Delivery times, charges and areas",
    keywords: ["deliver", "delivers", "delivery", "deliveries", "delivering", "delivered"],
    reply: "Flower Delivery Service\n\nSame Day Delivery\nOrder by 1pm for same-day delivery. Orders placed after 1pm may arrive the next working day, so please call us to check.\n\nDelivery Times\nWe deliver Monday to Saturday, 9am–4pm. We don't deliver on Sundays or Bank Holidays. Orders for those days will arrive the next working day.\n\nDelivery Charges\n\nNext day: £7–£8 (depending on area)\nSame day: £8–£9 (depending on area)\nMorning delivery (9am–12pm): select at checkout. We can only guarantee it for orders placed the day before or by 9.30am on the day.\n\nClick and Collect\nOrder online and collect from our shop. Please tell us if you'll collect in the morning or the afternoon.\n\nDelivery Areas\nCharlwood, Colgate, Copthorne, Crawley, Crawley Down, Faygate, Forge Wood, Horley, Horsham, Kilnwood Vale, Roffey, Rusper, Turners Hill and Worth.\n\nPlease note: We can't guarantee delivery to Gatwick Airport, so please call us to check.",
    replyClosed: "",
  },
  {
    id: "hours",
    action: "hours",
    does: "Sends your opening hours and address.",
    menuTitle: "Opening hours",
    menuDescription: "When we're open and where to find us",
    keywords: ["open", "opening", "hours", "close", "closing", "what time", "address", "where are you", "located", "location", "find you", "directions", "parking"],
    reply: "Our opening hours:\n{hours}\n\nWe're open now.\n\nYou'll find us at:\n{address}",
    replyClosed: "Our opening hours:\n{hours}\n\nWe're closed right now and will reply {when}.\n\nYou'll find us at:\n{address}",
    mapButton: true,
  },
  {
    id: "florist",
    action: "florist",
    does: "Lets the customer type a message for you, and passes the chat to you.",
    menuTitle: "Talk to the florist",
    menuDescription: "Send a message to the team",
    keywords: ["real person", "human", "someone", "speak to", "talk to", "call me", "ring me"],
    reply: "No problem, I've let the team know. Just type your message here and one of us will reply {when}.",
    replyClosed: "No problem, I've let the team know. We're closed right now, so we'll reply {when}. Just type your message here.",
  },
];
const BUILT_IN_FIELDS = ["menuTitle", "menuDescription", "keywords", "reply", "replyClosed", "mapButton"];

// A type as it's saved: for a built-in one, only what the shop changed, so the rest follows Stem Chat's
// words, even when they change (as when the map link was added).
export function typeToSave(type) {
  const { does, ...saved } = type;
  const original = BUILT_IN_TYPES.find((t) => t.action === type.action);
  if (!original) return saved;
  for (const field of BUILT_IN_FIELDS) if (JSON.stringify(saved[field]) === JSON.stringify(original[field])) delete saved[field];
  return saved;
}

export const builtInType = (action) => structuredClone(BUILT_IN_TYPES.find((t) => t.action === action) ?? null);

// A saved built-in type, filled in from Stem Chat's for anything not saved.
function withBuiltIn(type) {
  const original = BUILT_IN_TYPES.find((t) => t.action === type?.action);
  if (!original) return type;
  const filled = { ...original, ...type, does: original.does };
  for (const field of BUILT_IN_FIELDS) if (type[field] === undefined || type[field] === null) filled[field] = original[field];
  return filled;
}

// The button under opening hours' reply, and where it goes: Google Maps, searching for the shop's
// address, or null. Only when the address has a full UK postcode: without one, Maps may well find the
// wrong place, so there's no button. (Messages are plain text, so the address itself can't be a link.)
export const MAP_BUTTON = "Open in Google Maps"; // up to 20 characters, for Instagram and WhatsApp
export function mapLink(address) {
  if (!findPostcodeInText(address)) return null;
  // An address on several lines is searched as one line, with commas.
  const oneLine = String(address).split(/\r?\n/).map((l) => l.trim().replace(/,$/, "")).filter(Boolean).join(", ");
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(oneLine)}`;
}

// A built-in type's reply, open or closed, with its placeholders filled in. {map link} was briefly a
// placeholder (30 Nov 2026), before the button: it's dropped, leaving no gap.
export function builtInReply(type, { open, name, when, hours, address }) {
  const text = (!open && type.replyClosed?.trim()) || type.reply || "";
  return fillName(text, name)
    .replaceAll("{when}", when)
    .replaceAll("{hours}", hours)
    .replaceAll("{address}", address ?? "")
    .replaceAll("{map link}", "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export const DEFAULT_ENQUIRY_TYPES = [
  {
    id: "wedding",
    menuTitle: "Wedding or event",
    menuDescription: "Flowers for your big day or a special event",
    keywords: ["wedding", "weddings", "bride", "bridal", "engaged", "event", "events"],
    intro: "Congratulations! We'd love to help with your flowers. A few quick questions, so the team has what they need.",
    thanks: "Thank you, {name}! We've got your details. If you have any inspiration photos, send them here. One of the team will be in touch {when}.",
    questions: [
      { id: "occasion", label: "Event", ask: "What's the occasion?", kind: "choice", options: ["Wedding", "Engagement or party", "Corporate event", "Something else"], required: false },
      { id: "date", label: "Date", ask: "What's the date? For example: Saturday 14 June 2027", kind: "text", required: false, skipLabel: "Not sure yet" },
      { id: "venue", label: "Venue", ask: "Where's the venue?", kind: "text", required: false, skipLabel: "Not decided yet" },
      { id: "budget", label: "Budget", ask: "Roughly what's your budget for flowers?", kind: "choice", options: ["Under £500", "£500 to £1,000", "£1,000 to £2,000", "Over £2,000", "Not sure yet"], required: false },
      { id: "ideas", label: "Ideas", ask: "Any colours, flowers or ideas you love? You can send inspiration photos too.", kind: "text", required: false, skipLabel: "Nothing yet" },
    ],
  },
  {
    id: "funeral",
    menuTitle: "Funeral flowers",
    menuDescription: "Tributes and sympathy flowers",
    keywords: ["funeral", "sympathy", "wreath", "condolence", "passed away", "tribute"],
    intro: "We're so sorry for your loss. We'll take care of everything for you. A few quick questions, so the team has what they need. Skip any you're not sure of.",
    thanks: "Thank you, {name}. We've got everything we need for now, and one of the team will be in touch {when}. If there's anything else, just send it here.",
    questions: [
      { id: "date", label: "Date", ask: "When is the funeral?", kind: "text", required: false, skipLabel: "Not sure yet" },
      { id: "director", label: "Funeral director", ask: "Which funeral director is looking after things?", kind: "text", required: false, skipLabel: "Not sure yet" },
      {
        id: "tribute", label: "Tribute", ask: "What kind of tribute did you have in mind?", kind: "choice",
        options: ["Wreath", "Spray", "Posy", "Heart", "Letters or name", "Coffin spray", "Flowers for the home", "Not sure yet"], required: false,
      },
      { id: "budget", label: "Budget", ask: "Roughly what's your budget?", kind: "choice", options: ["Under £50", "£50 to £100", "£100 to £200", "Over £200", "Not sure yet"], required: false },
      { id: "card", label: "Card message", ask: "Would you like a message on the card? Type it here, or tap Later and the team will ask.", kind: "text", required: false, skipLabel: "Later" },
    ],
  },
  ...BUILT_IN_TYPES,
];

// The shop's enquiry types, in menu order: its own, or Stem Chat's. A copy, so callers can't change
// the settings.
export function enquiryTypesFor(settings = {}) {
  const types = Array.isArray(settings?.enquiryTypes) ? settings.enquiryTypes : DEFAULT_ENQUIRY_TYPES;
  return structuredClone(types.map(withBuiltIn));
}

export const findEnquiryType = (settings, id) => enquiryTypesFor(settings).find((t) => t.id === id) ?? null;

export const defaultEnquiryType = (id) => structuredClone(DEFAULT_ENQUIRY_TYPES.find((t) => t.id === id) ?? null);

const normalise = (text) => String(text ?? "").toLowerCase().replace(/[’']/g, "").replace(/\s+/g, " ").trim();
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Which enquiry type a typed message starts, by its keywords (whole words), or null. Asking for a person
// (the florist type's words) comes first, wherever it is in the menu.
export function matchEnquiryType(text, settings) {
  const lower = normalise(text);
  if (!lower) return null;
  const types = enquiryTypesFor(settings);
  for (const type of [...types.filter((t) => t.action === "florist"), ...types.filter((t) => t.action !== "florist")]) {
    for (const keyword of type.keywords ?? []) {
      const k = normalise(keyword);
      if (k && new RegExp(`(^|[^a-z0-9])${escape(k)}($|[^a-z0-9])`).test(lower)) return type.id;
    }
  }
  return null;
}

// Which of the menu's own options a word or phrase means, or null.
export function fixedIntent(text) {
  const lower = normalise(text);
  return FIXED_INTENTS.find(([, pattern]) => pattern.test(lower))?.[0] ?? null;
}

const slug = (text) => normalise(text).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "enquiry";

// A new type's id, from its title: unique, and never one of the menu's own.
export function newTypeId(title, taken = []) {
  const base = slug(title);
  let id = base;
  for (let n = 2; FIXED_IDS.has(id) || taken.includes(id); n++) id = `${base}-${n}`;
  return id;
}

// Checks a whole list of types before it's saved. Returns plain-English problems (empty if fine).
export function checkEnquiryTypes(types) {
  const errors = [];
  if (types.length > LIMITS.types) errors.push(`Your menu can hold up to ${LIMITS.types} options.`);
  const keywordOwner = new Map();
  const titleOwner = new Map();
  for (const [i, type] of types.entries()) {
    const name = type.menuTitle?.trim() || `Enquiry type ${i + 1}`;
    const title = normalise(type.menuTitle);
    if (title && titleOwner.has(title)) errors.push(`${name}: "${type.menuTitle.trim()}" is already in your menu. Choose another title.`);
    titleOwner.set(title, name);
    const too = (what, max, value) => value && value.length > max && errors.push(`${name}: ${what} can be up to ${max} characters.`);
    if (!type.menuTitle?.trim()) errors.push(`${name}: give it a menu title, e.g. "Wedding or event".`);
    too("the menu title", LIMITS.menuTitle, type.menuTitle);
    too("the menu description", LIMITS.menuDescription, type.menuDescription);
    too("the opening message", LIMITS.message, type.intro);
    too("the thank-you message", LIMITS.message, type.thanks);
    if ((type.keywords ?? []).length > LIMITS.keywords) errors.push(`${name}: up to ${LIMITS.keywords} keywords.`);
    for (const keyword of type.keywords ?? []) {
      const k = normalise(keyword);
      if (k.length > LIMITS.keyword) errors.push(`${name}: the keyword "${keyword}" is too long (up to ${LIMITS.keyword} characters).`);
      const fixed = fixedIntent(k);
      if (fixed) errors.push(`${name}: "${keyword}" is kept to ${FIXED_NAMES[fixed]}. Choose another word.`);
      if (keywordOwner.has(k) && keywordOwner.get(k) !== name) errors.push(`${name}: "${keyword}" is already a keyword for ${keywordOwner.get(k)}.`);
      keywordOwner.set(k, name);
    }
    if (type.action) {
      too("the reply", LIMITS.reply, type.reply);
      too("the reply when you're closed", LIMITS.reply, type.replyClosed);
      if (!type.reply?.trim()) errors.push(`${name}: add the reply.`);
      continue;
    }
    if (!type.thanks?.trim()) errors.push(`${name}: add a thank-you message.`);
    const questions = type.questions ?? [];
    if (questions.length === 0) errors.push(`${name}: add at least one question.`);
    if (questions.length > LIMITS.questions) errors.push(`${name}: up to ${LIMITS.questions} questions.`);
    for (const [j, q] of questions.entries()) {
      const where = `${name}, question ${j + 1}`;
      if (!q.ask?.trim()) errors.push(`${where}: type the question.`);
      if (q.ask?.length > LIMITS.ask) errors.push(`${where}: the question can be up to ${LIMITS.ask} characters.`);
      if (!q.label?.trim()) errors.push(`${where}: give the answer a short label for your inbox, e.g. "Venue".`);
      if (q.label?.length > LIMITS.label) errors.push(`${where}: the label can be up to ${LIMITS.label} characters.`);
      if (!q.required && q.skipLabel?.length > LIMITS.skipLabel) errors.push(`${where}: the skip button can be up to ${LIMITS.skipLabel} characters.`);
      if (q.kind === "choice") {
        const options = q.options ?? [];
        if (options.length < 2) errors.push(`${where}: give at least 2 options to tap.`);
        if (options.length > LIMITS.options) errors.push(`${where}: up to ${LIMITS.options} options.`);
        const long = options.filter((o) => o.length > LIMITS.option);
        if (long.length) errors.push(`${where}: options can be up to ${LIMITS.option} characters (${long.map((o) => `"${o}"`).join(", ")}).`);
        if (new Set(options.map(normalise)).size !== options.length) errors.push(`${where}: each option must be different.`);
      }
    }
  }
  return errors;
}
