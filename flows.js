// Enquiry labels and summaries for the florist, and reading WhatsApp forms (Flows) sent before Flows
// were removed on 25 Nov 2026 (each shop's own questions are asked in the chat instead, questions.js).
// - parseFlowCompletion(): reads the answers if a customer submits a form sent before then
// - enquiryLabel() / describeEnquiry() / shortSummary(): turn an enquiry into text for the florist

// The old forms' dropdown choices, to read their answers.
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

// An enquiry's name for the florist: the enquiry type's title as it was when the enquiry started (the
// shop's own types, enquiry-types.js), else Stem Chat's name for it.
export function enquiryLabel(type, details = {}) {
  if (details?.title) return details.title;
  return TYPE_LABELS[type] ?? (type ? type.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase()) : "New enquiry");
}

// The answers of an enquiry asked in the chat (questions.js), as [label, answer] in the order asked.
function answered(details) {
  const answers = details.answers ?? {};
  return details.questions.filter((q) => answers[q.id]).map((q) => [q.label, answers[q.id]]);
}

// Lines like "Date: Monday 14 June 2027" for every answered question (or field, for older enquiries).
export function describeEnquiry(details = {}) {
  if (Array.isArray(details?.questions)) {
    return [...answered(details), ...(details.message ? [["Their message", details.message]] : [])].map(([label, value]) => `${label}: ${value}`);
  }
  return Object.entries(details ?? {})
    .filter(([key, value]) => value && key !== "title" && key !== "postId")
    .map(([key, value]) => `${FIELD_LABELS[key] ?? key}: ${value}`);
}

// A short one-line summary, used in template alerts and lists (max ~60 characters).
export function shortSummary(type, details = {}) {
  let text;
  if (Array.isArray(details?.questions)) text = answered(details).slice(0, 2).map(([, value]) => value).join(", ") || details.message || "";
  else if (type === "wedding") text = [details.date, details.venue].filter(Boolean).join(", ");
  else if (type === "funeral") text = [details.tribute, details.date].filter(Boolean).join(", ");
  else text = details?.lastMessage ?? "";
  text = text || enquiryLabel(type, details);
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}
