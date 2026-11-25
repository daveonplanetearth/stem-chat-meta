// A fallback for Instagram messages Meta doesn't send as webhooks: every few seconds, ask Meta for each
// connected account's recently updated conversations and pass any new messages through the same
// handling as a webhook (webhook.js), so the assistant, inbox and quiet rule behave the same.
// Messages already saved are skipped by their ID, so it's safe alongside webhooks.
// Set INSTAGRAM_POLL_SECONDS=0 to turn it off once webhooks are proven.
//
// What a webhook says that this can't: which quick reply was tapped. The tap arrives as its text,
// which the conversation reads like a typed answer (menu choices and question options still match).

import { handleEvent } from "./webhook.js";
import { decryptToken } from "./tokens.js";

const ms = (time) => new Date(String(time).replace(/\+0000$/, "Z")).getTime(); // e.g. 2026-11-24T22:12:09+0000

// Builds the webhook-shaped event for one message from the Conversations API.
function eventFor(message, igUserId) {
  const fromShop = String(message.from?.id) === String(igUserId);
  const other = fromShop ? message.to?.data?.[0]?.id : message.from?.id;
  if (!other) return null;
  const attachments = (message.attachments?.data ?? []).map((a) => ({
    type: a.image_data ? "image" : a.video_data ? "video" : a.mime_type?.startsWith("audio") ? "audio" : "file",
    payload: { url: a.image_data?.url ?? a.video_data?.url ?? a.file_url ?? null },
  }));
  return {
    sender: { id: fromShop ? igUserId : other },
    recipient: { id: fromShop ? other : igUserId },
    timestamp: ms(message.created_time),
    message: {
      mid: message.id,
      ...(message.message ? { text: message.message } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(fromShop ? { is_echo: true } : {}),
    },
  };
}

// database, keys, client (createInstagramClient), ctx (the webhook's context, for finding shops),
// now(). Returns { checked, handled }.
export async function pollInstagram({ database, keys, client, ctx, now = () => new Date() }) {
  let checked = 0;
  let handled = 0;
  if (!keys || !client?.conversations) return { checked, handled };
  // Messages are handled like webhooks, but don't count as a webhook having arrived.
  // now: the poll's clock, so a message older than the webhook's ANSWER_WITHIN is saved but not answered.
  const pollCtx = { ...ctx, instagramSeen: undefined, now };

  for (const c of database.activeInstagrams()) {
    if (c.health === "red" || !c.token_encrypted) continue;
    const store = database.forShop(c.shop_id);
    // Only messages after the first poll: past chats aren't answered.
    const since = store.getKv("instagram_polled_until");
    if (!since) {
      store.setKv("instagram_polled_until", now().toISOString());
      continue;
    }
    let token;
    try {
      token = decryptToken({ tokenEncrypted: c.token_encrypted, keyId: c.key_id }, keys, `instagram:${c.shop_id}`);
    } catch (err) {
      console.error(`Instagram poll for shop ${c.shop_id}: ${err.message}`);
      continue;
    }
    checked++;
    const sinceMs = new Date(since).getTime();
    const listed = await client.conversations(c.ig_user_id, token);
    if (!listed.ok) {
      console.warn(`Instagram poll for shop ${c.shop_id}: ${listed.error}`);
      continue;
    }
    const fresh = [];
    for (const conversation of listed.data.data ?? []) {
      if (ms(conversation.updated_time) <= sinceMs) continue;
      const messages = await client.conversationMessages(conversation.id, token);
      if (!messages.ok) {
        console.warn(`Instagram poll for shop ${c.shop_id}: ${messages.error}`);
        continue;
      }
      for (const m of messages.data.messages?.data ?? []) {
        if (ms(m.created_time) > sinceMs) fresh.push(m);
      }
    }
    // Oldest first, as a customer sent them; each through the webhook's handling.
    fresh.sort((a, b) => ms(a.created_time) - ms(b.created_time));
    let latest = sinceMs;
    for (const m of fresh) {
      latest = Math.max(latest, ms(m.created_time));
      const event = eventFor(m, c.ig_user_id);
      if (!event) continue;
      await handleEvent({ object: "instagram", entry: [{ id: c.ig_user_id, messaging: [event] }] }, pollCtx);
      handled++;
    }
    if (latest > sinceMs) store.setKv("instagram_polled_until", new Date(latest).toISOString());
  }
  return { checked, handled };
}
