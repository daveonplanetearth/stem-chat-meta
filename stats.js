// The Admin Console's summary of the last 30 days.

import { isOpenNow } from "./hours.js";

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

// 25 -> "25 min", 70 -> "1h 10m", 180 -> "3h"
export function formatMinutes(minutes) {
  if (minutes === null || minutes === undefined) return "–";
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

export function summarise({ store, settings, now = new Date(), floristId = "", days = 30 }) {
  const since = new Date(now.getTime() - days * DAY);
  const enquiries = store.enquiriesSince(since);

  const byType = { wedding: 0, funeral: 0, florist: 0, general: 0 };
  for (const e of enquiries) byType[e.type] = (byType[e.type] ?? 0) + 1;

  // Was the shop open when it arrived? Use what was recorded at the time; older enquiries
  // without a record are checked against the current opening hours.
  const arrivedOpen = (e) =>
    e.arrived_while_open === null || e.arrived_while_open === undefined
      ? isOpenNow(settings, new Date(e.created_at))
      : e.arrived_while_open === 1;

  // Enquiries that arrived while the shop was closed: the ones the service "caught".
  const whileClosed = enquiries.filter((e) => !arrivedOpen(e)).length;

  const replyMinutes = enquiries
    .filter((e) => e.answered_at)
    .map((e) => Math.round((new Date(e.answered_at) - new Date(e.created_at)) / MINUTE));
  const averageReply = replyMinutes.length
    ? Math.round(replyMinutes.reduce((a, b) => a + b, 0) / replyMinutes.length)
    : null;

  // The same, counting only enquiries that arrived during opening hours.
  const openHoursReplies = enquiries
    .filter((e) => e.answered_at && arrivedOpen(e))
    .map((e) => Math.round((new Date(e.answered_at) - new Date(e.created_at)) / MINUTE));
  const averageReplyOpen = openHoursReplies.length
    ? Math.round(openHoursReplies.reduce((a, b) => a + b, 0) / openHoursReplies.length)
    : null;

  return {
    days,
    since,
    enquiries: enquiries.length,
    byType,
    whileClosed,
    open: enquiries.filter((e) => e.status === "open").length,
    averageReply,
    averageReplyOpen,
    messagesReceived: store.countInboundSince(since, floristId),
    customers: store.customersSince(since, floristId),
    recent: enquiries.slice(0, 10),
  };
}
