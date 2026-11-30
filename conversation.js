// The customer conversation: decides what the shop replies to each incoming message.
// It returns a list of outgoing messages instead of sending them, so the whole
// conversation can be tested offline (see test-conversation.js).
//
// Outgoing messages look like:
//   { kind: "text", body, replyTo? }
//   { kind: "list", body, button, sections, footer? }   (tappable menu, up to 10 rows)
//   { kind: "buttons", body, buttons: [{ id, title }] } (up to 3 reply buttons)
//   { kind: "link", body, button, url }                  (one button that opens a web page)
// The shop's enquiry types (wedding, funeral and its own, enquiry-types.js) ask their questions one at a
// time in the chat (questions.js), on WhatsApp and Instagram alike.
// Messages with `to: "florist"` go to the florist's phone instead of the customer (see florist.js).

import { enquiryAlert, forwardToFlorist } from "./florist.js";
import { builtInReply, enquiryTypesFor, MAP_BUTTON, mapLink, findEnquiryType, fixedIntent, matchEnquiryType } from "./enquiry-types.js";
import { parseFlowCompletion } from "./flows.js";
import { closedMessage, fillName, formatOpeningHours, isOpenNow, openMessage, replyWhen } from "./hours.js";
import { activeQuestions, answerQuestion, currentStep, readAnswer, reask, startQuestions, thanksMessage } from "./questions.js";
import { STAFF_REPLY_REASONS } from "./time.js";

const HOUR = 60 * 60 * 1000;
const HANDOVER_HOURS = 24;

// The welcome menu: the shop's enquiry types, in its order, built-in ones included (enquiry-types.js).
// WhatsApp limits: row title 24 chars, description 72, button 20, max 10 rows.
// "Bouquets and prices" was taken off the menu (30 Nov 2026); asking about bouquets or prices gets the
// "made to order" reply below.

export function menuMessage(settings, body) {
  const types = enquiryTypesFor(settings).map((t) => ({ id: t.id, title: t.menuTitle, description: t.menuDescription || "" }));
  return {
    kind: "list",
    body,
    button: "See options",
    footer: settings.shopName,
    sections: [{ title: "How can we help?", rows: types }],
  };
}

// Is this a menu choice (the menu itself, or one of the shop's enquiry types)? "products" is still a
// choice: menus sent before it was removed have it. A type the shop has since removed isn't.
const isMenuChoice = (id, settings) => id === "menu" || id === "products" || Boolean(findEnquiryType(settings, id));

// What a typed message is asking for: the menu first, then the shop's enquiry types by their keywords
// (asking for a person first), then bouquets and prices.
export function detectIntent(text, settings = {}) {
  if (!text) return null;
  const fixed = fixedIntent(text);
  if (fixed === "menu") return fixed;
  return matchEnquiryType(text, settings) ?? fixed;
}

// "Hi", "Hello!", "Good morning" carry no information worth forwarding to the florist.
function isJustAGreeting(text) {
  return /^(hi|hello|hey|hiya|morning|afternoon|evening|good (morning|afternoon|evening))\b[\s!.,]*(there)?[\s!.,]*$/i.test(
    text ?? ""
  );
}

// The id of a tapped menu row or button, if this message is one.
function choiceFrom(message) {
  if (message.type === "interactive") {
    const reply = message.interactive?.list_reply ?? message.interactive?.button_reply;
    return reply ? { id: reply.id, title: reply.title } : null;
  }
  if (message.type === "button") {
    return { id: message.button?.payload, title: message.button?.text };
  }
  return null;
}

function inHandover(state, now) {
  return Boolean(state.handover_until) && now < new Date(state.handover_until);
}

// Link to this customer's conversation in the inbox, if the public address is known.
function inboxLink(options, waId) {
  return options.publicUrl ? `${options.publicUrl.replace(/\/$/, "")}/admin/inbox/${waId}` : null;
}

// After a WhatsApp form (Flow) sent before Flows were removed is submitted.
function thanksFor(type, greetName, when) {
  return fillName(
    type === "wedding"
      ? `Thank you, {name}! We've got your details. If you have any inspiration photos, send them here. One of the team will be in touch ${when}.`
      : `Thank you, {name}. We've got everything we need for now, and one of the team will be in touch ${when}. If there's anything else, just send it here.`,
    greetName
  );
}

