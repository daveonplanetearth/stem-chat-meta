// WhatsApp Flows (in-chat forms) for wedding and funeral enquiries.
// - weddingFlowJson() / funeralFlowJson(): the Flow JSON to create in WhatsApp Manager
//   (or with `npm run setup -- flows`, which uploads it for you)
// - flowMessage(): the interactive message that opens a Flow in the customer's chat
// - parseFlowCompletion(): reads the answers when the customer submits the form
// - describeEnquiry() / shortSummary(): turn the answers into text for the florist

// If WhatsApp Manager rejects this version, change it to the latest version its Flow builder shows.
export const FLOW_JSON_VERSION = "6.3";

export const SCREENS = {
  wedding: "WEDDING_ENQUIRY",
  funeral: "FUNERAL_ENQUIRY",
};

// Dropdown choices. Titles are what the customer sees (max 30 characters).
export const OPTIONS = {
  event_type: [
    { id: "wedding", title: "Wedding" },
    { id: "party", title: "Engagement or party" },
    { id: "corporate", title: "Corporate event" },
    { id: "other", title: "Something else" },
  ],
  guests: [
    { id: "under_50", title: "Under 50" },
    { id: "50_100", title: "50 to 100" },
    { id: "100_150", title: "100 to 150" },
    { id: "over_150", title: "Over 150" },
  ],
  wedding_budget: [
    { id: "under_500", title: "Under £500" },
    { id: "500_1000", title: "£500 to £1,000" },
    { id: "1000_2000", title: "£1,000 to £2,000" },
    { id: "over_2000", title: "Over £2,000" },
    { id: "unsure", title: "Not sure yet" },
  ],
  tribute: [
    { id: "wreath", title: "Wreath" },
    { id: "spray", title: "Spray" },
    { id: "posy", title: "Posy" },
    { id: "heart", title: "Heart" },
    { id: "letters", title: "Letters or name" },
    { id: "coffin_spray", title: "Coffin spray" },
    { id: "home", title: "Sympathy flowers for home" },
    { id: "unsure", title: "Not sure, please advise" },
  ],
  funeral_budget: [
    { id: "under_50", title: "Under £50" },
    { id: "50_100", title: "£50 to £100" },
    { id: "100_200", title: "£100 to £200" },
    { id: "over_200", title: "Over £200" },
    { id: "unsure", title: "Not sure yet" },
  ],
};

export function weddingFlowJson() {
  return {
    version: FLOW_JSON_VERSION,
    screens: [
      {
        id: SCREENS.wedding,
        title: "Wedding & event flowers",
        terminal: true,
        success: true,
        layout: {
          type: "SingleColumnLayout",
          children: [
            {
              type: "TextBody",
              text: "Tell us a little about your day and we'll be in touch with ideas and prices.",
            },
            { type: "Dropdown", name: "event_type", label: "Type of event", required: true, "data-source": OPTIONS.event_type },
            { type: "DatePicker", name: "event_date", label: "Date of the event", required: true },
            {
              type: "TextInput",
              name: "venue",
              label: "Venue",
              "input-type": "text",
              required: true,
              "helper-text": "For example: Leonardslee, Horsham",
            },
            { type: "Dropdown", name: "guests", label: "Number of guests", required: false, "data-source": OPTIONS.guests },
            { type: "Dropdown", name: "budget", label: "Budget for flowers", required: true, "data-source": OPTIONS.wedding_budget },
            {
              type: "TextArea",
              name: "ideas",
              label: "Colours or ideas",
              required: false,
              "helper-text": "Colours, favourite flowers, or the style you like",
            },
            {
              type: "Footer",
              label: "Send enquiry",
              "on-click-action": {
                name: "complete",
                payload: {
                  enquiry_type: "wedding",
                  event_type: "${form.event_type}",
                  event_date: "${form.event_date}",
                  venue: "${form.venue}",
                  guests: "${form.guests}",
                  budget: "${form.budget}",
                  ideas: "${form.ideas}",
                },
              },
            },
          ],
        },
      },
    ],
  };
}

export function funeralFlowJson() {
  return {
    version: FLOW_JSON_VERSION,
    screens: [
      {
        id: SCREENS.funeral,
        title: "Funeral flowers",
        terminal: true,
        success: true,
        layout: {
          type: "SingleColumnLayout",
          children: [
            {
              type: "TextBody",
              text: "We're so sorry for your loss. Share what you can, and we'll take care of the rest.",
            },
            { type: "DatePicker", name: "funeral_date", label: "Date of the funeral", required: true },
            {
              type: "TextInput",
              name: "funeral_director",
              label: "Funeral director",
              "input-type": "text",
              required: true,
              "helper-text": "So we know where to deliver",
            },
            { type: "Dropdown", name: "tribute", label: "Type of tribute", required: true, "data-source": OPTIONS.tribute },
            { type: "Dropdown", name: "budget", label: "Budget", required: true, "data-source": OPTIONS.funeral_budget },
            { type: "TextInput", name: "in_memory_of", label: "In memory of", "input-type": "text", required: false },
            { type: "TextArea", name: "card_message", label: "Message for card", required: false },
            {
              type: "Footer",
              label: "Send details",
              "on-click-action": {
                name: "complete",
                payload: {
                  enquiry_type: "funeral",
                  funeral_date: "${form.funeral_date}",
                  funeral_director: "${form.funeral_director}",
                  tribute: "${form.tribute}",
                  budget: "${form.budget}",
                  in_memory_of: "${form.in_memory_of}",
                  card_message: "${form.card_message}",
                },
              },
            },
          ],
        },
      },
    ],
  };
}

