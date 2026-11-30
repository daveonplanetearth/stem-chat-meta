// Offline tests for comment keywords (the Comment keywords PRD): matching comments, the checks on a
// post's keyword and messages, replying and the DM, never twice, retries, checking posts' comments,
// the comments webhook, the customer's answer going to the florist, the photo checks, publishing,
// and the Posts tab. Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleIncoming } from "./conversation.js";
import { conversationDetail } from "./inbox.js";
import { claimEcho } from "./instagram.js";
import { checkPhoto, jpegSize } from "./jpeg.js";
import {
  DEFAULT_BUTTON_LABEL,
  DEFAULT_DM,
  DEFAULT_LINK,
  DEFAULT_PUBLIC_REPLY,
  captionWithKeyword,
  checkPostFields,
  commentMatches,
  createCommentPollState,
  fillPlaceholders,
  handleComment,
  plainError,
  pollComments,
  retryMatches,
  wordsOf,
} from "./keywords.js";
import { WEBHOOK_KEYS, createUsageMonitor } from "./meta-usage.js";
import { fromLocalInput, handlePosts, onTheHour, photoFromDataUrl, toLocalInput } from "./posts-page.js";
import { deleteOldPhotos, publishDue, publishPost, savePhoto, servePhoto } from "./publishing.js";
import { openShop } from "./shop-context.js";
import { openDatabase } from "./store.js";
import { encryptToken, newTokenKey, parseTokenKeys } from "./tokens.js";
import { handleEvent } from "./webhook.js";

const settings = JSON.parse(fs.readFileSync(new URL("./test-settings.json", import.meta.url), "utf8"));
const keys = parseTokenKeys(`k1:${newTokenKey()}`);
const IG_ACCOUNT = "17841400000000001";
const MEDIA = "18000000000000001";
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const NOW = new Date("2026-11-25T12:00:00Z");

const ok = (data) => ({ ok: true, data, error: null });
const no = (error, code, extra = {}) => ({ ok: false, data: null, error: `${error} (code ${code})`, code, ...extra });

// A pretend Instagram client: records calls; answers can be overridden per method.
function fakeClient(overrides = {}) {
  const calls = [];
  const answer = (name, standard) => async (...args) => {
    calls.push([name, ...args]);
    const o = overrides[name];
    return typeof o === "function" ? o(...args) : (o ?? standard(...args));
  };
  let n = 0;
  return {
    calls,
    configured: true,
    named: (name) => calls.filter((c) => c[0] === name),
    replyToComment: answer("replyToComment", () => ok({ id: `reply_${++n}` })),
    privateReply: answer("privateReply", () => ok({ recipient_id: "x", message_id: `m_dm_${++n}` })),
    comments: answer("comments", () => ok({ data: [] })),
    recentMedia: answer("recentMedia", () => ok({ data: [] })),
    media: answer("media", (id) => ok({ id, permalink: `https://www.instagram.com/p/${id}/`, media_url: `https://cdn.example/${id}.jpg`, media_type: "IMAGE", caption: "Our new Ruby Handtied" })),
    publishingLimit: answer("publishingLimit", () => ok({ data: [{ quota_usage: 2, config: { quota_total: 100 } }] })),
    createMedia: answer("createMedia", () => ok({ id: "container-1" })),
    containerStatus: answer("containerStatus", () => ok({ status_code: "FINISHED" })),
    publishMedia: answer("publishMedia", () => ok({ id: "media-new" })),
    profile: answer("profile", () => ok({ name: "Emma Brown", username: "emma.b" })),
    send: answer("send", () => ok({ message_id: `m_out_${++n}` })),
  };
}

// A database with one shop whose Instagram account is connected, and a function giving its context.
function shopWithInstagram({ client = fakeClient(), permissions = null } = {}) {
  const database = openDatabase(":memory:");
  const shopId = database.createShop({ name: "Boulevard Florists", status: "live" });
  database.forShop(shopId).saveSettings(settings);
  database.saveInstagramConnection({ shopId, igUserId: IG_ACCOUNT, username: "boulevardflorists", ...encryptToken("IG-token", keys, `instagram:${shopId}`), at: NOW });
  if (permissions) database.setInstagramPermissions(shopId, permissions);
  let shop = openShop({ database, shopId, keys, config: { instagram: client, greetingGapHours: 12 } });
  const shopFor = () => shop;
  const reopen = () => (shop = openShop({ database, shopId, keys, config: { instagram: client, greetingGapHours: 12 } }));
  return { database, shopId, shop, shopFor, reopen, store: shop.store, posts: shop.store.posts, client };
}

const livePost = (posts, extra = {}) =>
  posts.createPost({
    source: "instagram", state: "live", igMediaId: MEDIA, caption: "Our new Ruby Handtied. Comment RUBY for prices!", keyword: "RUBY",
    product: "Ruby Handtied", price: "80", publicReply: DEFAULT_PUBLIC_REPLY, dmText: DEFAULT_DM, publishedAt: NOW, at: NOW, ...extra,
  });

let commentNo = 0;
const comment = (text, extra = {}) => ({ id: `c${++commentNo}`, text, timestamp: NOW.toISOString(), from: { id: "6100000000000001", username: "emma.b" }, ...extra });

