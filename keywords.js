// Comment keywords (the Comment keywords PRD): when someone comments a post's keyword, reply under the
// comment and send them one DM as a private reply. Comments arrive by webhook (webhook.js) and by
// checking each watched post's comments (pollComments), whichever sees one first; each comment is
// handled once (keyword_matches.comment_id is unique). Sends that fail for a temporary reason are
// tried again after 1, 5 and 15 minutes (retryMatches), then recorded as failed.
//
// "shop" below is one shop's context from shop-context.js: { shopId, store, getSettings,
// instagramApi: { client, igUserId, username, token } or null }.

import { expectEcho, instagramKey } from "./instagram.js";

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

export const DEFAULT_PUBLIC_REPLY = "@{username} Just sent you the details";
export const DEFAULT_DM = "Hi! The {product} is from £{price}. Which date do you need it for?";
export const LIMITS = { keyword: 20, caption: 2200, hashtags: 30, product: 60, price: 20, publicReply: 300, dm: 1000 };
export const PLACEHOLDERS = ["username", "product", "price"];
// Meta allows a private reply only within 7 days of the comment; older comments are skipped.
export const MAX_COMMENT_AGE = 7 * DAY;
// After the DM, the assistant leaves the customer to the florist for this long.
export const HANDOVER_AFTER_DM = 7 * DAY;
// Retries after the first try: 1, 5 and 15 minutes later.
export const RETRY_DELAYS = [1 * MINUTE, 5 * MINUTE, 15 * MINUTE];

// Why a matched comment wasn't answered, as the activity list shows it.
export const SKIP_REASONS = {
  too_old: "Older than 7 days",
  paused: "Post paused",
  already_sent: "Already sent a DM to this person",
};

// --- The keyword and the words ---

export const normaliseKeyword = (text) => String(text ?? "").trim().toUpperCase();

// A comment's words: letters and numbers in any language. Punctuation, emoji and spaces separate them.
export const wordsOf = (text) => (String(text ?? "").match(/[\p{L}\p{N}]+/gu) ?? []).map((w) => w.toUpperCase());

export function commentMatches(text, keyword) {
  const k = normaliseKeyword(keyword);
  return Boolean(k) && wordsOf(text).includes(k);
}

// Fills {username}, {product} and {price}. A username is given without its @ (the text supplies it).
export function fillPlaceholders(text, { username = "", product = "", price = "" } = {}) {
  const values = { username: String(username ?? "").replace(/^@/, ""), product: product ?? "", price: price ?? "" };
  return String(text ?? "").replace(/\{(\w+)\}/g, (all, name) => (name in values ? values[name] : all));
}

