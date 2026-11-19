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

// "within 30 minutes" when open, "when we open on Tuesday at 8:30am" when closed.
export function replyWhen(settings, now = new Date()) {
  if (isOpenNow(settings, now)) return settings.usualReplyTime ?? "shortly";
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

// Greeting for customers who contact the shop while it's closed (sent with the menu).
// The shop's own greeting from Shop details ({name} becomes the customer's name), or the standard one.
function hello(settings, name, standard) {
  return settings.greeting ? settings.greeting.replaceAll("{name}", name) : standard;
}

export function closedMessage(settings, name, now = new Date()) {
  const next = nextOpening(settings, now);
  const reopen = next ? `We'll reply when we open ${next.when} at ${next.time}.` : "We'll reply as soon as we can.";
  return (
    `${hello(settings, name, `Thanks for your message, ${name}!`)} ${settings.shopName} is closed right now. ${reopen} ` +
    `In the meantime, choose an option below and I'll help where I can.`
  );
}

// Greeting for customers who contact the shop while it's open (sent with the menu).
export function openMessage(settings, name) {
  const replyTime = settings.usualReplyTime ?? "shortly";
  return (
    `${hello(settings, name, `Hi ${name}! Thanks for messaging ${settings.shopName}.`)} One of the team will reply ${replyTime}. ` +
    `Choose an option below, or just type your message.`
  );
}