// A tiny JPEG header with the given size (enough for the checks, which read only the header).
function fakeJpeg(width, height, size = 2000) {
  const head = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
    0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([head, Buffer.alloc(Math.max(0, size - head.length - 2)), Buffer.from([0xff, 0xd9])]);
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("a new post's caption asks for the keyword: a line is added if it doesn't, before any hashtags", () => {
  assert.equal(captionWithKeyword("Our new Ruby Handtied", "ruby"), "Our new Ruby Handtied\n\nComment RUBY for more info 💬", "naming the product isn't asking");
  assert.equal(captionWithKeyword("Our new Ruby Handtied. Comment RUBY!", "RUBY"), "Our new Ruby Handtied. Comment RUBY!");
  assert.equal(captionWithKeyword("Drop ruby in the comments 👇", "RUBY"), "Drop ruby in the comments 👇");
  assert.equal(captionWithKeyword("Lovely peonies\n\n#flowers #crawley", "peony"), "Lovely peonies\n\nComment PEONY for more info 💬\n\n#flowers #crawley");
  assert.equal(captionWithKeyword("#flowers #crawley", "peony"), "Comment PEONY for more info 💬\n\n#flowers #crawley");
  assert.equal(captionWithKeyword("Peonies are back ", "peony"), "Peonies are back\n\nComment PEONY for more info 💬");
  assert.equal(captionWithKeyword("", "ruby"), "Comment RUBY for more info 💬");
  assert.equal(captionWithKeyword("Text", "two words"), "Text", "not a keyword: left for the checks to refuse");
  const once = captionWithKeyword("Our new Ruby", "ruby");
  assert.equal(captionWithKeyword(once, "ruby"), once, "never added twice");
});

await test("a comment matches when it has the keyword as a word, ignoring case, punctuation and emoji", () => {
  for (const text of ["ruby", "Ruby!!", "RUBY 😍", "ruby, how much?", "Love it #ruby", "😍RUBY😍", "@shop ruby please"]) assert.ok(commentMatches(text, "RUBY"), text);
  for (const text of ["rubytuesday", "rubies", "", "r u b y"]) assert.ok(!commentMatches(text, "RUBY"), text);
  assert.ok(commentMatches("Précieuse ROSÉ", "rosé"), "other languages' letters");
  assert.deepEqual(wordsOf("Ruby!! 😍 £80?"), ["RUBY", "80"]);
});

await test("checks: one word, unique among active posts, placeholders filled from the form, limits", () => {
  const good = { keyword: "ruby", product: "Ruby Handtied", price: "80", publicReply: DEFAULT_PUBLIC_REPLY, dmText: DEFAULT_DM };
  assert.deepEqual(checkPostFields(good), []);
  const problems = checkPostFields({ ...good, keyword: "two words", product: "", price: "", publicReply: "Hi {name}", dmText: "" }).join("\n");
  assert.match(problems, /must be one word/);
  assert.match(problems, /\{name\}, which Stem Chat can't fill in/);
  assert.match(problems, /Add the DM/);
  assert.match(checkPostFields({ ...good, product: "" }).join(), /DM uses \{product\}: fill in the product/);
  const taken = checkPostFields(good, { takenBy: () => ({ caption: "Peony season", publishedAt: NOW }) }).join();
  assert.match(taken, /"RUBY" is already the keyword on another post \(Peony season, 25 Nov\)/);
  assert.match(checkPostFields({ ...good, caption: "#a ".repeat(31) }, { withCaption: true }).join(), /up to 30 hashtags/);
  // The DM's button: a web address, words for the button, and Meta's shorter limit for the DM.
  const withButton = { ...good, link: DEFAULT_LINK, buttonLabel: DEFAULT_BUTTON_LABEL };
  assert.deepEqual(checkPostFields(withButton), []);
  for (const link of ["flowerscrawley.co.uk", "javascript:alert(1)", "https://localhost/x", "ftp://example.com/a"]) assert.match(checkPostFields({ ...withButton, link }).join(), /must be a web address/, link);
  assert.match(checkPostFields({ ...withButton, buttonLabel: "" }).join(), /Add the words for the button/);
  assert.match(checkPostFields({ ...withButton, buttonLabel: "x".repeat(21) }).join(), /button's words can be up to 20/);
  assert.match(checkPostFields({ ...withButton, dmText: "x".repeat(641) }).join(), /With a button, the DM can be up to 640/);
  assert.deepEqual(checkPostFields({ ...good, dmText: "x".repeat(641), buttonLabel: "" }), [], "without a link, neither matters");
  assert.equal(fillPlaceholders(DEFAULT_PUBLIC_REPLY, { username: "@emma.b" }), "@emma.b Just sent you the details");
  assert.equal(fillPlaceholders(DEFAULT_DM, { product: "Ruby Handtied", price: "80" }), "Hi! The Ruby Handtied is from £80, with bigger sizes up to £100. Choose your size, date and delivery below.");
});

await test("a DM with a link is sent with a button that opens it; its echo is Stem Chat's", async () => {
  const { shop, posts, store, client } = shopWithInstagram();
  const postId = livePost(posts, { link: DEFAULT_LINK, buttonLabel: "Choose your size" });
  const match = await handleComment({ shop, post: posts.getPost(postId), comment: comment("ruby"), now: () => NOW });
  assert.equal(match.dmState, "sent");
  const [sent] = client.named("privateReply");
  assert.deepEqual(sent[4], {
    attachment: { type: "template", payload: { template_type: "button", text: "Hi! The Ruby Handtied is from £80, with bigger sizes up to £100. Choose your size, date and delivery below.", buttons: [{ type: "web_url", url: DEFAULT_LINK, title: "Choose your size" }] } },
  });
  const customer = "ig-6100000000000001";
  const [message] = store.conversationMessages(customer, 10);
  assert.ok(String(message.body).endsWith(`delivery below.\n\n[Choose your size] ${DEFAULT_LINK}`), "the inbox shows the button and its link");
  assert.ok(claimEcho(IG_ACCOUNT, customer, null), "an echo without text (the webhook's) is Stem Chat's");
  assert.ok(!claimEcho(IG_ACCOUNT, customer, null), "only once");
});

await test("if Instagram refuses the button, the DM goes as text with the link; not when Instagram is busy or the person can't be messaged", async () => {
  const refuseButtons = (igId, token, commentId, message) => (typeof message === "string" ? ok({ message_id: "m_text" }) : no("Invalid parameter", 100));
  const { shop, posts, store, client } = shopWithInstagram({ client: fakeClient({ privateReply: refuseButtons }) });
  const postId = livePost(posts, { link: DEFAULT_LINK, buttonLabel: "Choose your size" });
  const match = await handleComment({ shop, post: posts.getPost(postId), comment: comment("ruby"), now: () => NOW });
  assert.deepEqual([match.dmState, match.dmId, match.dmError], ["sent", "m_text", null]);
  const text = `Hi! The Ruby Handtied is from £80, with bigger sizes up to £100. Choose your size, date and delivery below.\n\n${DEFAULT_LINK}`;
  assert.deepEqual(client.named("privateReply").map((c) => typeof c[4]), ["object", "string"]);
  assert.equal(client.named("privateReply")[1][4], text);
  assert.ok(claimEcho(IG_ACCOUNT, "ig-6100000000000001", text), "the text's echo is Stem Chat's");

  for (const [answer, state] of [[no("An unexpected error has occurred", 2), "pending"], [no("This person isn't available right now", 551), "failed"]]) {
    const other = shopWithInstagram({ client: fakeClient({ privateReply: answer }) });
    const id = livePost(other.posts, { link: DEFAULT_LINK, buttonLabel: "Choose your size" });
    const m = await handleComment({ shop: other.shop, post: other.posts.getPost(id), comment: comment("ruby"), now: () => NOW });
    assert.equal(m.dmState, state);
    assert.equal(other.client.named("privateReply").length, 1, "no plain-text try");
  }
});

await test("a matching comment gets the public reply and one DM; the DM is in the inbox and the chat is the florist's", async () => {
  const { shop, posts, store, client } = shopWithInstagram();
  const postId = livePost(posts);
  const match = await handleComment({ shop, post: posts.getPost(postId), comment: comment("Ruby 😍"), now: () => NOW });
  assert.deepEqual([match.replyState, match.dmState, match.nextTryAt], ["sent", "sent", null]);
  assert.deepEqual(client.named("replyToComment")[0].slice(1), [match.commentId, "IG-token", "@emma.b Just sent you the details"]);
  assert.deepEqual(client.named("privateReply")[0].slice(1), [IG_ACCOUNT, "IG-token", match.commentId, "Hi! The Ruby Handtied is from £80, with bigger sizes up to £100. Choose your size, date and delivery below."]);

  const customer = "ig-6100000000000001";
  assert.equal(store.customerProfile(customer).username, "emma.b");
  assert.equal(store.customerProfile(customer).channel, "instagram");
  assert.match(store.getState(customer).handover_reason, /^post:\d+$/);
  assert.ok(claimEcho(IG_ACCOUNT, customer, "Hi! The Ruby Handtied is from £80, with bigger sizes up to £100. Choose your size, date and delivery below."), "its echo isn't taken for the florist");
  assert.deepEqual(posts.totals()[postId], { matched: 1, replies: 1, dms: 1, failed: 0 });
  const waiting = conversationDetail(store, customer, { now: NOW });
  assert.deepEqual([waiting.window.open, waiting.window.neverMessaged], [false, true], "the inbox says they haven't replied yet");

  // The customer answers: no assistant reply; the enquiry is titled after the keyword.
  const replies = await handleIncoming({ message: { from: customer, id: "m1", type: "text", text: { body: "Saturday 14th please" } }, contact: { profile: { name: "Emma" } }, settings, store, now: new Date(NOW.getTime() + MINUTE), options: { floristEnabled: false } });
  assert.deepEqual(replies, []);
  const [enquiry] = store.openEnquiries();
  assert.equal(enquiry.type, "post");
  assert.equal(conversationDetail(store, customer, { now: new Date(NOW.getTime() + 2 * MINUTE) }).window.open, true, "and then the florist can reply");
  assert.deepEqual([enquiry.details.title, enquiry.details.lastMessage], ["Comment RUBY", "Saturday 14th please"]);
});

await test("never twice: the same comment, the same person on the same post, the shop's own comments, old comments, paused posts", async () => {
  const { shop, posts, client } = shopWithInstagram();
  const postId = livePost(posts);
  const post = () => posts.getPost(postId);
  const first = comment("ruby");
  await handleComment({ shop, post: post(), comment: first, now: () => NOW });
  assert.equal(await handleComment({ shop, post: post(), comment: first, now: () => NOW }), null, "the same comment");

  const again = await handleComment({ shop, post: post(), comment: comment("RUBY again!"), now: () => NOW });
  assert.equal(again.skipped, "already_sent");
  assert.equal(await handleComment({ shop, post: post(), comment: comment("RUBY", { from: { id: IG_ACCOUNT, username: "boulevardflorists" } }), now: () => NOW }), null, "the shop's own");
  assert.equal(await handleComment({ shop, post: post(), comment: comment("Lovely"), now: () => NOW }), null, "no keyword");
  const old = await handleComment({ shop, post: post(), comment: comment("ruby", { from: { id: "61002", username: "old" }, timestamp: new Date(NOW - 8 * DAY).toISOString() }), now: () => NOW });
  assert.equal(old.skipped, "too_old");
  posts.updatePost(postId, { paused: true });
  const paused = await handleComment({ shop, post: post(), comment: comment("ruby", { from: { id: "61003", username: "late" } }), now: () => NOW });
  assert.equal(paused.skipped, "paused");

  assert.equal(client.named("privateReply").length, 1, "one DM in all");
  assert.deepEqual(posts.totals()[postId], { matched: 4, replies: 1, dms: 1, failed: 0 });
});

await test("test mode (TEST_MODE=true): the same person is sent a DM for every comment, still once per comment", async () => {
  const { shop, posts, client } = shopWithInstagram();
  shop.options.allowReset = true;
  const postId = livePost(posts);
  const first = comment("ruby");
  await handleComment({ shop, post: posts.getPost(postId), comment: first, now: () => NOW });
  const again = await handleComment({ shop, post: posts.getPost(postId), comment: comment("RUBY again"), now: () => NOW });
  assert.deepEqual([again.skipped, again.dmState], [null, "sent"]);
  assert.equal(await handleComment({ shop, post: posts.getPost(postId), comment: first, now: () => NOW }), null, "the same comment is still answered once");
  assert.equal(client.named("privateReply").length, 2);
});

await test("a temporary failure is tried again after 1, 5 and 15 minutes, then recorded; one send failing doesn't stop the other", async () => {
  let replyTries = 0;
  const client = fakeClient({
    replyToComment: () => (++replyTries, no("An unexpected error has occurred", 2, { retryable: true })),
    privateReply: () => no("This person isn't available right now", 551),
  });
  const { shop, shopFor, database, posts } = shopWithInstagram({ client });
  const postId = livePost(posts);
  let now = NOW;
  const clock = () => now;
  const match = await handleComment({ shop, post: posts.getPost(postId), comment: comment("ruby"), now: clock });
  assert.equal(match.dmState, "failed", "a permanent error isn't retried");
  assert.match(match.dmError, /^This person can't be messaged/);
  assert.equal(match.replyState, "pending");
  assert.equal(match.nextTryAt, new Date(NOW.getTime() + MINUTE).toISOString());

  for (const wait of [1, 5, 15]) {
    now = new Date(now.getTime() + wait * MINUTE);
    assert.equal(await retryMatches({ database, shopFor, now: clock }), 1);
  }
  const done = posts.getMatch(match.id);
  assert.deepEqual([done.replyState, done.replyAttempts, done.nextTryAt], ["failed", 4, null]);
  assert.match(done.replyError, /^Instagram was busy/);
  assert.equal(replyTries, 4, "the first try and 3 more");
  assert.equal(await retryMatches({ database, shopFor, now: () => new Date(now.getTime() + DAY) }), 0);
  assert.equal(plainError(no("Invalid OAuth access token", 190)), "Instagram's access has ended: reconnect Instagram (Invalid OAuth access token (code 190))");
});

await test("checking posts' comments finds matches in comments and replies, once, alongside the webhook", async () => {
  const client = fakeClient({
    comments: () => ok({ data: [
      comment("so pretty"),
      { ...comment("ruby please", { id: "poll-1", from: { id: "61010", username: "anna" } }), replies: { data: [comment("RUBY!", { id: "poll-2", from: { id: "61011", username: "ben" } })] } },
    ] }),
  });
  const { database, shopFor, posts, shopId } = shopWithInstagram({ client });
  const postId = livePost(posts);
  assert.deepEqual(await pollComments({ database, shopFor, now: () => NOW }), { checked: 1, matched: 2 });
  assert.deepEqual(await pollComments({ database, shopFor, now: () => NOW }), { checked: 1, matched: 0 }, "already handled");
  assert.equal(client.named("privateReply").length, 2);

  // The same comment by webhook afterwards does nothing; a new one is answered.
  const ctx = { instagramShopFor: () => shopFor() };
  const hook = (value) => handleEvent({ object: "instagram", entry: [{ id: IG_ACCOUNT, time: Math.floor(NOW / 1000), changes: [{ field: "comments", value }] }] }, ctx);
  await hook({ id: "poll-1", text: "ruby please", from: { id: "61010", username: "anna" }, media: { id: MEDIA } });
  await hook({ id: "hook-1", text: "Ruby 💕", from: { id: "61012", username: "cara" }, media: { id: MEDIA } });
  await hook({ id: "hook-2", text: "ruby", from: { id: "61013", username: "dan" }, media: { id: "some-other-post" } });
  assert.equal(client.named("privateReply").length, 3);
  assert.equal(database.forShop(shopId).posts.totals()[postId].dms, 3);

  posts.updatePost(postId, { paused: true });
  assert.deepEqual(await pollComments({ database, shopFor, now: () => NOW }), { checked: 0, matched: 0 }, "paused posts aren't checked");
});

await test("a post deleted on Instagram is marked removed and no longer checked; a permissions problem isn't", async () => {
  const gone = () => no("Unsupported get request. Object with ID '18092143958276988' does not exist, cannot be loaded due to missing permissions, or does not support this operation", 100, { subcode: 33 });
  const deleted = fakeClient({ comments: gone, media: gone });
  const a = shopWithInstagram({ client: deleted });
  const postA = livePost(a.posts);
  assert.deepEqual(await pollComments({ database: a.database, shopFor: a.shopFor, now: () => NOW }), { checked: 1, matched: 0 });
  assert.equal(a.posts.getPost(postA).state, "removed");
  assert.equal(a.posts.postWithKeyword("RUBY"), null, "its keyword is free again");
  assert.deepEqual(await pollComments({ database: a.database, shopFor: a.shopFor, now: () => NOW }), { checked: 0, matched: 0 }, "not checked again");

  // The same answer when the account itself can't be read: the token or permissions, not the post.
  const noAccess = fakeClient({ comments: gone, media: gone, recentMedia: () => no("Unsupported get request", 100, { subcode: 33 }) });
  const b = shopWithInstagram({ client: noAccess });
  const postB = livePost(b.posts);
  await pollComments({ database: b.database, shopFor: b.shopFor, now: () => NOW });
  assert.equal(b.posts.getPost(postB).state, "live");
  // The post itself still readable, or some other error: left alone.
  const readable = fakeClient({ comments: gone });
  const c = shopWithInstagram({ client: readable });
  const postC = livePost(c.posts);
  await pollComments({ database: c.database, shopFor: c.shopFor, now: () => NOW });
  assert.equal(c.posts.getPost(postC).state, "live");
  const busy = fakeClient({ comments: () => no("Please retry", 2), media: gone });
  const d = shopWithInstagram({ client: busy });
  const postD = livePost(d.posts);
  await pollComments({ database: d.database, shopFor: d.shopFor, now: () => NOW });
  assert.equal(d.posts.getPost(postD).state, "live");
  assert.equal(busy.named("media").length, 0, "only a 'does not exist' answer is looked into");
});

await test("checking comments within Meta's limits: fast for a new post, less for older ones, a safety net with working webhooks, fast again if they miss one, never while paused", async () => {
  const comments = [];
  const client = fakeClient({ comments: () => ok({ data: comments }) });
  const { database, shopFor, posts, store } = shopWithInstagram({ client });
  const fresh = livePost(posts);
  livePost(posts, { igMediaId: "18000000000000002", keyword: "PEONY", publishedAt: new Date(NOW.getTime() - 3 * DAY), at: new Date(NOW.getTime() - 3 * DAY) });
  const state = createCommentPollState();
  let t = NOW.getTime();
  const usage = createUsageMonitor({ now: () => t });
  const checksOf = (media) => client.named("comments").filter((c) => c[1] === media).length;
  const tick = async (seconds) => {
    for (let i = 0; i < seconds / 30; i++) {
      t += 30 * 1000;
      await pollComments({ database, shopFor, now: () => new Date(t), state, fast: 30 * 1000, usage });
    }
  };
  const quiet = [console.log, console.warn];
  console.log = console.warn = () => {};
  try {
    await tick(600);
    assert.ok(checksOf(MEDIA) >= 19, `a new post: every 30 seconds (${checksOf(MEDIA)} in 10 minutes)`);
    assert.ok(checksOf("18000000000000002") <= 2, `a 3-day-old post: every 5 minutes (${checksOf("18000000000000002")})`);

    // Comments webhooks arrive for the account: every 10 minutes at most.
    store.setKv(WEBHOOK_KEYS.comments.seen, new Date(t).toISOString());
    const before = checksOf(MEDIA);
    await tick(600);
    assert.ok(checksOf(MEDIA) - before <= 1, `with webhooks: a safety net (${checksOf(MEDIA) - before} in 10 minutes)`);

    // A keyword comment the webhooks never brought: answered, and checked often again.
    comments.push(comment("ruby", { id: "missed-1", timestamp: new Date(t - 5 * 60 * 1000).toISOString() }));
    await tick(600);
    assert.ok(posts.matchesForPost(fresh).some((m) => m.commentId === "missed-1"), "the comment is answered");
    assert.ok(store.getKv(WEBHOOK_KEYS.comments.missed), "noted as missed");
    const missed = checksOf(MEDIA);
    await tick(300);
    assert.ok(checksOf(MEDIA) - missed >= 9, "every 30 seconds again");

    usage.record(new Headers({ "x-app-usage": JSON.stringify({ call_count: 90 }) }));
    const paused = client.named("comments").length;
    await tick(600);
    assert.equal(client.named("comments").length, paused, "paused: no checks");
  } finally {
    [console.log, console.warn] = quiet;
  }
});

await test("photos: the JPEG's size is read from its header; Instagram's shapes, widths and 8 MB", () => {
  assert.deepEqual(jpegSize(fakeJpeg(1080, 1350)), { width: 1080, height: 1350 });
  assert.equal(checkPhoto(fakeJpeg(1080, 1080)).ok, true);
  assert.equal(checkPhoto(fakeJpeg(1440, 754)).ok, true, "1.91:1");
  assert.match(checkPhoto(fakeJpeg(1080, 1920)).problem, /between portrait \(4:5\) and landscape/);
  assert.match(checkPhoto(fakeJpeg(200, 200)).problem, /too small/);
  assert.match(checkPhoto(fakeJpeg(2000, 2000)).problem, /too wide/);
  assert.match(checkPhoto(Buffer.from("GIF89a....")).problem, /couldn't be read/);
  assert.match(checkPhoto(fakeJpeg(1080, 1080, 8 * 1024 * 1024 + 1)).problem, /over 8 MB/);
  const data = `data:image/jpeg;base64,${fakeJpeg(1080, 1080).toString("base64")}`;
  assert.deepEqual(jpegSize(photoFromDataUrl(data)), { width: 1080, height: 1080 });
  assert.equal(photoFromDataUrl("data:image/png;base64,AAAA"), null);
});

await test("publishing: container, wait, publish, then live with its link; served photos; never twice; failures", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "posts-"));
  const client = fakeClient({ containerStatus: (() => { let n = 0; return () => ok({ status_code: ++n < 2 ? "IN_PROGRESS" : "FINISHED" }); })() });
  const { database, shopFor, posts, shop } = shopWithInstagram({ client });
  const name = savePhoto(dir, fakeJpeg(1080, 1080));
  const id = posts.createPost({ state: "scheduled", caption: "Our new Ruby Handtied. Comment RUBY!", photoPath: name, keyword: "RUBY", product: "Ruby Handtied", price: "80", publicReply: DEFAULT_PUBLIC_REPLY, dmText: DEFAULT_DM, scheduledAt: new Date(NOW.getTime() + 10 * MINUTE), at: NOW });
  const sleep = async () => {};

  assert.equal(await publishDue({ database, shopFor, publicUrl: "https://stem.example", now: () => NOW, sleep }), 0, "not yet");
  const later = () => new Date(NOW.getTime() + 11 * MINUTE);
  assert.equal(await publishDue({ database, shopFor, publicUrl: "https://stem.example/", now: later, sleep }), 1);
  const post = posts.getPost(id);
  assert.deepEqual([post.state, post.igMediaId, post.permalink], ["live", "media-new", "https://www.instagram.com/p/media-new/"]);
  assert.deepEqual(client.named("createMedia")[0][3], { imageUrl: `https://stem.example/post-photos/${name}`, caption: "Our new Ruby Handtied. Comment RUBY!" });
  assert.equal(client.named("containerStatus").length, 2);
  assert.equal(await publishDue({ database, shopFor, publicUrl: "https://stem.example", now: later, sleep }), 0, "never twice");

  // The photo is served to Meta by its name only, and deleted a week after publishing.
  const res = { status: null, writeHead(s) { this.status = s; }, end() {}, on() {}, once() {}, emit() {}, write() {} };
  assert.equal(servePhoto({ req: { method: "GET" }, res, url: new URL(`http://x/post-photos/..%2F${name}`), dir }), true);
  assert.equal(res.status, 404);
  assert.equal(deleteOldPhotos({ database, dir, now: new Date(NOW.getTime() + 8 * DAY) }), 1);
  assert.equal(fs.existsSync(path.join(dir, name)), false);

  // A refusal fails the post (with Meta's words kept); a busy Meta is tried again a minute later.
  const refusing = fakeClient({ createMedia: no("Only photo or video can be accepted as media type", 9004) });
  const r = shopWithInstagram({ client: refusing });
  const bad = r.posts.createPost({ state: "scheduled", photoPath: savePhoto(dir, fakeJpeg(1080, 1080)), keyword: "PEONY", publicReply: "x", dmText: "y", scheduledAt: NOW, at: NOW });
  const alerts = [];
  const failed = await publishPost({ shop: r.shop, post: r.posts.getPost(bad), publicUrl: "https://stem.example", now: () => NOW, sleep, alert: (...a) => alerts.push(a) });
  assert.equal(failed.state, "failed");
  assert.match(failed.error, /^Instagram didn't take the photo: Instagram refused it/);
  assert.equal(alerts[0][0], "post_failed");
  const busy = shopWithInstagram({ client: fakeClient({ publishMedia: no("Please retry", 2, { retryable: true }) }) });
  const b = busy.posts.createPost({ state: "scheduled", photoPath: savePhoto(dir, fakeJpeg(1080, 1080)), keyword: "ROSE", publicReply: "x", dmText: "y", scheduledAt: NOW, at: NOW });
  const waiting = await publishPost({ shop: busy.shop, post: busy.posts.getPost(b), publicUrl: "https://stem.example", now: () => NOW, sleep });
  assert.deepEqual([waiting.state, waiting.containerId, waiting.nextTryAt], ["publishing", "container-1", new Date(NOW.getTime() + MINUTE).toISOString()]);
  const retried = await publishDue({ database: busy.database, shopFor: busy.shopFor, publicUrl: "https://stem.example", now: () => new Date(NOW.getTime() + 2 * MINUTE), sleep });
  assert.equal(retried, 1);
  assert.equal(busy.client.named("createMedia").length, 1, "carries on from its container");
  fs.rmSync(dir, { recursive: true, force: true });
  void shop;
});

// --- The Posts tab ---

function harness(setup) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "posts-page-"));
  let published = 0;
  const ctx = {
    store: setup.store,
    getSettings: () => settings,
    account: { superAdmin: false },
    get instagramApi() {
      return setup.shopFor().instagramApi;
    },
    instagramUsername: "boulevardflorists",
    photoDir: dir,
    publishSoon: () => published++,
  };
  async function go(method, p, form = null) {
    const out = { status: null, html: null, location: null };
    const send = (status, html) => Object.assign(out, { status, html });
    const redirect = (to) => Object.assign(out, { status: 303, location: to });
    const body = form ? new URLSearchParams(form).toString() : "";
    const handled = await handlePosts({ req: { method, headers: {} }, res: {}, url: new URL(`http://x${p}`), readBody: async () => Buffer.from(body), ctx, send, redirect, now: () => NOW });
    return { handled, ...out };
  }
  return { go, dir, ctx, published: () => published };
}

