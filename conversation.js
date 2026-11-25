// The customer conversation: decides what the shop replies to each incoming message.
// It returns a list of outgoing messages instead of sending them, so the whole
// conversation can be tested offline (see test-conversation.js).
//
// Outgoing messages look like:
//   { kind: "text", body, replyTo? }
//   { kind: "list", body, button, sections, footer? }   (tappable menu, up to 10 rows)
//   { kind: "buttons", body, buttons: [{ id, title }] } (up to 3 reply buttons)
// A text message may also carry cards: { intro, items: [{ title, subtitle, imageUrl, url }], outro },
// which Instagram shows as a swipeable carousel of product cards; WhatsApp sends the text instead.
// The shop's enquiry types (wedding, funeral and its own, enquiry-types.js) ask their questions one at a
// time in the chat (questions.js), on WhatsApp and Instagram alike.
// Messages with `to: "florist"` go to the florist's phone instead of the customer (see florist.js).

import { checkDelivery, findPostcodeInText, normalisePostcode } from "./delivery.js";
import { enquiryAlert, forwardToFlorist } from "./florist.js";
import { enquiryTypesFor, findEnquiryType, fixedIntent, matchEnquiryType } from "./enquiry-types.js";
import { parseFlowCompletion } from "./flows.js";
import { closedMessage, formatOpeningHours, isOpenNow, openMessage, replyWhen } from "./hours.js";
import { activeQuestions, answerQuestion, currentStep, readAnswer, reask, startQuestions, thanksMessage } from "./questions.js";

const HOUR = 60 * 60 * 1000;
const HANDOVER_HOURS = 24;

// The welcome menu: the shop's enquiry types (enquiry-types.js), then the four the menu always has.
// WhatsApp limits: row title 24 chars, description 72, button 20, max 10 rows (6 types + 4 fixed).
const FIXED_ROWS = [
  { id: "delivery", title: "Delivery question", description: "Check delivery to your postcode" },
  { id: "products", title: "Bouquets and prices", description: "Our most popular bouquets" },
  { id: "hours", title: "Opening hours", description: "When we're open and where to find us" },
  { id: "florist", title: "Talk to the florist", description: "Send a message to the team" },
];

export function menuMessage(settings, body) {
  const types = enquiryTypesFor(settings).map((t) => ({ id: t.id, title: t.menuTitle, description: t.menuDescription || "" }));
  return {
    kind: "list",
    body,
    button: "See options",
    footer: `${settings.shopName}, ${settings.town}`,
    sections: [{ title: "How can we help?", rows: [...types, ...FIXED_ROWS] }],
  };
}

// Is this a menu choice (a fixed one, the menu itself, or one of the shop's enquiry types)?
const isMenuChoice = (id, settings) => id === "menu" || FIXED_ROWS.some((r) => r.id === id) || Boolean(findEnquiryType(settings, id));

// What a typed message is asking for. Order matters: the menu and asking for a person first, then the
// shop's enquiry types by their keywords, then delivery, opening hours and bouquets.
export function detectIntent(text, settings = {}) {
  if (!text) return null;
  const fixed = fixedIntent(text);
  if (fixed === "menu" || fixed === "florist") return fixed;
  return matchEnquiryType(text, settings) ?? fixed;
}

