// Opening hours: is the shop open now, when does it next open, and how to describe it.

import { formatTime12, londonParts, toMinutes, weekdayAfter } from "./time.js";

const WEEK = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

// settings.openingHours looks like { "Tuesday": { "open": "08:30", "close": "17:30" }, "Monday": null, ... }
function hoursFor(settings, weekday) {
  return settings.openingHours?.[weekday] ?? null;
}

export function isOpenNow(settings, now = new Date()) {
  const { weekday, minutes } = londonParts(now);
  const today = hoursFor(settings, weekday);
  return Boolean(today) && minutes >= toMinutes(today.open) && minutes < toMinutes(today.close);
}

// Returns { when: "today" | "tomorrow" | "on Tuesday", time: "8:30am" }, or null if never open.
export function nextOpening(settings, now = new Date()) {
  const { weekday, minutes } = londonParts(now);
  const today = hoursFor(settings, weekday);

  if (today && minutes < toMinutes(today.open)) {
    return { when: "today", time: formatTime12(today.open) };
  }

  for (let offset = 1; offset <= 7; offset++) {
    const day = weekdayAfter(now, offset);
    const hours = hoursFor(settings, day);
    if (hours) {
      return { when: offset === 1 ? "tomorrow" : `on ${day}`, time: formatTime12(hours.open) };
    }
  }
  return null;
}

// When the team will reply while the shop's open. Shops used to choose a usual reply time ("within an
// hour"); that was taken off (30 Nov 2026), so the assistant no longer promises one.
export const OPEN_REPLY = "soon";

// When the team will reply: "soon" when open, "when we open on Tuesday at 8:30am" when closed.
export function replyWhen(settings, now = new Date()) {
  if (isOpenNow(settings, now)) return OPEN_REPLY;
  const next = nextOpening(settings, now);
  return next ? `when we open ${next.when} at ${next.time}` : "as soon as we can";
}

function joinNames(names) {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

// Groups days with the same hours:
// "Tuesday to Friday: 8:30am to 5:30pm\nSaturday: 8:30am to 5pm\nClosed: Monday and Sunday"
export function formatOpeningHours(settings) {
  const groups = [];
  const closed = [];

  for (const day of WEEK) {
    const hours = hoursFor(settings, day);
    if (!hours) {
      closed.push(day);
      continue;
    }
    const last = groups.at(-1);
    const sameAsLast =
      last && last.open === hours.open && last.close === hours.close && WEEK.indexOf(last.to) === WEEK.indexOf(day) - 1;
    if (sameAsLast) {
      last.to = day;
    } else {
      groups.push({ from: day, to: day, open: hours.open, close: hours.close });
    }
  }

  const lines = groups.map((g) => {
    const days = g.from === g.to ? g.from : `${g.from} to ${g.to}`;
    return `${days}: ${formatTime12(g.open)} to ${formatTime12(g.close)}`;
  });
  if (closed.length) lines.push(`Closed: ${joinNames(closed)}`);
  return lines.join("\n");
}

// The greeting sent with the menu at the start of a conversation, in three parts:
//   hello   the shop's own greeting from Shop details, or the standard one
//   status  whether the shop is open and when it will reply: the shop's own "when you're open" and
//           "when you're closed" words (settings.openLine, settings.closedLine), or the standard ones.
//           Left out when the shop turns it off (settings.showOpenStatus === false).
//   invite  what to do next
// The shop's words can use these, filled in when the greeting is sent:
export const PLACEHOLDERS = {
  name: "{name}", // the customer's name
  replyTime: "{reply time}", // "soon": kept for words saved while shops set a usual reply time
  nextOpening: "{next opening}", // when the shop next opens, e.g. "tomorrow at 8:30am"
};
// The Shop details preview (details.js) shows these parts, so it matches what customers get.
export const showsOpenStatus = (settings) => settings.showOpenStatus !== false;

// What the placeholders become for this customer, now.
export function placeholderValues(settings, name, now = new Date()) {
  const next = nextOpening(settings, now);
  return { name, replyTime: OPEN_REPLY, nextOpening: next ? `${next.when} at ${next.time}` : "next" };
}

// {name} becomes the customer's first name. When it isn't known (an Instagram account with no name set),
// the name is left out with the comma or space before it: "Thanks for your message, {name}!" →
// "Thanks for your message!", "Hi {name}!" → "Hi!", "{name}, thanks" → "Thanks".
export function fillName(text, name) {
  const t = String(text ?? "");
  if (name) return t.replaceAll("{name}", name);
  return t
    .replace(/(^|[.!?]\s+)\{name\}[,:]?\s*(\p{Ll})?/gu, (_, start, letter) => start + (letter ? letter.toUpperCase() : ""))
    .replace(/,?[ \t]*\{name\}/g, "");
}

export function fillPlaceholders(text, values) {
  return Object.entries(PLACEHOLDERS).reduce((t, [key, token]) => (key === "name" ? fillName(t, values.name) : t.replaceAll(token, values[key])), text);
}

// The standard status lines, for when the shop hasn't written its own.
export function standardStatus(settings, values, open) {
  if (open) return `One of the team will reply ${values.replyTime}.`;
  const reopen = values.nextOpening !== "next" ? `We'll reply when we open ${values.nextOpening}.` : "We'll reply as soon as we can.";
  return `${settings.shopName} is closed right now. ${reopen}`;
}

export function greetingParts(settings, name, { open, now = new Date() }) {
  const values = placeholderValues(settings, name, now);
  const own = settings.greeting ? fillPlaceholders(settings.greeting, values) : null;
  if (!showsOpenStatus(settings)) {
    return { hello: own ?? fillName(`Hi {name}! Thanks for messaging ${settings.shopName}.`, name), status: null, invite: "Choose an option below, or just type your message." };
  }
  const line = open ? settings.openLine : settings.closedLine;
  const status = line ? fillPlaceholders(line, values) : standardStatus(settings, values, open);
  if (open) {
    return { hello: own ?? fillName(`Hi {name}! Thanks for messaging ${settings.shopName}.`, name), status, invite: "Choose an option below, or just type your message." };
  }
  return { hello: own ?? fillName("Thanks for your message, {name}!", name), status, invite: "In the meantime, choose an option below and I'll help where I can." };
}

const joinParts = ({ hello, status, invite }) => [hello, status, invite].filter(Boolean).join(" ");

// Greeting for customers who contact the shop while it's closed.
export function closedMessage(settings, name, now = new Date()) {
  return joinParts(greetingParts(settings, name, { open: false, now }));
}

// Greeting for customers who contact the shop while it's open.
export function openMessage(settings, name) {
  return joinParts(greetingParts(settings, name, { open: true }));
}
