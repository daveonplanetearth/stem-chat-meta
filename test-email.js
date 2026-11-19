// Offline tests for sending email through Azure Communication Services. Uses a pretend Azure,
// so nothing is sent. Run: npm test

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createEmailSender, createLogEmailSender, emailSenderFromEnv, signRequest } from "./email.js";

const ENDPOINT = "https://stemchat-test.uk.communication.azure.com/";
const ACCESS_KEY = Buffer.from("a made-up access key for tests").toString("base64");
const SENDER = "DoNotReply@stemchat.co.uk";
const date = new Date("2026-11-19T10:00:00Z");

// A pretend Azure: records requests and answers with `status`.
function fakeAzure(status = 202, reply = { id: "op-1", status: "Running" }) {
  const requests = [];
  const fetch = async (url, init) => {
    requests.push({ url, ...init });
    return { status, json: async () => reply, headers: new Map() };
  };
  return { requests, fetch };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("the request is signed the way ACS documents it", () => {
  const url = `${ENDPOINT}emails:send?api-version=2023-03-31`;
  const body = '{"hello":"world"}';
  const headers = signRequest({ method: "POST", url, body, accessKey: ACCESS_KEY, date: date.toUTCString() });

  // Written out independently: content hash, then "VERB\npath?query\ndate;host;hash", HMAC with the decoded key.
  const hash = crypto.createHash("sha256").update(body).digest("base64");
  const toSign = `POST\n/emails:send?api-version=2023-03-31\nThu, 19 Nov 2026 10:00:00 GMT;stemchat-test.uk.communication.azure.com;${hash}`;
  const signature = crypto.createHmac("sha256", Buffer.from(ACCESS_KEY, "base64")).update(toSign).digest("base64");

  assert.equal(headers["x-ms-date"], "Thu, 19 Nov 2026 10:00:00 GMT");
  assert.equal(headers["x-ms-content-sha256"], hash);
  assert.equal(headers.Authorization, `HMAC-SHA256 SignedHeaders=x-ms-date;host;x-ms-content-sha256&Signature=${signature}`);
});

await test("an email is sent to the ACS send endpoint with the sender, recipient and content", async () => {
  const azure = fakeAzure();
  const sendEmail = createEmailSender({ endpoint: ENDPOINT, accessKey: ACCESS_KEY, senderAddress: SENDER, fetch: azure.fetch, now: () => date });
  const result = await sendEmail({ to: "sally@example.co.uk", subject: "Sign in", text: "Your link", html: "<p>Your link</p>" });
  assert.deepEqual(result, { ok: true, id: "op-1" });

  const [request] = azure.requests;
  assert.equal(request.url, "https://stemchat-test.uk.communication.azure.com/emails:send?api-version=2023-03-31");
  assert.equal(request.method, "POST");
  assert.deepEqual(JSON.parse(request.body), {
    senderAddress: SENDER,
    recipients: { to: [{ address: "sally@example.co.uk" }] },
    content: { subject: "Sign in", plainText: "Your link", html: "<p>Your link</p>" },
  });
  assert.equal(request.headers["x-ms-content-sha256"], crypto.createHash("sha256").update(request.body).digest("base64"));
  assert.match(request.headers.Authorization, /^HMAC-SHA256 SignedHeaders=x-ms-date;host;x-ms-content-sha256&Signature=/);
});

await test("a refusal or an unreachable Azure is reported, not thrown", async () => {
  const refused = fakeAzure(429, { error: { code: "TooManyRequests" } });
  const sendRefused = createEmailSender({ endpoint: ENDPOINT, accessKey: ACCESS_KEY, senderAddress: SENDER, fetch: refused.fetch });
  assert.deepEqual(await sendRefused({ to: "a@b.c", subject: "s", text: "t" }), { ok: false, error: "Azure said 429: TooManyRequests" });

  const unreachable = async () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
  };
  const sendUnreachable = createEmailSender({ endpoint: ENDPOINT, accessKey: ACCESS_KEY, senderAddress: SENDER, fetch: unreachable });
  assert.deepEqual(await sendUnreachable({ to: "a@b.c", subject: "s", text: "t" }), { ok: false, error: "Couldn't reach Azure: ENOTFOUND" });
});

await test("in local development without ACS, emails are printed instead of sent", async () => {
  const lines = [];
  const sendEmail = createLogEmailSender((line) => lines.push(line));
  assert.equal((await sendEmail({ to: "sally@example.co.uk", subject: "Sign in", text: "https://app/link" })).ok, true);
  assert.match(lines[0], /Email to sally@example\.co\.uk \(not sent/);
  assert.match(lines[0], /https:\/\/app\/link/);
});

await test("on a host, ACS settings are required; locally they're optional", async () => {
  assert.throws(() => emailSenderFromEnv({ NODE_ENV: "production" }), /Set ACS_ENDPOINT/);
  assert.equal(typeof emailSenderFromEnv({}), "function");
  const azure = fakeAzure();
  const sendEmail = emailSenderFromEnv(
    { NODE_ENV: "production", ACS_ENDPOINT: ENDPOINT, ACS_ACCESS_KEY: ACCESS_KEY, ACS_SENDER_ADDRESS: SENDER },
    { fetch: azure.fetch }
  );
  await sendEmail({ to: "a@b.c", subject: "s", text: "t" });
  assert.equal(azure.requests.length, 1);
});

console.log(`\n${passed} tests passed`);
