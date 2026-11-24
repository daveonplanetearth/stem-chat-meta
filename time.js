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

// After the shop replies in a chat (inbox, WhatsApp Business app or a reply to a phone alert), the
// assistant stays quiet in that chat until this time: the shop's quiet hours, 12 by default (B4).
export function quietUntil(settings, now = new Date()) {
  const hours = Number(settings?.quietHoursAfterReply) || 12;
  return new Date(now.getTime() + hours * 60 * 60 * 1000);
}