await test("the Posts tab: in the nav, the list with totals, and asking to reconnect without the new permissions", async () => {
  const setup = shopWithInstagram({ permissions: ["instagram_basic", "instagram_manage_messages"] });
  const h = harness(setup);
  const list = await h.go("GET", "/admin/posts");
  assert.match(list.html, /<a href="\/admin\/posts" aria-current="page">Posts<\/a>/);
  assert.match(list.html, /Reconnect Instagram/);
  assert.doesNotMatch(list.html, /href="\/admin\/posts\/new"/);
  assert.equal((await h.go("GET", "/admin/posts/new")).location, "/admin/posts");

  setup.database.setInstagramPermissions(setup.shopId, ["instagram_basic", "instagram_manage_messages", "instagram_content_publish", "instagram_manage_comments"]);
  setup.reopen();
  const postId = livePost(setup.posts);
  await handleComment({ shop: setup.shopFor(), post: setup.posts.getPost(postId), comment: comment("ruby"), now: () => NOW });
  const ready = await h.go("GET", "/admin/posts");
  assert.match(ready.html, /href="\/admin\/posts\/new">New post/);
  assert.match(ready.html, /RUBY[\s\S]*1 matched · 1 replies · 1 DMs/);
  assert.equal((await h.go("GET", "/admin/elsewhere")).handled, false);
});

