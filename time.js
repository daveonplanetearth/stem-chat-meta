// Shared UK-time helpers. All shop times are in Europe/London.

export const TIME_ZONE = "Europe/London";
export const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// Weekday name and minutes past midnight in UK time.
export function londonParts(date) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    weekday: "long",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return { weekday: get("weekday"), minutes: Number(get("hour")) * 60 + Number(get("minute")) };
}

// The weekday name `offset` days after `date`, in UK time.
export function weekdayAfter(date, offset) {
  return londonParts(new Date(date.getTime() + offset * 24 * 60 * 60 * 1000)).weekday;
}

// The UK calendar date as "2026-10-24", used to remember "already done today".
export function londonDateKey(date) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

// "13:30" -> 810
export function toMinutes(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

// "13:00" -> "1pm", "08:30" -> "8:30am"
export function formatTime12(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  const suffix = h >= 12 ? "pm" : "am";
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return m === 0 ? `${hour12}${suffix}` : `${hour12}:${String(m).padStart(2, "0")}${suffix}`;
}

// After the shop replies in a chat (inbox, WhatsApp Business app, Instagram app or a reply to a phone
// alert), the assistant stays quiet in that chat for good: until someone presses "Hand back to
// assistant" in the inbox. Stored as a far-off date so the handover columns work as before.
export const UNTIL_HANDED_BACK = new Date("9999-12-31T23:59:59.000Z");
// Handover reasons set by the shop replying, which only Hand back ends.
export const STAFF_REPLY_REASONS = new Set(["team_replied", "florist_replied"]);
