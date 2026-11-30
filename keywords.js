// Comment keywords (the Comment keywords PRD): when someone comments a post's keyword, reply under the
// comment and send them one DM as a private reply. Comments arrive by webhook (webhook.js) and by
// checking each watched post's comments (pollComments), whichever sees one first; each comment is
// handled once (keyword_matches.comment_id is unique). Sends that fail for a temporary reason are
// tried again after 1, 5 and 15 minutes (retryMatches), then recorded as failed.
//
// "shop" below is one shop's context from shop-context.js: { shopId, store, getSettings,
// instagramApi: { client, igUserId, username, token } or null }.

import { buttonMessage, expectEcho, instagramKey } from "./instagram.js";
import { MISSED_AFTER, WEBHOOK_KEYS, commentPollEvery, isDue, webhooksTrusted } from "./meta-usage.js";

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

export const DEFAULT_PUBLIC_REPLY = "@{username} Just sent you the details";
export const DEFAULT_DM = "Hi! The {product} is from £{price}, with bigger sizes up to £100. Choose your size, date and delivery below.";
// The DM's button: a web page it opens, and its words. With no link, the DM is sent without a button.
export const DEFAULT_LINK = "https://www.flowerscrawley.co.uk/design-20241094/the-ruby--handtied.htm?utm_source=instagram&utm_medium=stemchat&utm_campaign=ruby";
export const DEFAULT_BUTTON_LABEL = "Choose your size";
// dmWithButton and buttonLabel: Meta's limits for a button message.
export const LIMITS = { keyword: 20, caption: 2200, hashtags: 30, product: 60, price: 20, publicReply: 300, dm: 1000, dmWithButton: 640, link: 1000, buttonLabel: 20 };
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