// A message while the customer is part-way through an enquiry type's questions.
function answerInChat(ctx, enquiry, { choice, text, message }) {
  const step = currentStep(enquiry);
  const read = step ? readAnswer(enquiry, step, { choice, text, message }) : { stop: "done" };
  if (read.reask) return [reask(ctx.store, enquiry, step)];
  if (!read.stop) {
    const next = answerQuestion(ctx.store, enquiry, read.questionId, read.answer);
    if (next.ask) return [next.ask];
    return finishQuestions(ctx, enquiry.id, { forward: message.type === "image" ? message : null });
  }
  // Off script: what they've told us so far goes to the team, with this message.
  if (read.stop === "long") ctx.store.updateEnquiryDetails(enquiry.id, { ...enquiry.details, message: text });
  return finishQuestions(ctx, enquiry.id, { early: true, forward: read.stop === "media" ? message : null });
}

// The questions are over: thank the customer, hand over to the team, and alert the florist.
function finishQuestions(ctx, enquiryId, { early = false, forward: forwarded = null }) {
  const { settings, store, from, now, options, name, greetName } = ctx;
  const enquiry = store.getEnquiry(enquiryId);
  const when = replyWhen(settings, now);
  store.setAwaiting(from, null);
  store.setHandover(from, enquiry.type, new Date(now.getTime() + HANDOVER_HOURS * HOUR));
  const thanks = early
    ? fillName(`Thanks, {name}. I've passed this on, and one of the team will be in touch ${when}. Just send anything else here.`, greetName)
    : thanksMessage(enquiry, { name: greetName, when });
  const replies = [{ kind: "text", body: thanks }];
  if (options.floristEnabled) {
    const note = early ? "They stopped part-way through the questions." : undefined;
    replies.push(enquiryAlert({ enquiry, name, waId: from, note, inboxUrl: inboxLink(options, from) }));
    if (forwarded) replies.push(forwardToFlorist({ message: forwarded, name, waId: from, enquiryId }));
  }
  return replies;
}

// Starts a handover to the team: records an enquiry (so the inbox shows it needs a reply)
// and alerts the florist's phone if the relay is switched on.
function handOver(ctx, type, note) {
  const { store, from, now, name, options } = ctx;
  store.setHandover(from, type, new Date(now.getTime() + HANDOVER_HOURS * HOUR));
  store.setAwaiting(from, null);
  const id = store.createEnquiry({ waId: from, type, at: now, whileOpen: isOpenNow(ctx.settings, now) });
  if (!options.floristEnabled) return [];
  return [enquiryAlert({ enquiry: store.getEnquiry(id), name, waId: from, note, inboxUrl: inboxLink(options, from) })];
}

// Passes a customer's message to the team: attaches it to their open enquiry (for the inbox),
// and forwards it to the florist's phone if the relay is switched on.
// A customer answering a comment keyword's DM (keywords.js) is handed over with reason "post:<id>":
// their enquiry is titled after the post's keyword.
function forward(ctx, message, text, reason = null) {
  const { store, from, now, name, options } = ctx;
  const post = reason?.startsWith("post:") ? store.posts?.getPost(reason.slice(5)) : null;
  const { enquiry, created } = store.getOrCreateOpenEnquiry(from, post ? "post" : "general", now, isOpenNow(ctx.settings, now));
  if (post && created) {
    store.updateEnquiryDetails(enquiry.id, { title: `Comment ${post.keyword}`, postId: post.id, lastMessage: text ?? null });
  } else if ((enquiry.type === "general" || enquiry.type === "post") && text) {
    store.updateEnquiryDetails(enquiry.id, { ...enquiry.details, lastMessage: text });
  }
  if (!options.floristEnabled) return [];
  return [forwardToFlorist({ message, name, waId: from, enquiryId: enquiry.id })];
}

// Replies for each menu choice (also used when a typed message matches a keyword).
async function replyToChoice(id, ctx) {
  const { settings, store, from, now } = ctx;
  const when = replyWhen(settings, now);
  const open = isOpenNow(settings, now);

  // One of the shop's enquiry types: a built-in one's job, or its questions, in the chat.
  const type = findEnquiryType(settings, id);
  if (type?.action) {
    const body = builtInReply(type, { open, name: ctx.greetName, when, hours: formatOpeningHours(settings), address: settings.collectionAddress });
    // Opening hours: an "Open in Google Maps" button, if the shop wants it and its address has a postcode.
    const url = type.action === "hours" && type.mapButton !== false ? mapLink(settings.collectionAddress) : null;
    const reply = url ? { kind: "link", body, button: MAP_BUTTON, url } : { kind: "text", body };
    return [reply, ...(type.action === "florist" ? handOver(ctx, "florist") : [])];
  }
  if (type) return startQuestions({ store, from, now, type, whileOpen: open });

  switch (id) {
    case "menu":
      store.clearHandover(from);
      store.setAwaiting(from, null);
      return [menuMessage(settings, "How can we help? Choose an option below.")];

    // Asking about bouquets or prices (or an old menu's "Bouquets and prices").
    case "products":
      return [
        {
          kind: "text",
          body:
            "Every bouquet is made to order. Tell us the occasion, any colours or flowers you love, and your budget, " +
            "and the team will reply with ideas.",
        },
      ];

    default:
      return [];
  }
}

