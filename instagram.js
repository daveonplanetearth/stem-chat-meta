// Instagram direct messages, through Meta's Instagram API with Unified Login (see the Instagram PRD).
// - createInstagramClient: the login link (a Facebook Login for Business configuration, like WhatsApp's
//   Embedded Signup), swapping the code for the client's token, finding their Instagram account,
//   webhook subscription, customer profiles and sending. All on graph.facebook.com with the same Meta
//   app ID and secret as WhatsApp. fetch is replaceable in tests. INSTAGRAM_LOGIN=instagram uses
//   Instagram Login instead (instagram-login.js), with the same calls on graph.instagram.com.
// - toInstagramMessages / readInstagramEvent: turn the conversation's messages (conversation.js) into
//   Instagram's, and Instagram's webhook events into the WhatsApp-shaped messages the conversation reads.
// - createInstagramSender: sends one shop's replies, keeping to Instagram's reply windows.
//
// Instagram customers are keyed "ig-<Instagram-scoped ID>" wherever WhatsApp customers have their number.

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export const STANDARD_WINDOW = DAY; // the assistant, and anyone, within 24 hours of the customer's last message
export const HUMAN_AGENT_WINDOW = 7 * DAY; // people only, with the Human Agent tag
export const SUBSCRIBED_FIELDS = ["messages", "comments"];
// What comment keywords need on top of messaging (the Comment keywords PRD).
export const POST_PERMISSIONS = ["instagram_content_publish", "instagram_manage_comments"];

export const isInstagramKey = (key) => String(key ?? "").startsWith("ig-");
export const instagramKey = (igsid) => `ig-${igsid}`;
export const igsidOf = (key) => String(key).slice(3);

// --- Meta's API ---

// Calls Meta and reads its answer: { ok, data, error, code, subcode, requestId, retryable }.
// onResponse(headers, reply): after every answer from Meta, for its usage headers (meta-usage.js).
export function createMetaCaller({ fetch = globalThis.fetch, onResponse = null } = {}) {
  async function readReply(response) {
    const data = await response.json().catch(() => ({}));
    if (response.ok && !data.error) return { ok: true, data, error: null };
    // Graph API errors are { error: { message, code } }; Instagram's login ones { error_type, code, error_message }.
    const e = data.error && typeof data.error === "object" ? data.error : { message: data.error_message ?? (typeof data.error === "string" ? data.error : undefined), code: data.code ?? null };
    const code = e.code ?? null;
    return {
      ok: false,
      data,
      code,
      subcode: e.error_subcode ?? null,
      requestId: e.fbtrace_id ?? null,
      error: `${e.message ?? `HTTP ${response.status}`}${code ? ` (code ${code})` : ""}`,
      retryable: response.status >= 500 || e.is_transient === true,
    };
  }
  return async function call(url, init = {}) {
    let response;
    try {
      response = await fetch(url, init);
    } catch (err) {
      return { ok: false, data: null, error: `Couldn't reach Meta: ${err.cause?.code ?? err.message}`, retryable: true };
    }
    const reply = await readReply(response);
    try {
      onResponse?.(response.headers, reply);
    } catch (err) {
      console.error("Reading Meta's usage failed:", err);
    }
    return reply;
  };
}

// Subscribing to Stem Chat's webhook fields with to(fields). A token without the comments permission
// (connected before comment keywords) can't have "comments", so it's subscribed to the rest.
export async function subscribeFields(to) {
  const reply = await to(SUBSCRIBED_FIELDS);
  if (reply.ok || !/instagram_(business_)?manage_comments/.test(reply.error ?? "")) return reply;
  const messagesOnly = await to(SUBSCRIBED_FIELDS.filter((f) => f !== "comments"));
  return messagesOnly.ok ? { ...messagesOnly, withoutComments: true } : messagesOnly;
}

// --- A customer's photo ---
// Instagram gives a photo as a link to Meta's servers that stops working after a while, so the inbox
// keeps its own copy (store.savePhoto). Only Meta's image servers, only images, at most 5 MB.
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const PHOTO_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const PHOTO_HOSTS = /(^|\.)(fbsbx\.com|fbcdn\.net|cdninstagram\.com)$/;
export const isPhotoUrl = (url) => {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && PHOTO_HOSTS.test(u.hostname);
  } catch {
    return false;
  }
};