// A new post's caption tells people what to comment: if it doesn't have the keyword as a word, a line
// is added, before any hashtags at the end ("…\n\nComment RUBY for more info 💬\n\n#flowers").
// The post form's preview does the same (posts-page.js), so the florist sees it before publishing.
// Whether the caption already asks for the keyword: it has the keyword and "comment" (or "comments") as
// words. Just naming the product ("Our new Ruby Handtied") doesn't tell people to comment RUBY.
export const captionAsksFor = (caption, keyword) => {
  const words = wordsOf(caption);
  return words.includes(normaliseKeyword(keyword)) && words.some((w) => w.startsWith("COMMENT"));
};
export const keywordLine = (keyword) => `Comment ${normaliseKeyword(keyword)} for more info 💬`;
export function captionWithKeyword(caption, keyword) {
  const k = normaliseKeyword(keyword);
  const text = String(caption ?? "").trimEnd();
  if (!/^[\p{L}\p{N}]+$/u.test(k) || captionAsksFor(text, k)) return text;
  const tags = text.match(/(?:^|\n\s*\n)((?:[ \t]*#[\p{L}\p{N}_]+[ \t]*\n?)+)$/u);
  if (tags) return [text.slice(0, tags.index).trimEnd(), keywordLine(k), tags[1].trim()].filter(Boolean).join("\n\n");
  return text ? `${text}\n\n${keywordLine(k)}` : keywordLine(k);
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

  const link = String(fields.link ?? "").trim();
  if (link) {
    let url = null;
    try {
      url = new URL(link);
    } catch {}
    if (!url || !["http:", "https:"].includes(url.protocol) || !url.hostname.includes(".")) problems.push("The link must be a web address starting with https://");
    else if (link.length > LIMITS.link) problems.push(`The link can be up to ${LIMITS.link} characters.`);
    const label = String(fields.buttonLabel ?? "").trim();
    if (!label) problems.push("Add the words for the button.");
    else if (label.length > LIMITS.buttonLabel) problems.push(`The button's words can be up to ${LIMITS.buttonLabel} characters.`);
    if (String(fields.dmText ?? "").trim().length > LIMITS.dmWithButton) problems.push(`With a button, the DM can be up to ${LIMITS.dmWithButton} characters.`);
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
// 80002 and 80006: Meta's Instagram and messaging business limits.
const TEMPORARY_CODES = new Set([1, 2, 4, 17, 32, 341, 368, 613, 80002, 80006]);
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
    const send = async (message, echo) => {
      if (!api) return { ok: false, error: "not_connected" };
      if (customer) expectEcho(api.igUserId, customer, echo);
      return api.client.privateReply(api.igUserId, api.token, match.commentId, message);
    };
    let sent;
    let body = text; // what the inbox shows
    if (post.link) {
      const label = post.buttonLabel || DEFAULT_BUTTON_LABEL;
      sent = await send(buttonMessage(text, label, post.link), [text, null]);
      body = `${text}\n\n[${label}] ${post.link}`;
      // Meta refusing the button itself: the same DM as plain text with the link in it, so the customer still gets it.
      if (!sent.ok && api && buttonRefused(sent)) {
        console.warn(`Comment keyword DM: Instagram refused the button (${sent.error}), sending the link in the text instead`);
        body = `${text}\n\n${post.link}`;
        sent = await send(body, body);
      }
    } else {
      sent = await send(text, text);
    }
    Object.assign(changes, outcome("dm", match.dmAttempts, sent, api));
    if (sent.ok) {
      changes.dmId = sent.data?.message_id ?? null;
      if (customer) recordDm(shop, { post, match, customer, text: body, id: changes.dmId, at: now() });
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

// Whether a failed button DM is worth sending again as plain text: not when Instagram was busy (it's
// tried again later, with the button), nor when the problem is the person, the comment or the account,
// which plain text wouldn't fix.
function buttonRefused(reply) {
  const code = Number(reply.code);
  if (isTemporary(reply) || reply.error === "not_connected") return false;
  if (/disabled access to Instagram Direct/i.test(reply.error ?? "")) return false;
  if (code === 190 || code === 10 || (code >= 200 && code < 300) || code === 551 || code === 10903) return false;
  if (code === 100 && Number(reply.subcode) === 33) return false;
  return true;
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

// How often each post is checked (meta-usage.js, with a state from createCommentPollState): every
// COMMENT_POLL_SECONDS for 2 days after it's published or given its keyword, then every 5 minutes, and
// every 30 minutes after a week; at most every 10 minutes once Meta's comments webhooks are seen arriving
// for the account (back to the usual for a day if a check finds a keyword comment they missed). Checks
// slow down or stop when Meta's usage is high.
export const createCommentPollState = () => ({ seen: new Map(), last: new Map() });

// Comments and their replies, as one list.
export const flattenComments = (comments = []) => comments.flatMap((c) => [c, ...(c.replies?.data ?? [])]);

// Whether a failed comments check means the post was deleted on Instagram. Meta says "does not exist"
// (code 100, subcode 33) both for a deleted post and for one the token can't see, so it's only taken
// as deleted if the post itself can't be read either while the account's own posts can (the token and
// permissions are fine). A deleted post is marked removed and no longer checked.
export async function deletedOnInstagram(api, post, reply) {
  const missing = (r) => Number(r?.code) === 100 && (Number(r?.subcode) === 33 || /does not exist/i.test(String(r?.error ?? "")));
  if (!missing(reply)) return false;
  const media = await api.client.media(post.igMediaId, api.token);
  if (media.ok || !missing(media)) return false;
  const account = await api.client.recentMedia(api.igUserId, api.token, 1);
  return Boolean(account.ok);
}

// state (createCommentPollState): checks each post only when due; without it, every post every time.
// fast: COMMENT_POLL_SECONDS in milliseconds. usage: createUsageMonitor.
export async function pollComments({ database, shopFor, now = () => new Date(), state = null, fast = 30 * 1000, usage = null }) {
  let checked = 0;
  let matched = 0;
  for (const post of database.posts.watchedPosts()) {
    const shop = shopFor(post.shopId);
    const api = shop.instagramApi;
    if (!api) continue;
    const at = now().getTime();
    const keysFor = WEBHOOK_KEYS.comments;
    const webhooks = { lastWebhookAt: shop.store.getKv(keysFor.seen), missedAt: shop.store.getKv(keysFor.missed), now: at };
    if (state) {
      if (usage?.level() === "paused") break;
      const since = Math.max(new Date(post.publishedAt ?? post.createdAt).getTime(), new Date(post.createdAt).getTime());
      const every = commentPollEvery({ fast, since, ...webhooks }) * (usage?.factor(api.igUserId) ?? 1);
      if (!state.seen.has(post.id)) state.seen.set(post.id, at);
      if (!isDue({ id: post.id, last: state.last.get(post.id) ?? null, seen: state.seen.get(post.id), every, now: at })) continue;
      state.last.set(post.id, at);
    }
    checked++;
    const reply = await api.client.comments(post.igMediaId, api.token);
    if (!reply.ok) {
      if (await deletedOnInstagram(api, post, reply)) {
        shop.store.posts.updatePost(post.id, { state: "removed" }, now());
        console.log(`Post ${post.id} (shop ${post.shopId}) was deleted on Instagram: marked as removed, no longer checked`);
        continue;
      }
      console.warn(`Couldn't check comments on post ${post.id} (shop ${post.shopId}): ${reply.error}`);
      usage?.throttled(reply, api.igUserId);
      continue;
    }
    const trusted = webhooksTrusted(webhooks);
    let missed = 0;
    for (const comment of flattenComments(reply.data?.data)) {
      if (!commentMatches(comment.text, post.keyword) || database.posts.matchForComment(comment.id)) continue;
      const commentedAt = comment.timestamp ? new Date(String(comment.timestamp).replace(/\+0000$/, "Z")).getTime() : at;
      if (trusted && at - commentedAt > MISSED_AFTER) missed++;
      if (await handleComment({ shop, post, comment, now })) matched++;
    }
    if (missed) {
      shop.store.setKv(keysFor.missed, new Date(at).toISOString());
      console.warn(`Comment keywords: ${missed} comment${missed === 1 ? "" : "s"} on post ${post.id} came by checking, not webhook; checking often again for a day`);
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