await test("a new post: refused with the typing kept, then scheduled or published now with its photo saved", async () => {
  const setup = shopWithInstagram();
  const h = harness(setup);
  const blank = (await h.go("GET", "/admin/posts/new")).html;
  assert.match(blank, /New post[\s\S]*name="caption"[\s\S]*id="pv-dm"[\s\S]*id="pv-button"/);
  assert.ok(blank.includes(`name="link" type="text" maxlength="1000" value="${DEFAULT_LINK.replace(/&/g, "&amp;")}"`), "a new post starts with the default link");
  assert.match(blank, /name="buttonLabel"[^>]*value="Choose your size"/);
  const photo = `data:image/jpeg;base64,${fakeJpeg(1080, 1350).toString("base64")}`;
  const form = { photo, caption: "Our new Ruby Handtied. Comment RUBY!", keyword: "ruby", product: "Ruby Handtied", price: "£80", publicReply: DEFAULT_PUBLIC_REPLY, dmText: DEFAULT_DM, when: "now" };

  const bad = await h.go("POST", "/admin/posts/new", { ...form, keyword: "two words", caption: "<b>bold</b>" });
  assert.equal(bad.status, 400);
  assert.match(bad.html, /must be one word/);
  assert.match(bad.html, /&lt;b&gt;bold&lt;\/b&gt;/);
  assert.ok(bad.html.includes(photo), "the photo is kept");
  assert.match((await h.go("POST", "/admin/posts/new", { ...form, photo: "" })).html, /Choose a photo/);
  assert.match((await h.go("POST", "/admin/posts/new", { ...form, when: "later", at: toLocalInput(new Date(NOW.getTime() + 5 * MINUTE)) })).html, /at least 10 minutes ahead/);

  const now = await h.go("POST", "/admin/posts/new", form);
  assert.equal(now.status, 303);
  const post = setup.posts.listPosts()[0];
  assert.deepEqual([post.state, post.keyword, post.price, post.scheduledAt], ["scheduled", "RUBY", "80", NOW.toISOString()]);
  assert.deepEqual([post.link, post.buttonLabel], [null, null], "no link given: no button");
  assert.ok(fs.existsSync(path.join(h.dir, post.photoPath)));
  assert.equal(h.published(), 1);
  const bad2 = await h.go("POST", "/admin/posts/new", { ...form, keyword: "LILY", link: "not a link", buttonLabel: "Order" });
  assert.match(bad2.html, /must be a web address/);
  await h.go("POST", "/admin/posts/new", { ...form, keyword: "TULIP", link: " flowerscrawley.co.uk/tulips.htm ", buttonLabel: "Order" });
  assert.equal(setup.posts.postWithKeyword("TULIP").link, "https://flowerscrawley.co.uk/tulips.htm?utm_source=instagram&utm_medium=stemchat&utm_campaign=tulip", "a link without https:// is fine, and gets tracking tags");
  await h.go("POST", "/admin/posts/new", { ...form, keyword: "LILY", link: DEFAULT_LINK, buttonLabel: "Order" });
  assert.deepEqual([setup.posts.postWithKeyword("LILY").link, setup.posts.postWithKeyword("LILY").buttonLabel], [DEFAULT_LINK, "Order"]);

  const taken = await h.go("POST", "/admin/posts/new", form);
  assert.match(taken.html, /&quot;RUBY&quot; is already the keyword on another post/);
  const at = "2026-12-01T09:30";
  const later = await h.go("POST", "/admin/posts/new", { ...form, keyword: "PEONY", when: "later", at });
  assert.equal(later.status, 303);
  assert.equal(setup.posts.postWithKeyword("PEONY").caption, "Our new Ruby Handtied. Comment RUBY!\n\nComment PEONY for more info 💬", "the caption asks for its own keyword");
  assert.equal(setup.posts.postWithKeyword("RUBY").caption, form.caption, "already asking: unchanged");
  assert.match(blank, /id="keyword-hint" hidden/);
  assert.equal(setup.posts.postWithKeyword("PEONY").scheduledAt, "2026-12-01T09:00:00.000Z", "UK time (GMT in December), on the hour: minutes sent anyway are ignored");
  assert.match(blank, /name="at" type="datetime-local" step="3600" value="2026-11-26T12:00"/, "hourly, starting a day ahead");
  assert.equal(onTheHour(new Date("2026-11-25T12:00:00Z")).toISOString(), "2026-11-25T12:00:00.000Z");
  assert.equal(onTheHour(new Date("2026-11-25T12:00:01Z")).toISOString(), "2026-11-25T13:00:00.000Z");
  assert.equal(toLocalInput(onTheHour(new Date("2026-06-01T08:20:00Z"))), "2026-06-01T10:00", "rounded up, shown in BST");
  assert.equal(fromLocalInput("2026-06-01T09:30").toISOString(), "2026-06-01T08:30:00.000Z", "BST in June");
  fs.rmSync(h.dir, { recursive: true, force: true });
});