// Returns { bytes, mimeType }, or null if it isn't a photo Stem Chat will keep (with a reason logged).
export async function downloadPhoto(url, { fetch = globalThis.fetch, timeoutMs = 15000 } = {}) {
  if (!isPhotoUrl(url)) {
    console.warn("Instagram photo not kept: its link isn't on Meta's servers");
    return null;
  }
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const mimeType = String(response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (!response.ok || !PHOTO_TYPES.has(mimeType) || declared > MAX_PHOTO_BYTES || !isPhotoUrl(response.url || url)) {
      await response.body?.cancel?.().catch(() => {});
      console.warn(`Instagram photo not kept: HTTP ${response.status}, ${mimeType || "no type"}, ${declared || "unknown"} bytes`);
      return null;
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length === 0 || bytes.length > MAX_PHOTO_BYTES) {
      console.warn(`Instagram photo not kept: ${bytes.length} bytes`);
      return null;
    }
    return { bytes, mimeType };
  } catch (err) {
    console.warn(`Instagram photo not kept: ${err.name === "TimeoutError" ? "timed out" : err.message}`);
    return null;
  }
}

// The calls that are the same with either login: graph(path, token, init) is graph.facebook.com
// (Unified Login, here) or graph.instagram.com (Instagram Login, instagram-login.js).
export function instagramCalls(graph, { fetch = globalThis.fetch } = {}) {
  const post = (path, token, body) =>
    graph(path, token, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return {
    // A customer's photo from its link (not a Graph API call, so no token).
    photo: (url) => downloadPhoto(url, { fetch }),
    // An Instagram account's name and picture.
    account: (igId, token) => graph(`/${encodeURIComponent(igId)}?fields=username,name,profile_picture_url`, token),

    // A customer's name and handle (only for people who have messaged the account).
    profile: (igsid, token) => graph(`/${encodeURIComponent(igsid)}?fields=name,username`, token),

    // The account's conversations, most recently updated first: [{ id, updated_time }].
    conversations: (igId, token) =>
      graph(`/${encodeURIComponent(igId)}/conversations?platform=instagram&fields=id,updated_time&limit=10`, token),

    // A conversation's latest messages, newest first: [{ id, created_time, from, to, message, attachments }].
    conversationMessages: (conversationId, token) =>
      graph(`/${encodeURIComponent(conversationId)}?fields=messages.limit(20){id,created_time,from,to,message,attachments}`, token),

    // --- Comment keywords: posts and their comments ---

    // The account's most recent posts, newest first.
    recentMedia: (igId, token, limit = 25) =>
      graph(`/${encodeURIComponent(igId)}/media?fields=id,caption,media_type,media_url,thumbnail_url,permalink,timestamp&limit=${limit}`, token),

    // One post.
    media: (mediaId, token) =>
      graph(`/${encodeURIComponent(mediaId)}?fields=id,caption,media_type,media_url,thumbnail_url,permalink,timestamp`, token),

    // A post's comments, newest first, with their replies: [{ id, text, timestamp, from: { id, username }, replies }].
    comments: (mediaId, token) =>
      graph(
        `/${encodeURIComponent(mediaId)}/comments?fields=id,text,timestamp,username,from,replies{id,text,timestamp,username,from}&limit=50`,
        token
      ),

    // A public reply under a comment. Returns { id }.
    replyToComment: (commentId, token, message) => post(`/${encodeURIComponent(commentId)}/replies`, token, { message }),

    // A private reply: a DM to the person who wrote the comment (one per comment, within 7 days).
    // message: its text, or a message object (e.g. from buttonMessage).
    privateReply: (igId, token, commentId, message) =>
      post(`/${encodeURIComponent(igId)}/messages`, token, { recipient: { comment_id: commentId }, message: typeof message === "string" ? { text: message } : message }),

    // Publishing a photo: a container from a public JPEG URL, its status, then publishing it.
    createMedia: (igId, token, { imageUrl, caption }) => post(`/${encodeURIComponent(igId)}/media`, token, { image_url: imageUrl, caption }),
    containerStatus: (containerId, token) => graph(`/${encodeURIComponent(containerId)}?fields=status_code,status`, token),
    publishMedia: (igId, token, creationId) => post(`/${encodeURIComponent(igId)}/media_publish`, token, { creation_id: creationId }),
    // How many posts the account has published through the API in the last 24 hours, and its limit.
    publishingLimit: (igId, token) => graph(`/${encodeURIComponent(igId)}/content_publishing_limit?fields=quota_usage,config`, token),

    send: (igId, token, body) => post(`/${encodeURIComponent(igId)}/messages`, token, body),
  };
}

// appId and appSecret: the Meta app's (META_APP_ID, APP_SECRET), as for WhatsApp. configId: the
// configuration made under Use cases > Manage messaging & content on Instagram > API setup with
// Unified login (INSTAGRAM_CONFIG_ID). Its permissions: instagram_basic and instagram_manage_messages,
// and for comment keywords instagram_content_publish and instagram_manage_comments.
// onResponse(headers, reply): after every answer from Meta, for its usage headers (meta-usage.js).
export function createInstagramClient({ appId, appSecret, configId, graphVersion = "v27.0", fetch = globalThis.fetch, onResponse = null }) {
  const call = createMetaCaller({ fetch, onResponse });
  const graph = (path, token, init = {}) =>
    call(`https://graph.facebook.com/${graphVersion}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
    });

  return {
    login: "unified",
    configured: Boolean(appId && appSecret && configId),
    ...instagramCalls(graph, { fetch }),

    // Where the Connect Instagram button sends the owner: Meta's login, where they log in with
    // Instagram or Facebook, choose their business portfolio and Instagram account, and approve.
    // prompt=login always offers both Instagram and Facebook. state comes back on the redirect.
    authorizeUrl({ redirectUri, state }) {
      const params = new URLSearchParams({ client_id: appId, config_id: configId, redirect_uri: redirectUri, response_type: "code", prompt: "login", state });
      return `https://www.facebook.com/${graphVersion}/dialog/oauth?${params}`;
    },

    // The code from the redirect → the client's Business Integration System User access token. It
    // belongs to their business portfolio, not the person who logged in.
    exchangeCode(code, redirectUri) {
      const params = new URLSearchParams({ client_id: appId, client_secret: appSecret, redirect_uri: redirectUri, code });
      return call(`https://graph.facebook.com/${graphVersion}/oauth/access_token?${params}`);
    },

    // The client's business portfolio ID (for managing the token later).
    business: (token) => graph("/me?fields=client_business_id", token),

    // The Instagram accounts the client shared: [{ id, username }].
    accounts: (token) => graph("/me/assigned_instagram_accounts?fields=id,username", token),

    // Subscribes the account to Stem Chat's webhook fields.
    subscribe: (igId, token) =>
      subscribeFields((fields) => graph(`/${encodeURIComponent(igId)}/subscribed_apps?subscribed_fields=${fields.join(",")}`, token, { method: "POST" })),

    unsubscribe: (igId, token) => graph(`/${encodeURIComponent(igId)}/subscribed_apps`, token, { method: "DELETE" }),

    // What a token was granted: { scopes: [...] }, asked with the app's own token.
    permissions: (token) =>
      call(`https://graph.facebook.com/${graphVersion}/debug_token?input_token=${encodeURIComponent(token)}`, {
        headers: { Authorization: `Bearer ${appId}|${appSecret}` },
      }),
  };
}

