// Sending WhatsApp messages for one shop, with that shop's own number and token.
// createSender returns sendOutgoing (used by the webhook, scheduler and inbox) and the photo helpers.
// fetch can be replaced in tests, so nothing here needs Meta to be reachable.

const DAY = 24 * 60 * 60 * 1000;

export function createSender({
  store,
  phoneNumberId,
  accessToken,
  floristId = "",
  templateNames = {},
  templateLanguage = "en_GB",
  graphVersion = "v23.0",
  fetch = globalThis.fetch,
}) {
  // Template parameters can't contain new lines or long runs of spaces.
  function templateText(value) {
    return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 200) || "-";
  }

  // Turn an outgoing message into a WhatsApp Cloud API request body.
  function toPayload(to, reply, mediaId) {
    const base = { messaging_product: "whatsapp", to };

    switch (reply.kind) {
      case "list":
        return {
          ...base,
          type: "interactive",
          interactive: {
            type: "list",
            body: { text: reply.body },
            ...(reply.footer ? { footer: { text: reply.footer } } : {}),
            action: { button: reply.button, sections: reply.sections },
          },
        };

      case "buttons":
        return {
          ...base,
          type: "interactive",
          interactive: {
            type: "button",
            body: { text: reply.body },
            action: { buttons: reply.buttons.map((b) => ({ type: "reply", reply: { id: b.id, title: b.title } })) },
          },
        };

      case "link":
        return {
          ...base,
          type: "interactive",
          interactive: {
            type: "cta_url",
            body: { text: reply.body },
            action: { name: "cta_url", parameters: { display_text: reply.button, url: reply.url } },
          },
        };

      case "flow":
        return {
          ...base,
          type: "interactive",
          interactive: {
            type: "flow",
            body: { text: reply.body },
            action: {
              name: "flow",
              parameters: {
                flow_message_version: "3",
                flow_token: reply.token,
                flow_id: reply.flowId,
                flow_cta: reply.cta,
                flow_action: "navigate",
                flow_action_payload: { screen: reply.screen },
                ...(reply.mode === "draft" ? { mode: "draft" } : {}),
              },
            },
          },
        };

      case "template":
        return {
          ...base,
          type: "template",
          template: {
            name: reply.name,
            language: { code: reply.language ?? templateLanguage },
            components: [{ type: "body", parameters: reply.params.map((p) => ({ type: "text", text: templateText(p) })) }],
          },
        };

      case "image":
        return { ...base, type: "image", image: { id: mediaId, ...(reply.caption ? { caption: reply.caption } : {}) } };

      default:
        return {
          ...base,
          ...(reply.replyTo ? { context: { message_id: reply.replyTo } } : {}),
          type: "text",
          text: { body: reply.body },
        };
    }
  }

  async function graph(path, init = {}) {
    if (!accessToken) return { ok: false, result: { error: { message: "This shop has no WhatsApp number connected" } } };
    let response;
    try {
      response = await fetch(`https://graph.facebook.com/${graphVersion}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${accessToken}`, ...(init.headers ?? {}) },
      });
    } catch (err) {
      // Meta couldn't be reached: report it like any other failed request.
      return { ok: false, result: { error: { message: `Couldn't reach Meta: ${err.cause?.code ?? err.message}` } } };
    }
    const result = await response.json().catch(() => ({}));
    return { ok: response.ok, result };
  }

  // Looks up a WhatsApp media ID and downloads the file. Returns { mimeType, bytes }.
  async function fetchMedia(mediaId) {
    const info = await graph(`/${encodeURIComponent(mediaId)}`);
    if (!info.ok || !info.result.url) throw new Error(`Couldn't look up media: ${JSON.stringify(info.result)}`);
    const file = await fetch(info.result.url, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!file.ok) throw new Error(`Couldn't download media: ${file.status}`);
    return { mimeType: info.result.mime_type ?? "image/jpeg", bytes: Buffer.from(await file.arrayBuffer()) };
  }

  // Uploads a file so the shop number can send it. Returns the new media ID.
  async function uploadMedia(bytes, mimeType) {
    const form = new FormData();
    form.append("messaging_product", "whatsapp");
    form.append("type", mimeType);
    form.append("file", new Blob([bytes], { type: mimeType }), mimeType === "image/png" ? "photo.png" : "photo.jpg");
    const upload = await graph(`/${phoneNumberId}/media`, { method: "POST", body: form });
    if (!upload.ok) throw new Error(`Couldn't upload media: ${JSON.stringify(upload.result)}`);
    return upload.result.id;
  }

  // Incoming photos have a media ID for the sender's chat. To pass a photo on,
  // download it from Meta and upload it again for the shop number to send.
  async function copyMedia(incomingMediaId) {
    const { mimeType, bytes } = await fetchMedia(incomingMediaId);
    return uploadMedia(bytes, mimeType);
  }

  // Sends one outgoing message. Returns { ok, id } so callers like the inbox can report problems.
  async function sendOutgoing(reply, defaultTo) {
    let message = reply;
    let to = reply.to ?? defaultTo;

    if (reply.to === "florist") {
      if (!floristId) return { ok: false, error: "no_florist" };
      to = floristId;

      // Free-form messages to the florist need them to have messaged the shop in the last 24 hours.
      const lastFromFlorist = store.lastInboundAt(floristId);
      const windowOpen = lastFromFlorist && Date.now() - lastFromFlorist < DAY;
      if (!windowOpen) {
        if (templateNames.floristAlert && reply.templateFallback) {
          message = { ...reply, kind: "template", name: templateNames.floristAlert, params: reply.templateFallback.params };
        } else {
          console.warn(
            "Can't alert the florist: their 24-hour window is closed. Send any message from the florist's phone " +
              "to the shop number, or add an approved florist alert template."
          );
          return { ok: false, error: "florist_window_closed" };
        }
      }
    }

    let mediaId;
    if (message.kind === "image") {
      if (message.uploadedMediaId) {
        mediaId = message.uploadedMediaId;
      } else {
        try {
          mediaId = await copyMedia(message.mediaId);
        } catch (err) {
          console.error("Couldn't pass on the photo:", err.message);
          message = { ...message, kind: "text", body: `${message.caption || "A photo"} (the photo couldn't be passed on)` };
        }
      }
    }

    const { ok, result } = await graph(`/${phoneNumberId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(toPayload(to, message, mediaId)),
    });

    if (!ok) {
      const code = result.error?.code;
      if (code === 131047) console.error(`Send failed: ${to} hasn't messaged in 24 hours, so only templates can be sent.`);
      else if (code === 131030) console.error(`Send failed: ${to} isn't in the test number's recipient list.`);
      else console.error("Send failed:", JSON.stringify(result));
      return { ok: false, error: "send_failed", code };
    }

    const sentId = result.messages?.[0]?.id ?? `out-${Date.now()}`;
    const body =
      message.kind === "template"
        ? `Follow-up message: ${message.params.join(" | ")}`
        : (message.body ?? message.caption ?? null);
    const sender = message.sender ?? (to === floristId ? "system" : "assistant");
    store.saveMessage({
      id: sentId,
      waId: to,
      direction: "out",
      type: message.kind,
      body,
      sender,
      mediaId: message.kind === "image" ? mediaId : null,
    });
    if (reply.relay) store.saveRelay(sentId, reply.relay.customer, reply.relay.enquiryId);
    console.log(`Sent ${message.kind} to ${to === floristId ? "the florist" : to}`);
    return { ok: true, id: sentId };
  }

  return { sendOutgoing, fetchMedia, uploadMedia };
}