await test("a keyword on a post published in the Instagram app; editing, pausing and the activity", async () => {
  const client = fakeClient({ recentMedia: () => ok({ data: [{ id: MEDIA, caption: "Peony season is here", media_type: "IMAGE", media_url: "https://cdn.example/p.jpg", timestamp: "2026-11-24T10:00:00+0000" }] }) });
  const setup = shopWithInstagram({ client });
  const h = harness(setup);
  const recent = await h.go("GET", "/admin/posts/existing");
  assert.match(recent.html, /Peony season is here[\s\S]*href="\/admin\/posts\/existing\/18000000000000001">Choose/);
  const saved = await h.go("POST", `/admin/posts/existing/${MEDIA}`, { keyword: "Peony", product: "Peony bouquet", price: "65", publicReply: DEFAULT_PUBLIC_REPLY, dmText: DEFAULT_DM });
  assert.equal(saved.status, 303);
  const post = setup.posts.postForMedia(MEDIA);
  assert.deepEqual([post.source, post.state, post.keyword, post.permalink], ["instagram", "live", "PEONY", `https://www.instagram.com/p/${MEDIA}/`]);
  assert.match((await h.go("GET", "/admin/posts/existing")).html, /already has a keyword/);

  await handleComment({ shop: setup.shopFor(), post, comment: comment("peony <3"), now: () => NOW });
  const page = await h.go("GET", `/admin/posts/${post.id}`);
  assert.match(page.html, /1<\/strong>comments matched[\s\S]*1<\/strong>public replies[\s\S]*1<\/strong>DMs sent/);
  assert.match(page.html, /@emma\.b[\s\S]*peony &lt;3[\s\S]*Yes[\s\S]*Yes/);

  await h.go("POST", `/admin/posts/${post.id}`, { keyword: "PEONIES", product: "Peony bouquet", price: "70", publicReply: "@{username} Check your DMs", dmText: DEFAULT_DM });
  assert.deepEqual([setup.posts.getPost(post.id).keyword, setup.posts.getPost(post.id).price], ["PEONIES", "70"]);
  assert.match((await h.go("GET", `/admin/posts/${post.id}`)).html, /name="link" type="text" maxlength="1000" value=""/, "a saved post without a link stays without one");
  await h.go("POST", `/admin/posts/${post.id}/pause`);
  assert.equal(setup.posts.getPost(post.id).paused, true);
  assert.equal(setup.posts.postWithKeyword("PEONIES"), null, "a paused post's keyword is free");
  await h.go("POST", `/admin/posts/${post.id}/resume`);
  assert.equal(setup.posts.getPost(post.id).paused, false);
  fs.rmSync(h.dir, { recursive: true, force: true });
});