// --- The conversation's messages → Instagram's ---

const MAX_TEXT_BYTES = 1000;
const MAX_QUICK_REPLIES = 13;
const BUTTON_TEXT = 640; // a button template's text
const QUICK_REPLY_TITLE = 20;
// WhatsApp's titles that don't fit Instagram's 20 characters.
const SHORT_TITLES = { "Not sure, please advise": "Not sure" };

export function quickReplyTitle(title) {
  const short = SHORT_TITLES[title] ?? String(title);
  return short.length <= QUICK_REPLY_TITLE ? short : `${short.slice(0, QUICK_REPLY_TITLE - 1)}…`;
}

// Splits text into pieces of at most 1000 bytes, at line breaks where possible.
function splitText(text) {
  const pieces = [];
  let current = "";
  for (const line of String(text).split("\n")) {
    const next = current ? `${current}\n${line}` : line;
    if (Buffer.byteLength(next) <= MAX_TEXT_BYTES) {
      current = next;
      continue;
    }
    if (current) pieces.push(current);
    current = line;
    while (Buffer.byteLength(current) > MAX_TEXT_BYTES) {
      let cut = current.length;
      while (Buffer.byteLength(current.slice(0, cut)) > MAX_TEXT_BYTES) cut = Math.floor(cut * 0.9);
      pieces.push(current.slice(0, cut));
      current = current.slice(cut);
    }
  }
  if (current) pieces.push(current);
  return pieces.length ? pieces : [""];
}

