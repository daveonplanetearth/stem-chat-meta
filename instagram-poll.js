// A fallback for Instagram messages Meta doesn't send as webhooks: every few seconds, ask Meta for each
// connected account's recently updated conversations and pass any new messages through the same
// handling as a webhook (webhook.js), so the assistant, inbox and quiet rule behave the same.
// Messages already saved are skipped by their ID, so it's safe alongside webhooks.
// Set INSTAGRAM_POLL_SECONDS=0 to turn it off.
//
// How often each shop is checked (meta-usage.js, with a state from createPollState): every
// INSTAGRAM_POLL_SECONDS while one of its chats has been active in the last 15 minutes, otherwise every
// minute, and only every 5 minutes once Meta's messages webhooks are seen arriving for it. If a check
// finds a customer's message the webhooks missed, the shop goes back to being checked often for a day.
// Checks slow down or stop when Meta's usage is high (createUsageMonitor); sending never does. While
// stopped only by a high reading, one check every 5 minutes refreshes it (probeDue), so checking
// resumes once Meta's usage falls instead of an hour after the last reading.
//
// What a webhook says that this can't: which quick reply was tapped. The tap arrives as its text,
// which the conversation reads like a typed answer (menu choices and question options still match).

import { ACCESS_OFF, messagesProblem, setMessagesProblem } from "./instagram-connect.js";
import { MISSED_AFTER, WEBHOOK_KEYS, dmPollEvery, isDue, webhooksTrusted } from "./meta-usage.js";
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

// When each shop was first seen and last checked, and its latest conversation update seen.
export const createPollState = () => ({ seen: new Map(), last: new Map(), activity: new Map() });

// database, keys, client (createInstagramClient), ctx (the webhook's context, for finding shops),
// now(). state (createPollState): checks each shop only when due; without it, every shop every time.
// fast: INSTAGRAM_POLL_SECONDS in milliseconds. usage: createUsageMonitor. Returns { checked, handled }.
export async function pollInstagram({ database, keys, client, ctx, now = () => new Date(), state = null, fast = 20 * 1000, usage = null }) {
  let checked = 0;
  let handled = 0;
  if (!keys || !client?.conversations) return { checked, handled };
  // Messages are handled like webhooks, but don't count as a webhook having arrived.
  // now: the poll's clock, so a message older than the webhook's ANSWER_WITHIN is saved but not answered.
  const pollCtx = { ...ctx, instagramSeen: undefined, now };

  let probedApp = false;
  for (const c of database.activeInstagrams()) {
    if (probedApp) break; // one check refreshes the app's usage: the rest wait for it
    if (c.health === "red" || !c.token_encrypted) continue;
    const store = database.forShop(c.shop_id);
    // Only messages after the first poll: past chats aren't answered.
    const since = store.getKv("instagram_polled_until");
    if (!since) {
      store.setKv("instagram_polled_until", now().toISOString());
      continue;
    }
    const keysFor = WEBHOOK_KEYS.messages;
    const trusted = webhooksTrusted({ lastWebhookAt: store.getKv(keysFor.seen), missedAt: store.getKv(keysFor.missed), now: now() });
    if (state) {
      const t = now().getTime();
      const appPaused = usage?.level() === "paused";
      const probe = Boolean(usage?.probeDue?.(appPaused ? null : c.ig_user_id));
      if (appPaused && !probe) break;
      if (!state.seen.has(c.shop_id)) state.seen.set(c.shop_id, t);
      if (probe) {
        usage.probing();
        probedApp = appPaused;
        console.log(`Instagram: checking shop ${c.shop_id} to see if Meta's usage has fallen`);
      } else {
        const every = dmPollEvery({ fast, lastWebhookAt: store.getKv(keysFor.seen), missedAt: store.getKv(keysFor.missed), lastActivityAt: state.activity.get(c.shop_id), now: t }) * (usage?.factor(c.ig_user_id) ?? 1);
        if (!isDue({ id: c.shop_id, last: state.last.get(c.shop_id) ?? null, seen: state.seen.get(c.shop_id), every, now: t })) continue;
      }
      state.last.set(c.shop_id, t);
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
      if (usage?.throttled(listed, c.ig_user_id)) console.warn(`Instagram: Meta's rate limit reached, checking less for a while`);
      if (ACCESS_OFF.test(listed.error ?? "")) setMessagesProblem(store, "access_off", now());
      continue;
    }
    // Meta shows Stem Chat the account's DMs again: the Channels card's warning goes.
    if ((listed.data.data ?? []).length && messagesProblem(store)) {
      setMessagesProblem(store, null);
      console.log(`Instagram: Stem Chat can see shop ${c.shop_id}'s DMs again`);
    }
    const updates = (listed.data.data ?? []).map((conversation) => ms(conversation.updated_time)).filter(Number.isFinite);
    if (state && updates.length) state.activity.set(c.shop_id, Math.max(state.activity.get(c.shop_id) ?? 0, ...updates));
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
    let missed = 0;
    for (const m of fresh) {
      latest = Math.max(latest, ms(m.created_time));
      const event = eventFor(m, c.ig_user_id);
      if (!event) continue;
      // A customer's message that webhooks should have brought already: they aren't working for this shop.
      const fromCustomer = String(m.from?.id) !== String(c.ig_user_id);
      if (trusted && fromCustomer && now() - ms(m.created_time) > MISSED_AFTER && !store.hasMessage(m.id)) missed++;
      await handleEvent({ object: "instagram", entry: [{ id: c.ig_user_id, messaging: [event] }] }, pollCtx);
      handled++;
    }
    if (latest > sinceMs) store.setKv("instagram_polled_until", new Date(latest).toISOString());
    if (missed) {
      store.setKv(keysFor.missed, now().toISOString());
      console.warn(`Instagram: ${missed} message${missed === 1 ? "" : "s"} for shop ${c.shop_id} came by checking, not webhook; checking often again for a day`);
    }
  }
  return { checked, handled };
}