await test("the post form's link finder: search the shop's website, check a pasted link", async () => {
  const setup = shopWithInstagram();
  const h = harness(setup);
  const site = "https://www.example-florist.co.uk";
  const pages = { "/robots.txt": "User-agent: *\nSitemap: https://www.example-florist.co.uk/sitemap.xml",
    "/sitemap.xml": `<urlset><url><loc>${site}/</loc></url><url><loc>${site}/design-1/the-ruby--handtied.htm</loc></url><url><loc>${site}/design-2/pearl-handtied.htm</loc></url></urlset>`,
    "/design-1/the-ruby--handtied.htm": `<title>The Ruby Handtied – buy online</title><meta property="og:image" content="/upload/ruby.jpg"/>` };
  h.ctx.fetch = async (address) => {
    const body = pages[new URL(address).pathname];
    return body ? new Response(body, { status: 200 }) : new Response("", { status: 404 });
  };
  h.ctx.lookup = async () => [{ address: "203.0.113.7", family: 4 }];

  const without = (await h.go("GET", "/admin/posts/new")).html;
  assert.doesNotMatch(without, /id="link-finder"/);
  assert.match(without, /Add your website in <a href="\/admin\/details#about">Shop details<\/a>/);
  assert.match(without, /How do I copy a link\?/);
  assert.equal((await h.go("GET", "/admin/posts/website-pages?q=ruby")).status, 400);

  settings.website = site;
  try {
    const form = (await h.go("GET", "/admin/posts/new")).html;
    assert.match(form, /id="link-finder" hidden[\s\S]*Search your website[\s\S]*Or paste a link[\s\S]*name="link" type="text"/);
    const found = JSON.parse((await h.go("GET", "/admin/posts/website-pages?q=Ruby%20Handtied")).html);
    assert.deepEqual(found.pages[0], { url: `${site}/design-1/the-ruby--handtied.htm`, title: "The Ruby Handtied", image: `${site}/upload/ruby.jpg` });
    assert.deepEqual(found.pages[1], { url: `${site}/design-2/pearl-handtied.htm`, title: "Pearl Handtied", image: null }, "a page that can't be read is titled from its address");
    const preview = JSON.parse((await h.go("GET", `/admin/posts/link-preview?url=${encodeURIComponent("www.example-florist.co.uk/design-1/the-ruby--handtied.htm")}`)).html);
    assert.equal(preview.title, "The Ruby Handtied");
    const missing = JSON.parse((await h.go("GET", `/admin/posts/link-preview?url=${encodeURIComponent(`${site}/nope.htm`)}`)).html);
    assert.match(missing.error, /couldn't open that page \(the website answered 404\)\. Check the link/);
  } finally {
    delete settings.website;
  }
  fs.rmSync(h.dir, { recursive: true, force: true });
});

console.log(`\n${passed} tests passed`);
