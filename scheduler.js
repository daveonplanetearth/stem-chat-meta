// Checks that run every few minutes and may message the florist:
// - Morning digest: after the shop opens, a summary of enquiries that came in while it was closed
// - Nudges: an enquiry has waited too long during opening hours
// - Window warnings: a customer's 24-hour reply window is about to close
// Like conversation.js, it returns messages instead of sending them, so it can be tested offline.

import { formatPhone } from "./florist.js";
import { enquiryLabel, shortSummary } from "./flows.js";
import { isOpenNow } from "./hours.js";
import { londonDateKey, londonParts, toMinutes } from "./time.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WINDOW_WARNING = 2 * HOUR;

function firstName(name, waId) {
  return name ? name.split(" ")[0] : formatPhone(waId);
}

function describeWait(ms) {
  const hours = Math.floor(ms / HOUR);
  const minutes = Math.round((ms % HOUR) / MINUTE);
  if (hours === 0) return `${minutes} minutes`;
  if (minutes === 0) return hours === 1 ? "1 hour" : `${hours} hours`;
  return `${hours}h ${minutes}m`;
}

// When the shop opened today (as a real moment in time), or null if it's closed all day.
function todaysOpening(settings, now) {
  const { weekday, minutes } = londonParts(now);
  const hours = settings.openingHours?.[weekday];
  if (!hours) return null;
  return new Date(now.getTime() - (minutes - toMinutes(hours.open)) * MINUTE);
}

export function runScheduledChecks({ store, settings, now = new Date(), options = {} }) {
  if (!options.floristEnabled) return [];
  const nudgeAfter = (options.nudgeAfterMinutes ?? 120) * MINUTE;
  const outgoing = [];
  const open = isOpenNow(settings, now);
  const openedAt = todaysOpening(settings, now);
  const enquiries = store.openEnquiries();

  // 1. Morning digest, once per open day.
  const today = londonDateKey(now);
  if (open && openedAt && store.getKv("last_digest_date") !== today) {
    const overnight = enquiries.filter((e) => new Date(e.created_at) < openedAt);
    if (overnight.length > 0) {
      const lines = overnight.map(
        (e, i) => `${i + 1}. ${enquiryLabel(e.type, e.details)}: ${e.name ?? formatPhone(e.wa_id)} – ${shortSummary(e.type, e.details)}`
      );
      const count = overnight.length === 1 ? "1 enquiry" : `${overnight.length} enquiries`;
      outgoing.push({
        kind: "text",
        to: "florist",
        body:
          `☀️ Good morning! ${count} came in while you were closed:\n${lines.join("\n")}\n\n` +
          `Reply to each one's 🔔 alert to answer, or send "list" any time.`,
        templateFallback: { params: ["Morning summary", count, "came in while you were closed"] },
      });
    }
    store.setKv("last_digest_date", today);
  }

  for (const e of enquiries) {
    const created = new Date(e.created_at);

    // 2. Nudge if it's waited too long during opening hours (overnight ones count from opening).
    if (open) {
      const waitingSince = openedAt && created < openedAt ? openedAt : created;
      const waited = now - waitingSince;
      const lastNudge = e.last_nudged_at ? new Date(e.last_nudged_at) : null;
      if (waited >= nudgeAfter && (!lastNudge || now - lastNudge >= nudgeAfter)) {
        const who = firstName(e.name, e.wa_id);
        outgoing.push({
          kind: "text",
          to: "florist",
          body:
            `⏳ ${enquiryLabel(e.type, e.details)} from ${e.name ?? formatPhone(e.wa_id)} has been waiting ${describeWait(now - created)}.\n` +
            `${shortSummary(e.type, e.details)}\n\nReply to this message to answer ${who}.`,
          relay: { customer: e.wa_id, enquiryId: e.id },
          templateFallback: { params: ["Reminder", e.name ?? formatPhone(e.wa_id), shortSummary(e.type, e.details)] },
        });
        store.markNudged(e.id, now);
      }
    }

    // 3. Warn before the customer's 24-hour reply window closes.
    const lastInbound = store.lastInboundAt(e.wa_id);
    if (lastInbound) {
      const remaining = DAY - (now - lastInbound);
      const warnedAt = e.window_warned_at ? new Date(e.window_warned_at) : null;
      const alreadyWarned = warnedAt && warnedAt > lastInbound;
      if (remaining > 0 && remaining <= WINDOW_WARNING && !alreadyWarned) {
        const who = firstName(e.name, e.wa_id);
        outgoing.push({
          kind: "text",
          to: "florist",
          body:
            `⏰ ${who}'s 24-hour reply window closes in ${describeWait(remaining)}. ` +
            `Reply to this message before then, or you'll need the follow-up template to restart the chat.`,
          relay: { customer: e.wa_id, enquiryId: e.id },
          templateFallback: { params: ["Reply soon", e.name ?? formatPhone(e.wa_id), "reply window closing"] },
        });
        store.markWindowWarned(e.id, now);
      }
    }
  }

  return outgoing;
}