export async function handleIncoming({
  message,
  contact,
  settings,
  store,
  now = new Date(),
  options = {},
}) {
  const greetingGapHours = options.greetingGapHours ?? 12;
  const name = contact?.profile?.name ?? null;
  // The customer's first name, or null if not known: messages then leave it out (fillName in hours.js).
  const greetName = name?.trim() ? name.trim().split(/\s+/)[0] : null;
  const from = message.from;
  const text = message.type === "text" ? message.text.body.trim() : null;
  const choice = choiceFrom(message);

  // Save the message. Meta sometimes sends the same webhook twice: ignore repeats.
  const formSent = message.interactive?.type === "nfm_reply" ? "Sent the enquiry form" : null;
  const isNew = store.saveMessage({
    id: message.id,
    waId: from,
    direction: "in",
    type: message.type,
    body: text ?? choice?.title ?? formSent ?? message.image?.caption ?? null,
    at: now,
    sender: "customer",
    mediaId: message.image?.id ?? null,
  });
  if (!isNew) return [];
  store.upsertCustomer(from, name, now);
  const knownName = store.customerName(from);

  // Switched off in the Admin Console: keep the message, but don't reply or alert anyone.
  if (options.enabled === false) return [];

  // Test mode: "reset" clears this customer's conversation state.
  if (options.allowReset && text?.toLowerCase() === "reset") {
    store.resetConversation(from);
    return [{ kind: "text", body: "Conversation reset (test mode). Send any message to start again." }];
  }

  const state = store.getState(from);
  const ctx = { settings, store, from, now, options, name: knownName, greetName };

  // A submitted wedding or funeral form.
  const completed = parseFlowCompletion(message);
  if (completed) {
    const thanks = thanksFor(completed.type, greetName, replyWhen(settings, now));

    store.setHandover(from, completed.type, new Date(now.getTime() + HANDOVER_HOURS * HOUR));
    store.setAwaiting(from, null);
    const replies = [{ kind: "text", body: thanks }];
    const id = store.createEnquiry({
      waId: from,
      type: completed.type,
      details: completed.details,
      at: now,
      whileOpen: isOpenNow(settings, now),
    });
    if (options.floristEnabled) {
      replies.push(
        enquiryAlert({ enquiry: store.getEnquiry(id), name: knownName, waId: from, inboxUrl: inboxLink(options, from) })
      );
    }
    return replies;
  }

  const intent = choice?.id ?? detectIntent(text, settings);

  // Handed over to the team: pass messages to the florist, unless they ask for the menu. Once the shop
  // has replied, even the menu doesn't wake the assistant: only Hand back in the inbox does.
  if (inHandover(state, now) && (intent !== "menu" || STAFF_REPLY_REASONS.has(state.handover_reason))) {
    return forward(ctx, message, text, state.handover_reason);
  }

  // Part-way through the wedding or funeral questions. "menu" or an older menu's tap ends them.
  const questions = activeQuestions(store, state, now);
  if (state.awaiting?.startsWith("questions:") && !questions) store.setAwaiting(from, null);
  if (questions) {
    if (intent === "menu" || (choice && isMenuChoice(choice.id, settings))) store.setAwaiting(from, null);
    else return answerInChat(ctx, questions, { choice, text, message });
  }

  // A tapped menu row or button.
  if (choice && isMenuChoice(choice.id, settings)) {
    return replyToChoice(choice.id, ctx);
  }

  if (text !== null) {
    // A typed message matching a keyword.
    if (intent) {
      return replyToChoice(intent, ctx);
    }
  }

  // Start of a conversation: greet them with the menu.
  const greetingDue =
    !state.last_greeting_at || now - new Date(state.last_greeting_at) >= greetingGapHours * HOUR;
  if (greetingDue) {
    store.markGreeted(from, now);
    const open = isOpenNow(settings, now);
    const body = open ? openMessage(settings, greetName) : closedMessage(settings, greetName, now);
    const replies = [menuMessage(settings, body)];
    // If their first message says something useful, pass it on too.
    if (message.type !== "text" || !isJustAGreeting(text)) {
      replies.push(...forward(ctx, message, text));
    }
    return replies;
  }

  // Mid-conversation, nothing matched: pass it to the team.
  return forward(ctx, message, text);
}
