// Sends email (sign-in links, invitations, alerts) through Azure Communication Services, calling
// its REST API directly and signing each request with the resource's access key (HMAC-SHA256).
// In local development without ACS settings, emails are printed to the log instead.
// Settings: ACS_ENDPOINT (https://<name>.<region>.communication.azure.com), ACS_ACCESS_KEY,
// ACS_SENDER_ADDRESS (e.g. DoNotReply@stemchat.co.uk).

import crypto from "node:crypto";

const API_VERSION = "2023-03-31";

// The Authorization headers ACS expects for a request. Exported for the tests.
export function signRequest({ method, url, body, accessKey, date }) {
  const { host, pathname, search } = new URL(url);
  const contentHash = crypto.createHash("sha256").update(body).digest("base64");
  const toSign = `${method}\n${pathname}${search}\n${date};${host};${contentHash}`;
  const signature = crypto.createHmac("sha256", Buffer.from(accessKey, "base64")).update(toSign).digest("base64");
  return {
    "x-ms-date": date,
    "x-ms-content-sha256": contentHash,
    Authorization: `HMAC-SHA256 SignedHeaders=x-ms-date;host;x-ms-content-sha256&Signature=${signature}`,
  };
}

// Returns sendEmail({ to, subject, text, html }) → { ok, id } or { ok: false, error }.
export function createEmailSender({ endpoint, accessKey, senderAddress, fetch = globalThis.fetch, now = () => new Date() }) {
  const url = `${endpoint.replace(/\/+$/, "")}/emails:send?api-version=${API_VERSION}`;

  return async function sendEmail({ to, subject, text, html }) {
    const body = JSON.stringify({
      senderAddress,
      recipients: { to: [{ address: to }] },
      content: { subject, plainText: text, ...(html ? { html } : {}) },
    });
    const headers = signRequest({ method: "POST", url, body, accessKey, date: now().toUTCString() });

    let response;
    try {
      response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });
    } catch (err) {
      return { ok: false, error: `Couldn't reach Azure: ${err.cause?.code ?? err.message}` };
    }
    if (response.status !== 202) {
      const detail = await response.json().catch(() => ({}));
      return { ok: false, error: `Azure said ${response.status}: ${detail.error?.code ?? "no detail"}` };
    }
    const result = await response.json().catch(() => ({}));
    return { ok: true, id: result.id ?? response.headers?.get?.("operation-location") ?? null };
  };
}

// Local development only: prints each email (including its link) to the log instead of sending it.
export function createLogEmailSender(log = console.log) {
  return async function sendEmail({ to, subject, text }) {
    log(`\n--- Email to ${to} (not sent: ACS isn't set up) ---\nSubject: ${subject}\n\n${text}\n---\n`);
    return { ok: true, id: null };
  };
}

// Picks the sender from the environment. On a host (NODE_ENV=production) ACS must be set up.
export function emailSenderFromEnv(env, { fetch } = {}) {
  const { ACS_ENDPOINT, ACS_ACCESS_KEY, ACS_SENDER_ADDRESS, NODE_ENV } = env;
  if (ACS_ENDPOINT && ACS_ACCESS_KEY && ACS_SENDER_ADDRESS) {
    return createEmailSender({ endpoint: ACS_ENDPOINT, accessKey: ACS_ACCESS_KEY, senderAddress: ACS_SENDER_ADDRESS, fetch });
  }
  if (NODE_ENV === "production") {
    throw new Error("Set ACS_ENDPOINT, ACS_ACCESS_KEY and ACS_SENDER_ADDRESS: sign-in emails can't be sent without them");
  }
  return createLogEmailSender();
}
