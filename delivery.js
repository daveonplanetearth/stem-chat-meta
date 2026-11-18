// Postcode delivery check for the florist demo.
// 1. Tidy and validate the postcode format
// 2. Confirm it exists with postcodes.io (free, no API key)
// 3. Match its outward code (e.g. "RH13") to the florist's delivery zones
// 4. Work out the charge and the next delivery day from cut-offs and closed days

import { formatTime12, londonParts, toMinutes, weekdayAfter } from "./time.js";

const FULL = /^([A-Z]{1,2}\d[A-Z\d]?)(\d[A-Z]{2})$/;
const OUTCODE = /^[A-Z]{1,2}\d[A-Z\d]?$/;
const IN_TEXT = /\b([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})\b/i;

// "rh131ee", " RH13 1EE " -> { type: "full", postcode: "RH13 1EE", outcode: "RH13" }
// "rh13" -> { type: "outcode", outcode: "RH13" }
export function normalisePostcode(input) {
  const compact = String(input ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const full = compact.match(FULL);
  if (full) return { type: "full", postcode: `${full[1]} ${full[2]}`, outcode: full[1] };
  if (OUTCODE.test(compact)) return { type: "outcode", outcode: compact };
  return null;
}

// Finds a full postcode inside a sentence: "can you deliver to rh12 1ee?" -> "RH12 1EE"
export function findPostcodeInText(text) {
  const match = String(text ?? "").match(IN_TEXT);
  return match ? `${match[1]} ${match[2]}`.toUpperCase() : null;
}

// Real lookups against postcodes.io. Return null when the postcode doesn't exist.
export async function lookupPostcode(postcode) {
  const res = await fetch(`https://api.postcodes.io/postcodes/${encodeURIComponent(postcode)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`postcodes.io returned ${res.status}`);
  const { result } = await res.json();
  return { postcode: result.postcode, outcode: result.outcode, area: result.admin_district };
}

export async function lookupOutcode(outcode) {
  const res = await fetch(`https://api.postcodes.io/outcodes/${encodeURIComponent(outcode)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`postcodes.io returned ${res.status}`);
  const { result } = await res.json();
  const area = Array.isArray(result.admin_district) ? result.admin_district[0] : result.admin_district;
  return { outcode: result.outcode, area };
}

export function findZone(outcode, settings) {
  return settings.deliveryZones.find((zone) => zone.outcodes.includes(outcode)) ?? null;
}

// Returns { day: "today" | "tomorrow" | "Tuesday", sameDayToday: boolean }
export function nextDeliveryDay(zone, settings, now = new Date()) {
  const today = londonParts(now);
  const closed = new Set(settings.closedDays ?? []);
  const sameDayToday =
    zone.sameDayCutoff !== null &&
    !closed.has(today.weekday) &&
    today.minutes < toMinutes(zone.sameDayCutoff);

  if (sameDayToday) return { day: "today", sameDayToday };

  for (let offset = 1; offset <= 7; offset++) {
    const weekday = weekdayAfter(now, offset);
    if (!closed.has(weekday)) {
      return { day: offset === 1 ? "tomorrow" : weekday, sameDayToday };
    }
  }
  return { day: "soon", sameDayToday };
}

function formatPrice(amount) {
  return `£${amount.toFixed(2)}`;
}

// Main entry point. `lookups` can be swapped for tests.
export async function checkDelivery(input, settings, { lookups = {}, now = new Date() } = {}) {
  const findPostcode = lookups.postcode ?? lookupPostcode;
  const findOutcode = lookups.outcode ?? lookupOutcode;

  const parsed = normalisePostcode(findPostcodeInText(input) ?? input);
  if (!parsed) {
    return {
      status: "invalid",
      message: "That doesn't look like a UK postcode. Could you check it? For example: RH12 1EE",
    };
  }

  let place;
  try {
    place = parsed.type === "full" ? await findPostcode(parsed.postcode) : await findOutcode(parsed.outcode);
  } catch (err) {
    console.error("Postcode lookup failed:", err.message);
    return {
      status: "error",
      message: "Sorry, I couldn't check that postcode just now. A member of the team will confirm delivery for you.",
    };
  }

  const shown = parsed.type === "full" ? parsed.postcode : parsed.outcode;
  if (!place) {
    return {
      status: "not_found",
      message: `I couldn't find ${shown}. Could you check it and send it again?`,
    };
  }

  const where = place.area ? `${shown} (${place.area})` : shown;
  const zone = findZone(place.outcode, settings);
  if (!zone) {
    return {
      status: "outside_area",
      message:
        `Sorry, we don't deliver to ${where} at the moment. ` +
        `You're very welcome to collect from ${settings.collectionAddress}, ` +
        `or reply "florist" and we'll see what we can do.`,
    };
  }

  const next = nextDeliveryDay(zone, settings, now);
  const lines = [`Good news, we deliver to ${where} for ${formatPrice(zone.charge)}.`];

  if (zone.sameDayCutoff) {
    lines.push(`Order by ${formatTime12(zone.sameDayCutoff)} for same-day delivery.`);
    lines.push(
      next.sameDayToday
        ? "There's still time for delivery today!"
        : `The next available delivery is ${next.day}.`
    );
  } else {
    lines.push(`Same-day delivery isn't available there, but the next available delivery is ${next.day}.`);
  }

  return { status: "ok", zone: zone.name, charge: zone.charge, message: lines.join(" ") };
}