function normalise(text) {
  return String(text)
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Finds a product named in the message, e.g. from an "Ask about this bouquet" link.
export function findProductMention(text, settings) {
  if (!text) return null;
  const message = ` ${normalise(text)} `;
  return (settings.products ?? []).find((p) => message.includes(` ${normalise(p.name)} `)) ?? null;
}

// "Hi", "Hello!", "Good morning" carry no information worth forwarding to the florist.
function isJustAGreeting(text) {
  return /^(hi|hello|hey|hiya|morning|afternoon|evening|good (morning|afternoon|evening))\b[\s!.,]*(there)?[\s!.,]*$/i.test(
    text ?? ""
  );
}

function formatPrice(amount) {
  return Number.isInteger(amount) ? `£${amount}` : `£${amount.toFixed(2)}`;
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

// The shop's bouquets as cards (shown on Instagram), if any has a photo or a web page to show.
function bouquetCards(products = [], outro) {
  if (!products.some((p) => p.image || p.url)) return null;
  return {
    intro: "Here are our most popular bouquets. Swipe to see them all:",
    items: products.slice(0, 10).map((p) => ({
      title: `${p.name} · ${formatPrice(p.price)}`,
      subtitle: p.description ?? null,
      imageUrl: p.image ?? null,
      url: p.url ?? null,
    })),
    outro,
  };
}

// After a WhatsApp form (Flow) sent before Flows were removed is submitted.
function thanksFor(type, greetName, when) {
  return type === "wedding"
    ? `Thank you, ${greetName}! We've got your details. If you have any inspiration photos, send them here. One of the team will be in touch ${when}.`
    : `Thank you, ${greetName}. We've got everything we need for now, and one of the team will be in touch ${when}. If there's anything else, just send it here.`;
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
    ? `Thanks, ${greetName}. I've passed this on, and one of the team will be in touch ${when}. Just send anything else here.`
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

  // One of the shop's enquiry types: its questions, in the chat.
  const type = findEnquiryType(settings, id);
  if (type) return startQuestions({ store, from, now, type, whileOpen: open });

  switch (id) {
    case "menu":
      store.clearHandover(from);
      store.setAwaiting(from, null);
      return [menuMessage(settings, "How can we help? Choose an option below.")];

    case "delivery":
      store.setAwaiting(from, "postcode");
      return [{ kind: "text", body: "Of course! What's the delivery postcode? For example: RH12 1EE" }];

    case "products": {
      const lines = (settings.products ?? []).map((p) => `• ${p.name}: ${formatPrice(p.price)}`);
      if (lines.length === 0) {
        return [
          {
            kind: "text",
            body:
              "Every bouquet is made to order. Tell us the occasion, any colours or flowers you love, and your budget, " +
              "and the team will reply with ideas. You can also send your postcode to check delivery.",
          },
        ];
      }
      const outro = "Reply with a bouquet's name to ask about it, or send your postcode to check delivery.";
      return [
        {
          kind: "text",
          body: `Here are our most popular bouquets:\n${lines.join("\n")}\n\n${outro}`,
          cards: bouquetCards(settings.products, outro),
        },
      ];
    }

    case "hours": {
      const status = open ? "We're open now." : `We're closed right now and will reply ${when}.`;
      return [
        {
          kind: "text",
          body: `Our opening hours:\n${formatOpeningHours(settings)}\n\n${status}\n\nYou'll find us at ${settings.collectionAddress}.`,
        },
      ];
    }

    case "florist":
      return [
        {
          kind: "text",
          body: open
            ? `No problem, I've let the team know. Just type your message here and one of us will reply ${when}.`
            : `No problem, I've let the team know. We're closed right now, so we'll reply ${when}. Just type your message here.`,
        },
        ...handOver(ctx, "florist"),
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
  deliveryLookups,
  options = {},
}) {
  const greetingGapHours = options.greetingGapHours ?? 12;
  const name = contact?.profile?.name ?? null;
  const greetName = name ? name.trim().split(/\s+/)[0] : "there";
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

  // Handed over to the team: pass messages to the florist, unless they ask for the menu.
  if (inHandover(state, now) && intent !== "menu") {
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
    // A postcode, or a reply to "What's the delivery postcode?"
    const looksLikePostcode = Boolean(findPostcodeInText(text) || normalisePostcode(text));
    if (state.awaiting === "postcode" || looksLikePostcode) {
      const result = await checkDelivery(text, settings, { lookups: deliveryLookups, now });
      const tryAgain = result.status === "invalid" || result.status === "not_found";
      store.setAwaiting(from, tryAgain ? "postcode" : null);
      return [{ kind: "text", body: result.message, replyTo: message.id }];
    }

    // A message naming one of the bouquets.
    const product = findProductMention(text, settings);
    if (product) {
      const description = product.description ? ` ${product.description}` : "";
      return [
        {
          kind: "buttons",
          body:
            `The ${product.name} is ${formatPrice(product.price)}.${description} ` +
            `We'll check today's flowers and confirm. Would you like it delivered?`,
          buttons: [
            { id: "delivery", title: "Check delivery" },
            { id: "florist", title: "Talk to the florist" },
            { id: "menu", title: "Main menu" },
          ],
        },
        ...forward(ctx, message, text),
      ];
    }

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
