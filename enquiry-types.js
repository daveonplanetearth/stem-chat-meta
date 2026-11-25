// Each shop's enquiry types (the Enquiry questions PRD): menu options like "Wedding or event" that start a
// few questions in the chat (questions.js). A shop sets up to 6 on the Enquiries tab (enquiries-page.js);
// until it does, it has Stem Chat's two, wedding and funeral, below. They're kept in the shop's settings
// as enquiryTypes:
//   { id, menuTitle, menuDescription, keywords: [..], intro, thanks, questions: [
//       { id, label, ask, kind: "text" | "choice", options: [..], required, skipLabel } ] }
// thanks may include {name} (the customer's first name) and {when} (when the team will reply).

export const LIMITS = {
  types: 6,
  questions: 8,
  menuTitle: 24, // WhatsApp's list rows
  menuDescription: 72,
  keywords: 10,
  keyword: 30,
  message: 500,
  ask: 300,
  label: 30,
  options: 10, // WhatsApp's list rows
  option: 20, // Instagram's quick replies (WhatsApp's buttons too)
  skipLabel: 20,
};

// The menu's own options and words: a type can't use these ids, and its keywords can't clash with them.
export const FIXED_IDS = new Set(["menu", "delivery", "products", "hours", "florist", "general", "skip"]);
export const FIXED_INTENTS = [
  ["menu", /^(menu|options|help|start|main menu)$/],
  ["florist", /\b(real person|human|someone|speak to|talk to|call me|ring me)\b/],
  ["delivery", /\bdeliver/],
  ["hours", /\b(open|opening|hours|close|closing|what time|address|where are you|located|location|find you|directions|parking)\b/],
  ["products", /\b(bouquet|bouquets|prices|price list|how much|what do you sell|range)\b/],
];
const FIXED_NAMES = { menu: "Main menu", florist: "Talk to the florist", delivery: "Delivery question", hours: "Opening hours", products: "Bouquets and prices" };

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
];

// The shop's enquiry types: its own, or Stem Chat's two. A copy, so callers can't change the settings.
export function enquiryTypesFor(settings = {}) {
  return structuredClone(Array.isArray(settings?.enquiryTypes) ? settings.enquiryTypes : DEFAULT_ENQUIRY_TYPES);
}

export const findEnquiryType = (settings, id) => enquiryTypesFor(settings).find((t) => t.id === id) ?? null;

export const defaultEnquiryType = (id) => structuredClone(DEFAULT_ENQUIRY_TYPES.find((t) => t.id === id) ?? null);

const normalise = (text) => String(text ?? "").toLowerCase().replace(/[’']/g, "").replace(/\s+/g, " ").trim();
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Which enquiry type a typed message starts, by its keywords (whole words), or null.
export function matchEnquiryType(text, settings) {
  const lower = normalise(text);
  if (!lower) return null;
  for (const type of enquiryTypesFor(settings)) {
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
  if (types.length > LIMITS.types) errors.push(`You can have up to ${LIMITS.types} enquiry types.`);
  const keywordOwner = new Map();
  for (const [i, type] of types.entries()) {
    const name = type.menuTitle?.trim() || `Enquiry type ${i + 1}`;
    const too = (what, max, value) => value && value.length > max && errors.push(`${name}: ${what} can be up to ${max} characters.`);
    if (!type.menuTitle?.trim()) errors.push(`${name}: give it a menu title, e.g. "Wedding or event".`);
    too("the menu title", LIMITS.menuTitle, type.menuTitle);
    too("the menu description", LIMITS.menuDescription, type.menuDescription);
    too("the opening message", LIMITS.message, type.intro);
    too("the thank-you message", LIMITS.message, type.thanks);
    if (!type.thanks?.trim()) errors.push(`${name}: add a thank-you message.`);
    if ((type.keywords ?? []).length > LIMITS.keywords) errors.push(`${name}: up to ${LIMITS.keywords} keywords.`);
    for (const keyword of type.keywords ?? []) {
      const k = normalise(keyword);
      if (k.length > LIMITS.keyword) errors.push(`${name}: the keyword "${keyword}" is too long (up to ${LIMITS.keyword} characters).`);
      const fixed = fixedIntent(k);
      if (fixed) errors.push(`${name}: "${keyword}" already means ${FIXED_NAMES[fixed]} in the menu. Choose another word.`);
      if (keywordOwner.has(k) && keywordOwner.get(k) !== name) errors.push(`${name}: "${keyword}" is already a keyword for ${keywordOwner.get(k)}.`);
      keywordOwner.set(k, name);
    }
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