// Returns Instagram message objects to send in order, or null for kinds Instagram doesn't have
// (Flows, WhatsApp templates) and photos (not sent to Instagram yet).
export function toInstagramMessages(reply) {
  // Text with a button that opens a web page: the last piece of the text carries the button.
  if (reply.kind === "link") {
    const pieces = splitText(reply.body ?? "");
    const last = pieces.pop();
    const label = quickReplyTitle(reply.button);
    const fits = last && last.length <= BUTTON_TEXT;
    return [
      ...pieces.map((text) => ({ text })),
      ...(fits ? [] : last ? [{ text: last }] : []),
      buttonMessage(fits ? last : "Here's the link.", label, reply.url),
    ];
  }
  const choices =
    reply.kind === "list" ? reply.sections.flatMap((s) => s.rows) : reply.kind === "buttons" ? reply.buttons : null;
  if (reply.kind !== "text" && !choices) return null;
  const pieces = splitText(reply.body ?? "");
  const messages = pieces.map((text) => ({ text }));
  if (choices?.length) {
    messages[messages.length - 1].quick_replies = choices.slice(0, MAX_QUICK_REPLIES).map((c) => ({
      content_type: "text",
      title: quickReplyTitle(c.title),
      payload: c.id,
    }));
  }
  return messages;
}

// --- Instagram's webhook events → what Stem Chat does with them ---

// Only emoji (and spaces): hearts, thumbs up, "😍". Saved but never answered.
const JUST_EMOJI = /^[\p{Extended_Pictographic}\p{Emoji_Component}‍️\s]+$/u;
const ATTACHMENT_TYPES = { image: "image", video: "video", audio: "audio", file: "document" };
const ATTACHMENT_LABELS = {
  story_mention: "📣 Mentioned you in their story",
  share: "🔗 Shared a post",
  ig_reel: "🎬 Shared a reel",
  reel: "🎬 Shared a reel",
  ig_post: "🔗 Shared a post",
};

// Instagram's timestamps are milliseconds; Meta's reference only says "integer", so seconds are allowed for.
const toDate = (timestamp) => {
  const n = Number(timestamp);
  if (!n) return new Date();
  return new Date(n < 1e12 ? n * 1000 : n);
};

// The events Stem Chat reads, from either shape Meta documents: entry[].messaging[] (Meta's examples)
// or entry[].changes[] with { field, value } (the webhook reference), whose value is the same event.
export const MESSAGING_FIELDS = new Set(["messages", "messaging_postbacks", "messaging_seen", "messaging_referral", "message_reactions", "message_edit"]);
export function instagramEvents(entry) {
  const fromChanges = (entry.changes ?? []).filter((c) => MESSAGING_FIELDS.has(c.field) && c.value).map((c) => c.value);
  return [...(entry.messaging ?? []), ...fromChanges];
}

