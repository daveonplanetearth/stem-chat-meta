// The florist's side of the demo (the "relay"):
// - alerts and forwarded customer messages sent to the florist's phone
// - the florist's replies, relayed back to the right customer from the shop number
//
// The florist answers a customer by replying to (quoting) any alert or forwarded message
// about them: swipe right on the message in WhatsApp, or long-press and tap Reply.

import { describeEnquiry, enquiryLabel, shortSummary } from "./flows.js";
import { quietUntil } from "./time.js";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

// "447700900001" -> "+44 7700 900001"
export function formatPhone(waId) {
  const digits = String(waId).replace(/\D/g, "");
  if (digits.startsWith("44") && digits.length === 12) {
    return `+44 ${digits.slice(2, 6)} ${digits.slice(6)}`;
  }
  return `+${digits}`;
}

function firstName(name) {
  return String(name ?? "the customer").split(" ")[0];
}

// An alert about a new enquiry. If the florist's 24-hour window has closed,
// the server sends the approved alert template instead, using templateFallback.
export function enquiryAlert({ enquiry, name, waId, note, inboxUrl }) {
  const label = enquiryLabel(enquiry.type, enquiry.details);
  const details = describeEnquiry(enquiry.details);
  const lines = [`🔔 ${label}`, `From: ${name ?? "Customer"} (${formatPhone(waId)})`, ...details];
  if (note) lines.push("", note);
  lines.push("", `Reply to this message to answer ${firstName(name)}.`);
  if (inboxUrl) lines.push(`Or open the inbox: ${inboxUrl}`);

  return {
    kind: "text",
    to: "florist",
    body: lines.join("\n"),
    relay: { customer: waId, enquiryId: enquiry.id },
    templateFallback: { params: [label, name ?? formatPhone(waId), shortSummary(enquiry.type, enquiry.details)] },
  };
}

// Passes a customer's message on to the florist.
export function forwardToFlorist({ message, name, waId, enquiryId }) {
  const who = name ?? formatPhone(waId);
  const relay = { customer: waId, enquiryId };

  if (message.type === "text") {
    return {
      kind: "text",
      to: "florist",
      body: `💬 ${who}: ${message.text.body}`,
      relay,
      templateFallback: { params: ["Message", who, message.text.body.slice(0, 60)] },
    };
  }

  if (message.type === "image") {
    return {
      kind: "image",
      to: "florist",
      mediaId: message.image.id,
      caption: `📷 ${who}${message.image.caption ? `: ${message.image.caption}` : " sent a photo"}`,
      relay,
      templateFallback: { params: ["Photo", who, "sent a photo"] },
    };
  }

  const what = { audio: "a voice note", video: "a video", document: "a document", sticker: "a sticker", location: "a location" };
  return {
    kind: "text",
    to: "florist",
    body: `💬 ${who} sent ${what[message.type] ?? `a ${message.type} message`}. The demo can't forward this type yet, so you may need to ask them to type it instead.`,
    relay,
    templateFallback: { params: ["Message", who, `sent ${what[message.type] ?? "a message"}`] },
  };
}

function isWithinWindow(lastInbound, now) {
  return Boolean(lastInbound) && now - lastInbound < DAY;
}

const FLORIST_HELP =
  "To answer a customer, reply to one of their messages here: swipe right on it (or long-press and tap Reply), then type your answer or send a photo.\n\n" +
  "Send \"list\" to see open enquiries.";

// Handles a message sent by the florist's phone to the shop number.
export function handleFloristMessage({ message, store, settings, now = new Date(), options = {} }) {
  const floristId = message.from;
  const text = message.type === "text" ? message.text.body.trim() : null;

  // Save it: this also keeps the florist's own 24-hour window open for alerts.
  const isNew = store.saveMessage({
    id: message.id,
    waId: floristId,
    direction: "in",
    type: message.type,
    body: text ?? message.image?.caption ?? null,
    at: now,
    sender: "florist",
    mediaId: message.image?.id ?? null,
  });
  if (!isNew) return [];

  const quotedId = message.context?.id;
  const relay = quotedId ? store.findRelay(quotedId) : null;

  // 1. A reply to an alert: send it to that customer.
  if (relay) {
    const customer = relay.wa_id;
    const name = store.customerName(customer) ?? formatPhone(customer);
    const windowOpen = isWithinWindow(store.lastInboundAt(customer), now);

    if (!windowOpen) {
      if (options.followUpTemplate) {
        return [
          {
            kind: "template",
            to: customer,
            name: options.followUpTemplate,
            language: options.templateLanguage ?? "en_GB",
            params: [firstName(name), settings.shopName],
            sender: "team",
          },
          {
            kind: "text",
            to: "florist",
            body:
              `${firstName(name)}'s 24-hour reply window had closed, so WhatsApp won't allow a free-form message. ` +
              `I've sent them the approved follow-up message instead. When they reply, answer them again.`,
          },
        ];
      }
      return [
        {
          kind: "text",
          to: "florist",
          body:
            `Sorry, ${firstName(name)} last messaged more than 24 hours ago, so WhatsApp won't allow a free-form reply. ` +
            `Set up the follow-up template (CUSTOMER_FOLLOWUP_TEMPLATE) to restart the conversation.`,
        },
      ];
    }

    store.markAnswered(customer, now);
    store.setHandover(customer, "florist_replied", quietUntil(settings, now));

    const toCustomer =
      message.type === "image"
        ? { kind: "image", to: customer, mediaId: message.image.id, caption: message.image.caption ?? "", sender: "team" }
        : message.type === "text"
          ? { kind: "text", to: customer, body: message.text.body, sender: "team" }
          : null;

    if (!toCustomer) {
      return [{ kind: "text", to: "florist", body: "The demo can only pass on text and photos for now." }];
    }

    return [toCustomer, { kind: "text", to: "florist", body: `✓ Sent to ${firstName(name)}` }];
  }

  // 2. Replied to something we don't recognise.
  if (quotedId) {
    return [
      {
        kind: "text",
        to: "florist",
        body: "I couldn't match that message to a customer. Reply to an alert (🔔) or a forwarded message (💬) instead.",
      },
    ];
  }

  // 3. "list": open enquiries.
  if (text && /^(list|open|enquiries)$/i.test(text)) {
    const open = store.openEnquiries();
    if (open.length === 0) {
      return [{ kind: "text", to: "florist", body: "No open enquiries. 🌿" }];
    }
    const lines = open.map((e, i) => {
      const waitingHours = Math.floor((now - new Date(e.created_at)) / HOUR);
      const waiting = waitingHours < 1 ? "just now" : `${waitingHours}h ago`;
      return `${i + 1}. ${enquiryLabel(e.type, e.details)}: ${e.name ?? formatPhone(e.wa_id)} (${waiting}) – ${shortSummary(e.type, e.details)}`;
    });
    return [
      {
        kind: "text",
        to: "florist",
        body: `Open enquiries:\n${lines.join("\n")}\n\nTo answer one, reply to its 🔔 alert above.`,
      },
    ];
  }

  // 4. Anything else: how to use it.
  return [{ kind: "text", to: "florist", body: FLORIST_HELP }];
}