// The interactive message that shows a "Start enquiry" button which opens the Flow.
export function flowMessage({ type, flowId, mode, waId, now = new Date() }) {
  const intro = {
    wedding: "Congratulations! Tap below to tell us about your wedding or event. It only takes a minute.",
    funeral: "We're so sorry for your loss. Tap below to share the details, and we'll take care of everything for you.",
  };
  return {
    kind: "flow",
    body: intro[type],
    cta: type === "wedding" ? "Start enquiry" : "Share details",
    flowId,
    screen: SCREENS[type],
    token: `${type}:${waId}:${now.getTime()}`,
    mode: mode === "published" ? "published" : "draft",
  };
}

function labelFor(list, id) {
  return OPTIONS[list].find((o) => o.id === id)?.title ?? id;
}

// Dates arrive as "2027-06-14" (newer Flow versions) or as a timestamp in milliseconds.
export function formatDate(value) {
  if (!value) return null;
  let date;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [y, m, d] = value.split("-").map(Number);
    date = new Date(Date.UTC(y, m - 1, d));
  } else if (/^\d+$/.test(String(value))) {
    date = new Date(Number(value));
  } else {
    return String(value);
  }
  // Built from parts so it reads "Monday 14 June 2027" on every Node version.
  const parts = new Intl.DateTimeFormat("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return `${get("weekday")} ${get("day")} ${get("month")} ${get("year")}`;
}

function blankToNull(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text === "" || text.startsWith("${") ? null : text;
}

// Reads a submitted Flow. Returns { type, details } or null if it isn't a Flow reply.
export function parseFlowCompletion(message) {
  const reply = message.interactive?.nfm_reply;
  if (message.type !== "interactive" || !reply?.response_json) return null;

  let data;
  try {
    data = JSON.parse(reply.response_json);
  } catch {
    return null;
  }

  const type = data.enquiry_type ?? String(data.flow_token ?? "").split(":")[0];
  if (type === "wedding") {
    return {
      type,
      details: {
        eventType: blankToNull(data.event_type) && labelFor("event_type", data.event_type),
        date: formatDate(blankToNull(data.event_date)),
        venue: blankToNull(data.venue),
        guests: blankToNull(data.guests) && labelFor("guests", data.guests),
        budget: blankToNull(data.budget) && labelFor("wedding_budget", data.budget),
        ideas: blankToNull(data.ideas),
      },
    };
  }
  if (type === "funeral") {
    return {
      type,
      details: {
        date: formatDate(blankToNull(data.funeral_date)),
        funeralDirector: blankToNull(data.funeral_director),
        tribute: blankToNull(data.tribute) && labelFor("tribute", data.tribute),
        budget: blankToNull(data.budget) && labelFor("funeral_budget", data.budget),
        inMemoryOf: blankToNull(data.in_memory_of),
        cardMessage: blankToNull(data.card_message),
      },
    };
  }
  return null;
}

export const TYPE_LABELS = {
  wedding: "Wedding enquiry",
  funeral: "Funeral flowers",
  florist: "Wants to talk to the florist",
  general: "Message",
};

const FIELD_LABELS = {
  eventType: "Event",
  date: "Date",
  venue: "Venue",
  guests: "Guests",
  budget: "Budget",
  ideas: "Ideas",
  funeralDirector: "Funeral director",
  tribute: "Tribute",
  inMemoryOf: "In memory of",
  cardMessage: "Card message",
  message: "Their message",
};

// Lines like "Date: Monday 14 June 2027" for every answered field.
export function describeEnquiry(details = {}) {
  return Object.entries(details)
    .filter(([, value]) => value)
    .map(([key, value]) => `${FIELD_LABELS[key] ?? key}: ${value}`);
}

// A short one-line summary, used in template alerts and lists (max ~60 characters).
export function shortSummary(type, details = {}) {
  let text;
  if (type === "wedding") text = [details.date, details.venue].filter(Boolean).join(", ");
  else if (type === "funeral") text = [details.tribute, details.date].filter(Boolean).join(", ");
  else text = details.lastMessage ?? "";
  text = text || TYPE_LABELS[type] || "New enquiry";
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}