// One entry.messaging[] event. Returns
//   { kind: "message", from, message, body, answer, at }  a customer's message. message is WhatsApp-shaped
//       for conversation.js; answer false means save it but don't reply (emoji, story mentions, shares)
//   { kind: "echo", to, id, body, at }  a message the shop's account sent (from Stem Chat or the Instagram app)
//   { kind: "ignore" }  reactions, read receipts, deleted or unsupported messages
export function readInstagramEvent(event) {
  const read = readEvent(event);
  // When the customer sent it, so old messages (caught up after an outage) aren't answered.
  if (read.kind === "message") read.at = toDate(event.timestamp);
  return read;
}

function readEvent(event) {
  const at = toDate(event.timestamp);
  const m = event.message;

  if (m?.is_echo) {
    // text: exactly what was sent (to match our own messages); body: what the inbox shows.
    return { kind: "echo", to: instagramKey(event.recipient?.id), id: m.mid, text: m.text ?? null, body: m.text ?? (m.attachments?.length ? "📷 Photo" : null), at };
  }

  const from = event.sender?.id ? instagramKey(event.sender.id) : null;
  if (!from) return { kind: "ignore" };

  // is_self: something the shop's own account did (e.g. tapping its own button).
  if (event.postback?.is_self || event.is_self) return { kind: "ignore" };

  if (event.postback) {
    const { mid, title, payload } = event.postback;
    return {
      kind: "message",
      from,
      body: title ?? null,
      answer: true,
      message: { from, id: mid ?? `ig-postback-${event.timestamp}`, type: "interactive", interactive: { type: "button_reply", button_reply: { id: payload, title } } },
    };
  }

  if (!m || m.is_deleted || m.is_unsupported || !m.mid) return { kind: "ignore" };

  if (m.quick_reply?.payload) {
    return {
      kind: "message",
      from,
      body: m.text ?? null,
      answer: true,
      message: { from, id: m.mid, type: "interactive", interactive: { type: "button_reply", button_reply: { id: m.quick_reply.payload, title: m.text } } },
    };
  }

  const attachment = m.attachments?.[0];
  if (attachment) {
    const type = ATTACHMENT_TYPES[attachment.type];
    if (type) {
      // Photos and videos are passed to the conversation, which hands them to the team.
      return {
        kind: "message",
        from,
        body: m.text ?? null,
        answer: true,
        message: { from, id: m.mid, type, [type]: { caption: m.text ?? undefined, url: attachment.payload?.url ?? null } },
      };
    }
    return { kind: "message", from, body: ATTACHMENT_LABELS[attachment.type] ?? "Sent an attachment", answer: false, message: { from, id: m.mid, type: attachment.type } };
  }

  const text = String(m.text ?? "").trim();
  if (!text) return { kind: "ignore" };
  const storyReply = Boolean(m.reply_to?.story);
  return {
    kind: "message",
    from,
    body: storyReply ? `↩️ Replied to your story: ${text}` : text,
    answer: !JUST_EMOJI.test(text),
    message: { from, id: m.mid, type: "text", text: { body: text } },
  };
}

// A message with text and one button that opens a web page in Instagram's browser (Meta's button
// template). The text can be up to 640 characters and the label up to 20.
export const buttonMessage = (text, label, url) => ({
  attachment: { type: "template", payload: { template_type: "button", text, buttons: [{ type: "web_url", url, title: label }] } },
});

// --- Telling our own messages' echoes from replies typed in the Instagram app ---

// Instagram echoes every message the account sends, including Stem Chat's, sometimes before the send
// call has returned its message ID. So each message is expected just before it's sent, and its echo
// is claimed by matching the customer and text within ten minutes.
const pendingEchoes = new Map();
// Long enough for the fallback that fetches messages (instagram-poll.js) to see our own messages too.
const ECHO_WAIT = 10 * 60 * 1000;

// text: what the echo will say, or a list of what it may say (a button message's echo may come with its
// text or with none, depending on whether Meta sends it as a webhook or the fallback fetches it).
export function expectEcho(igUserId, to, text, now = Date.now()) {
  const key = `${igUserId}:${to}`;
  const list = (pendingEchoes.get(key) ?? []).filter((p) => now - p.at < ECHO_WAIT);
  list.push({ texts: (Array.isArray(text) ? text : [text]).map((t) => t ?? null), at: now });
  pendingEchoes.set(key, list);
}

