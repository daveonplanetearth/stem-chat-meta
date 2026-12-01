// Keeping Stem Chat's checks on Instagram (the DM fallback in instagram-poll.js and comment keywords'
// comment checks in keywords.js) within Meta's rate limits, so replies and DMs can always be sent.
//
// - createUsageMonitor reads Meta's usage headers on every response (X-App-Usage: the app-wide limit
//   of 200 calls an hour per daily user; X-Business-Use-Case-Usage: each business's Instagram limit)
//   and its throttling errors. Above SLOW_AT percent the checks run 3 times less often; above
//   PAUSE_AT, or while Meta says to wait, they stop. Sending is never held back.
// - dmPollEvery and commentPollEvery: how often each shop's DMs and each post's comments are checked.
//   Fast only while it matters, and only a safety net once Meta's webhooks are seen arriving.

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const SLOW_AT = 50;
export const PAUSE_AT = 80;
// Meta's throttling errors: the app's limit (4), a user's or Page's (17, 32), custom (613), and the
// business limits for Instagram and messaging (80002, 80006).
export const APP_THROTTLE_CODES = new Set([4, 613]);
export const THROTTLE_CODES = new Set([4, 17, 32, 613, 80002, 80006]);
// How long to stop after a throttling error when Meta doesn't say.
export const DEFAULT_PAUSE = 15 * MINUTE;
// Usage figures older than this are out of date (Meta's window is an hour).
const USAGE_FRESH = HOUR;
// Paused only because of a high reading: Stem Chat learns Meta's usage from its own calls, so with
// every check stopped the reading would never come down. One check this often refreshes it.
export const PROBE_EVERY = 5 * MINUTE;

const percentOf = (u) => Math.max(0, ...["call_count", "total_time", "total_cputime"].map((k) => Number(u?.[k]) || 0));