// Checks a post's keyword, product, price, reply and DM (and its caption, when publishing from Stem
// Chat). takenBy(keyword) returns the other active post using it, or null. Returns plain-English
// problems, or [].
export function checkPostFields(fields, { takenBy = () => null, withCaption = false } = {}) {
  const problems = [];
  const keyword = normaliseKeyword(fields.keyword);
  if (!keyword) problems.push("Add a keyword for people to comment.");
  else if (!/^[\p{L}\p{N}]+$/u.test(keyword)) problems.push("The keyword must be one word: letters and numbers only, no spaces.");
  else if (keyword.length > LIMITS.keyword) problems.push(`The keyword can be up to ${LIMITS.keyword} characters.`);
  else {
    const other = takenBy(keyword);
    if (other) problems.push(`"${keyword}" is already the keyword on another post (${describePost(other)}). Pause that post first, or pick another word.`);
  }

  const product = String(fields.product ?? "").trim();
  const price = String(fields.price ?? "").trim();
  if (product.length > LIMITS.product) problems.push(`The product name can be up to ${LIMITS.product} characters.`);
  if (price.length > LIMITS.price) problems.push(`The price can be up to ${LIMITS.price} characters.`);

  for (const [label, key, max] of [["public reply", "publicReply", LIMITS.publicReply], ["DM", "dmText", LIMITS.dm]]) {
    const text = String(fields[key] ?? "").trim();
    if (!text) {
      problems.push(`Add the ${label}.`);
      continue;
    }
    if (text.length > max) problems.push(`The ${label} can be up to ${max} characters.`);
    for (const [, name] of text.matchAll(/\{(\w+)\}/g)) {
      if (!PLACEHOLDERS.includes(name)) problems.push(`The ${label} has {${name}}, which Stem Chat can't fill in. Use {username}, {product} or {price}.`);
    }
    if (text.includes("{product}") && !product) problems.push(`The ${label} uses {product}: fill in the product.`);
    if (text.includes("{price}") && !price) problems.push(`The ${label} uses {price}: fill in the price.`);
  }

  if (withCaption) {
    const caption = String(fields.caption ?? "");
    if (caption.length > LIMITS.caption) problems.push(`The caption can be up to ${LIMITS.caption} characters.`);
    if ((caption.match(/#[\p{L}\p{N}_]+/gu) ?? []).length > LIMITS.hashtags) problems.push(`Instagram allows up to ${LIMITS.hashtags} hashtags.`);
  }
  return [...new Set(problems)];
}

// "Ruby Handtied, 25 Nov" style, for naming a post in messages.
export function describePost(post) {
  const caption = String(post.caption ?? "").replace(/\s+/g, " ").trim();
  const start = caption ? (caption.length > 40 ? `${caption.slice(0, 39)}…` : caption) : post.product || "a post";
  const when = post.publishedAt ?? post.scheduledAt;
  return when ? `${start}, ${new Date(when).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Europe/London" })}` : start;
}

// --- Meta's errors ---

// Rate limits and Meta's own hiccups are worth trying again; most other errors aren't.
const TEMPORARY_CODES = new Set([1, 2, 4, 17, 32, 341, 368, 613]);
export const isTemporary = (reply) => Boolean(reply.retryable || TEMPORARY_CODES.has(Number(reply.code)));

// What went wrong, in words for the florist, with Meta's own words kept for David.
export function plainError(reply) {
  const code = Number(reply.code);
  let words;
  if (reply.error === "not_connected") words = "Instagram isn't connected";
  else if (/disabled access to Instagram Direct/i.test(reply.error ?? "")) words = "Message access is off on your Instagram account: in the Instagram app, turn on Settings › Messages and story replies › Message controls › Allow access to messages";
  else if (code === 190) words = "Instagram's access has ended: reconnect Instagram";
  else if (code === 10 || code === 200 || (code >= 200 && code < 300)) words = "Instagram didn't allow it: reconnect Instagram to give Stem Chat permission";
  else if (code === 100 && Number(reply.subcode) === 33) words = "The comment was deleted";
  else if (code === 100) words = "Instagram couldn't find the comment (it may have been deleted)";
  else if (code === 551 || code === 10903) words = "This person can't be messaged";
  else if (isTemporary(reply)) words = "Instagram was busy";
  else words = "Instagram refused it";
  return reply.error && reply.error !== "not_connected" ? `${words} (${reply.error})` : words;
}

// --- Handling one comment ---

// comment: { id, text, timestamp, from: { id, username }, username }, from the webhook or Meta's API.
// Returns the match (after trying to send), or null if the comment isn't for a keyword, was already
// seen, or is the shop's own.
export async function handleComment({ shop, post, comment, now = () => new Date() }) {
  const api = shop.instagramApi;
  if (!post || post.state !== "live" || !comment?.id) return null;
  if (!commentMatches(comment.text, post.keyword)) return null;
  const fromId = comment.from?.id ? String(comment.from.id) : null;
  const username = comment.from?.username ?? comment.username ?? null;
  // The florist's own comments (and Stem Chat's replies, which are theirs too) are never answered.
  if (api && (fromId === String(api.igUserId) || (username && api.username && username.toLowerCase() === api.username.toLowerCase()))) return null;

  const posts = shop.store.posts;
  const at = now();
  const commentedAt = comment.timestamp ? new Date(String(comment.timestamp).replace(/\+0000$/, "Z")) : at;
  let skipped = null;
  if (at - commentedAt > MAX_COMMENT_AGE) skipped = "too_old";
  else if (post.paused) skipped = "paused";
  // TEST_MODE=true (shop.options.allowReset) lets one tester be sent a DM for every comment, to try it again and again.
  else if (fromId && !shop.options?.allowReset && posts.dmAlreadySent(post.id, fromId)) skipped = "already_sent";

  const match = posts.addMatch({ postId: post.id, commentId: comment.id, commenterId: fromId, username, text: comment.text ?? null, commentedAt, skipped, at });
  if (!match) return null;
  console.log(`Comment keyword ${post.keyword} from @${username ?? fromId} on post ${post.id} (shop ${shop.shopId})${skipped ? `: skipped, ${SKIP_REASONS[skipped]}` : ""}`);
  if (skipped) return match;
  return sendMatch({ shop, post, match, now });
}

// Sends whatever a match still needs: the public reply, then the DM. Each is independent: one failing
// doesn't stop the other. Returns the match as saved.
export async function sendMatch({ shop, post, match, now = () => new Date() }) {
  const posts = shop.store.posts;
  const api = shop.instagramApi;
  const values = { username: match.username ?? "", product: post.product, price: post.price };
  const changes = {};

  if (match.replyState === "pending") {
    const reply = api ? await api.client.replyToComment(match.commentId, api.token, fillPlaceholders(post.publicReply, values)) : { ok: false, error: "not_connected" };
    Object.assign(changes, outcome("reply", match.replyAttempts, reply, api));
    if (reply.ok) changes.replyId = reply.data?.id ?? null;
  }

  if (match.dmState === "pending") {
    const text = fillPlaceholders(post.dmText, values);
    const customer = match.commenterId ? instagramKey(match.commenterId) : null;
    if (api && customer) expectEcho(api.igUserId, customer, text);
    const sent = api ? await api.client.privateReply(api.igUserId, api.token, match.commentId, text) : { ok: false, error: "not_connected" };
    Object.assign(changes, outcome("dm", match.dmAttempts, sent, api));
    if (sent.ok) {
      changes.dmId = sent.data?.message_id ?? null;
      if (customer) recordDm(shop, { post, match, customer, text, id: changes.dmId, at: now() });
    }
  }

  // The next try is the soonest either send is due.
  const at = now().getTime();
  const waits = [changes.replyWait, changes.dmWait].filter((w) => w !== undefined);
  delete changes.replyWait;
  delete changes.dmWait;
  changes.nextTryAt = waits.length ? new Date(at + Math.min(...waits)) : null;
  posts.updateMatch(match.id, changes);
  return posts.getMatch(match.id);
}

// The fields to save after one try at a send ("reply" or "dm").
function outcome(kind, attemptsBefore, reply, api) {
  const attempts = attemptsBefore + 1;
  const f = kind === "reply" ? { state: "replyState", attempts: "replyAttempts", error: "replyError", wait: "replyWait" } : { state: "dmState", attempts: "dmAttempts", error: "dmError", wait: "dmWait" };
  if (reply.ok) return { [f.state]: "sent", [f.attempts]: attempts, [f.error]: null };
  const error = plainError(reply);
  console.warn(`Comment keyword ${kind === "reply" ? "public reply" : "DM"} failed (try ${attempts}): ${reply.error}`);
  const canRetry = (isTemporary(reply) || reply.error === "not_connected") && attempts <= RETRY_DELAYS.length;
  if (canRetry) return { [f.state]: "pending", [f.attempts]: attempts, [f.error]: error, [f.wait]: RETRY_DELAYS[attempts - 1] };
  return { [f.state]: "failed", [f.attempts]: attempts, [f.error]: error };
}

// The DM in the customer's conversation: they're saved as an Instagram customer, the DM is shown in
// the inbox, and the conversation is handed to the florist so the assistant doesn't answer them.
function recordDm(shop, { post, match, customer, text, id, at }) {
  const { store } = shop;
  store.ensureCustomer(customer, at);
  const profile = store.customerProfile(customer);
  store.setCustomerProfile(customer, { channel: "instagram", username: match.username ?? profile?.username ?? null, name: profile?.name ?? null });
  store.saveMessage({ id: id ?? `ig-keyword-${match.id}`, waId: customer, direction: "out", type: "text", body: text, at, sender: "assistant" });
  store.setHandover(customer, `post:${post.id}`, new Date(at.getTime() + HANDOVER_AFTER_DM));
}

// --- Retries ---

// Sends that are due another try, across every shop. shopFor(shopId) returns the shop's context.
export async function retryMatches({ database, shopFor, now = () => new Date() }) {
  let tried = 0;
  for (const match of database.posts.dueMatches(now())) {
    const shop = shopFor(match.shopId);
    const post = shop.store.posts.getPost(match.postId);
    if (!post) continue;
    await sendMatch({ shop, post, match, now });
    tried++;
  }
  return tried;
}

// --- Checking posts' comments (alongside the comments webhook) ---

// Posts published or given a keyword in the last 14 days are checked every time; older ones every 10 minutes.
const RECENT = 14 * DAY;
const OLDER_EVERY = 10 * MINUTE;
const lastChecked = new Map();

// Comments and their replies, as one list.
export const flattenComments = (comments = []) => comments.flatMap((c) => [c, ...(c.replies?.data ?? [])]);

export async function pollComments({ database, shopFor, now = () => new Date() }) {
  let checked = 0;
  let matched = 0;
  for (const post of database.posts.watchedPosts()) {
    const shop = shopFor(post.shopId);
    const api = shop.instagramApi;
    if (!api) continue;
    const at = now().getTime();
    const since = new Date(post.publishedAt ?? post.createdAt).getTime();
    const keyed = new Date(post.createdAt).getTime();
    const recent = at - Math.max(since, keyed) < RECENT;
    if (!recent && at - (lastChecked.get(post.id) ?? 0) < OLDER_EVERY) continue;
    lastChecked.set(post.id, at);
    checked++;
    const reply = await api.client.comments(post.igMediaId, api.token);
    if (!reply.ok) {
      console.warn(`Couldn't check comments on post ${post.id} (shop ${post.shopId}): ${reply.error}`);
      continue;
    }
    for (const comment of flattenComments(reply.data?.data)) {
      if (!commentMatches(comment.text, post.keyword) || database.posts.matchForComment(comment.id)) continue;
      if (await handleComment({ shop, post, comment, now })) matched++;
    }
  }
  return { checked, matched };
}

// A comments webhook (entry.changes[] with field "comments") for one shop. value: { id, text, from,
// media: { id }, parent_id }; time: the entry's time, in seconds.
export async function handleCommentWebhook({ shop, value, time, now = () => new Date() }) {
  const mediaId = value?.media?.id;
  if (!mediaId || !value.id) return null;
  const post = shop.store.posts.postForMedia(mediaId);
  if (!post) return null;
  const timestamp = time ? new Date(Number(time) < 1e12 ? Number(time) * 1000 : Number(time)).toISOString() : null;
  return handleComment({ shop, post, comment: { id: value.id, text: value.text, from: value.from, timestamp }, now });
}