export function claimEcho(igUserId, to, text, now = Date.now()) {
  const key = `${igUserId}:${to}`;
  const list = (pendingEchoes.get(key) ?? []).filter((p) => now - p.at < ECHO_WAIT);
  const i = list.findIndex((p) => p.texts.includes(text ?? null));
  if (i >= 0) list.splice(i, 1);
  if (list.length) pendingEchoes.set(key, list);
  else pendingEchoes.delete(key);
  return i >= 0;
}

// --- Reply windows ---

// How long the team can still reply: 7 days after the customer's last message (24 hours of it
// without the Human Agent tag). The assistant only ever uses the first 24 hours.
export function instagramWindow(lastInbound, now = new Date()) {
  if (!lastInbound) return { open: false, remainingMinutes: 0, humanAgent: false };
  const age = now - new Date(lastInbound);
  const remaining = HUMAN_AGENT_WINDOW - age;
  return { open: remaining > 0, remainingMinutes: Math.max(0, Math.floor(remaining / 60000)), humanAgent: age >= STANDARD_WINDOW };
}

// --- Sending for one shop ---

// client: from createInstagramClient. igUserId and accessToken: the shop's account, or null if it
// has none connected. now: replaceable in tests.
export function createInstagramSender({ store, igUserId, accessToken, client, now = () => new Date() }) {
  // Sends one of the conversation's or the inbox's messages to an "ig-" customer. Returns { ok, id }.
  async function sendOutgoing(reply, to) {
    if (!igUserId || !accessToken || !client) return { ok: false, error: "not_connected" };
    const messages = toInstagramMessages(reply);
    if (!messages) {
      console.warn(`Not sent to Instagram: ${reply.kind} messages aren't supported there`);
      return { ok: false, error: "not_supported" };
    }
    const lastInbound = store.lastInboundAt(to);
    const age = lastInbound ? now() - lastInbound : Infinity;
    const byPerson = reply.sender === "team";
    if (age >= HUMAN_AGENT_WINDOW || (age >= STANDARD_WINDOW && !byPerson)) {
      console.warn(`Not sent to ${to}: Instagram's reply window has closed`);
      return { ok: false, error: "window_closed" };
    }
    const tag = age >= STANDARD_WINDOW ? { messaging_type: "MESSAGE_TAG", tag: "HUMAN_AGENT" } : {};

    let firstId = null;
    for (const message of messages) {
      const text = message.text ?? message.attachment?.payload?.text ?? null;
      // A button message's echo may come with its text or without (as for comment keyword DMs).
      expectEcho(igUserId, to, message.attachment ? [text, null] : text);
      const sent = await client.send(igUserId, accessToken, { recipient: { id: igsidOf(to) }, message, ...tag });
      if (!sent.ok) {
        console.error(`Instagram send failed to ${to}: ${sent.error}`);
        return { ok: false, error: "send_failed", code: sent.code ?? null };
      }
      const id = sent.data.message_id ?? `ig-out-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      firstId ??= id;
      store.saveMessage({ id, waId: to, direction: "out", type: reply.kind, body: text, sender: reply.sender ?? "assistant" });
    }
    console.log(`Sent ${reply.kind} to ${to} on Instagram${tag.tag ? " (Human Agent)" : ""}`);
    return { ok: true, id: firstId };
  }

  // Keeps a copy of a customer's photo for the inbox. Returns true if it was kept.
  async function keepPhoto(messageId, url) {
    if (!client?.photo || !url) return false;
    const photo = await client.photo(url).catch(() => null);
    return photo ? store.savePhoto(messageId, photo) : false;
  }

  // The customer's name and Instagram handle, or {} if Instagram won't say.
  async function profile(to) {
    if (!igUserId || !accessToken || !client) return {};
    const reply = await client.profile(igsidOf(to), accessToken);
    return reply.ok ? { name: reply.data.name ?? null, username: reply.data.username ?? null } : {};
  }

  return { sendOutgoing, profile, keepPhoto };
}