function header(headers, name) {
  if (!headers) return null;
  const value = typeof headers.get === "function" ? headers.get(name) : headers[name] ?? headers[name.toLowerCase()];
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

// Meta's usage headers → { app: percent or null, businesses: [{ id, type, percent, regainMinutes }] }.
export function parseUsage(headers) {
  const app = header(headers, "x-app-usage");
  const buc = header(headers, "x-business-use-case-usage");
  const businesses = [];
  for (const [id, list] of Object.entries(buc ?? {})) {
    for (const u of Array.isArray(list) ? list : []) {
      businesses.push({ id: String(id), type: u.type ?? null, percent: percentOf(u), regainMinutes: Number(u.estimated_time_to_regain_access) || 0 });
    }
  }
  return { app: app ? percentOf(app) : null, businesses };
}

// onHigh(percent): called when the app's usage reaches PAUSE_AT, at most once an hour.
export function createUsageMonitor({ now = () => Date.now(), onHigh = () => {} } = {}) {
  let app = { percent: 0, at: 0 };
  let pausedUntil = 0;
  let pauseReason = null;
  const businesses = new Map(); // id → { percent, at, pausedUntil }
  let lastAlert = 0;
  let lastProbe = 0;

  function pauseApp(ms, reason) {
    pausedUntil = Math.max(pausedUntil, now() + ms);
    pauseReason = reason;
  }
  function pauseBusiness(id, ms) {
    const b = businesses.get(String(id)) ?? { percent: 0, at: now(), pausedUntil: 0 };
    b.pausedUntil = Math.max(b.pausedUntil, now() + ms);
    businesses.set(String(id), b);
  }

  // After every response: its headers, and the reply (to notice throttling errors).
  function record(headers, reply = null) {
    const usage = parseUsage(headers);
    if (usage.app !== null) {
      app = { percent: usage.app, at: now() };
      if (usage.app >= PAUSE_AT && now() - lastAlert >= HOUR) {
        lastAlert = now();
        onHigh(usage.app);
      }
    }
    // One business can have several entries (e.g. instagram and messenger): the highest counts.
    const highest = new Map();
    for (const b of usage.businesses) highest.set(b.id, Math.max(highest.get(b.id) ?? 0, b.percent));
    for (const [id, percent] of highest) businesses.set(id, { percent, at: now(), pausedUntil: businesses.get(id)?.pausedUntil ?? 0 });
    for (const b of usage.businesses) if (b.regainMinutes > 0) pauseBusiness(b.id, b.regainMinutes * MINUTE);
    // The app's own limit stops every check; the others are handled by whoever knows the account (throttled).
    if (reply && !reply.ok && APP_THROTTLE_CODES.has(Number(reply.code))) {
      const regain = Math.max(0, ...usage.businesses.map((b) => b.regainMinutes)) * MINUTE;
      pauseApp(regain || DEFAULT_PAUSE, reply.error ?? `code ${reply.code}`);
    }
  }

  // A throttling error on a check for one account: stop checking it for a while. Returns whether it was one.
  function throttled(reply, accountId) {
    const code = Number(reply?.code);
    if (!THROTTLE_CODES.has(code)) return false;
    if (APP_THROTTLE_CODES.has(code)) pauseApp(DEFAULT_PAUSE, reply.error ?? `code ${code}`);
    else if (accountId) pauseBusiness(accountId, DEFAULT_PAUSE);
    return true;
  }

  const appPercent = () => (now() - app.at < USAGE_FRESH ? app.percent : 0);

  // "ok", "slow" or "paused", for the app and (if given) one account.
  function level(accountId = null) {
    const t = now();
    if (t < pausedUntil || appPercent() >= PAUSE_AT) return "paused";
    const b = accountId ? businesses.get(String(accountId)) : null;
    const bPercent = b && t - b.at < USAGE_FRESH ? b.percent : 0;
    if (b && t < b.pausedUntil) return "paused";
    if (bPercent >= PAUSE_AT) return "paused";
    return appPercent() >= SLOW_AT || bPercent >= SLOW_AT ? "slow" : "ok";
  }

  // How much longer to wait between checks: 1, 3, or Infinity (don't check).
  const factor = (accountId = null) => ({ ok: 1, slow: 3, paused: Infinity })[level(accountId)];

  // Whether one check may go ahead to refresh a high reading (the app's, or this account's): only when
  // paused by the reading itself, never while Meta has said to wait, and at most every PROBE_EVERY.
  // Call probing() when making it.
  function probeDue(accountId = null) {
    const t = now();
    if (level(accountId) !== "paused" || t < pausedUntil) return false;
    const b = accountId ? businesses.get(String(accountId)) : null;
    if (b && t < b.pausedUntil) return false;
    return t - Math.max(app.at, b?.at ?? 0, lastProbe) >= PROBE_EVERY;
  }
  const probing = () => {
    lastProbe = now();
  };

  function snapshot() {
    const t = now();
    return {
      appPercent: appPercent(),
      level: level(),
      pausedUntil: t < pausedUntil ? new Date(pausedUntil).toISOString() : null,
      pauseReason: t < pausedUntil ? pauseReason : null,
      businesses: [...businesses].filter(([, b]) => t - b.at < USAGE_FRESH || t < b.pausedUntil).map(([id, b]) => ({ id, percent: b.percent, pausedUntil: t < b.pausedUntil ? new Date(b.pausedUntil).toISOString() : null })),
    };
  }

  return { record, throttled, level, factor, probeDue, probing, snapshot };
}

// --- How often to check ---

// Webhooks for an account count as working if one arrived in the last 7 days and checking hasn't
// found anything they missed in the last day.
export const WEBHOOKS_TRUSTED_FOR = 7 * DAY;
export const MISSED_DISTRUST_FOR = DAY;
// With working webhooks, a check this often just in case. Under ANSWER_WITHIN (10 minutes), so a
// message a webhook missed is still answered.
export const DM_SAFETY_NET = 5 * MINUTE;
export const COMMENT_SAFETY_NET = 10 * MINUTE;
// Without webhooks: fast while a chat is active, otherwise this often.
export const DM_ACTIVE_FOR = 15 * MINUTE;
export const DM_IDLE = MINUTE; // 2 minutes until 1 Dec 2026: quiet shops' first replies felt slow
// Comments: fast for 2 days after publishing (or adding the keyword), then less and less often.
export const COMMENTS_FAST_FOR = 2 * DAY;
export const COMMENTS_WEEK = 5 * MINUTE;
export const COMMENTS_OLDER = 30 * MINUTE;

const ms = (t) => (t ? new Date(t).getTime() : null);

export function webhooksTrusted({ lastWebhookAt, missedAt, now }) {
  const t = ms(now);
  const last = ms(lastWebhookAt);
  const missed = ms(missedAt);
  return Boolean(last && t - last < WEBHOOKS_TRUSTED_FOR && !(missed && t - missed < MISSED_DISTRUST_FOR));
}

// Milliseconds between checks of one shop's DMs. fast: INSTAGRAM_POLL_SECONDS. lastActivityAt: the
// latest update to any of its conversations that a check has seen.
export function dmPollEvery({ fast, lastWebhookAt, missedAt, lastActivityAt, now }) {
  if (webhooksTrusted({ lastWebhookAt, missedAt, now })) return Math.max(fast, DM_SAFETY_NET);
  const active = lastActivityAt && ms(now) - ms(lastActivityAt) < DM_ACTIVE_FOR;
  return active ? fast : Math.max(fast, DM_IDLE);
}

// Milliseconds between checks of one post's comments. since: when it was published or given its keyword.
export function commentPollEvery({ fast, since, lastWebhookAt, missedAt, now }) {
  const age = ms(now) - ms(since);
  const base = age < COMMENTS_FAST_FOR ? fast : age < 7 * DAY ? Math.max(fast, COMMENTS_WEEK) : Math.max(fast, COMMENTS_OLDER);
  return webhooksTrusted({ lastWebhookAt, missedAt, now }) ? Math.max(base, COMMENT_SAFETY_NET) : base;
}

// A steady offset within the interval for each shop or post, so they aren't all checked at once.
export const stagger = (id, every) => (Math.abs(Number(id) * 7919) % Math.max(1, Math.floor(every / 1000))) * 1000;

// Due if checked longer ago than `every`. last: when it was last checked (null: never; it's then
// staggered from first sight, `seen`).
export function isDue({ id, last, seen, every, now }) {
  if (!Number.isFinite(every)) return false;
  const t = ms(now);
  if (last != null) return t - last >= every;
  return t - seen >= every - stagger(id, every);
}

// Recording webhooks and what checks found that webhooks hadn't (shop kv keys).
export const WEBHOOK_KEYS = {
  messages: { seen: "instagram_webhook_messages_at", missed: "instagram_webhook_messages_missed_at" },
  comments: { seen: "instagram_webhook_comments_at", missed: "instagram_webhook_comments_missed_at" },
};
// Something a check finds counts as missed by webhooks only if it's older than this (a webhook may still be on its way).
export const MISSED_AFTER = MINUTE;
