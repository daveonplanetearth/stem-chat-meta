// The set-up job that finishes connecting a shop's WhatsApp after Meta's pop-up (B2). Each press
// of Connect WhatsApp queues these steps in setup_steps; they run in order, one at a time, in the
// background. Every step checks whether its work is already done, so after a restart it's safe to
// run again. Each step gets up to three tries when Meta is busy or unreachable; a failure that
// won't fix itself (an expired code, a bad token) stops at once. The syncs and the Flows and
// templates may fail without stopping the job, since a shop works without its past chats and falls
// back to asking questions in the chat; any other failure stops it, puts the shop back where it was
// and alerts David.

import { saveFormsOutcome } from "./shop-setup.js";
import { decryptToken, encryptToken } from "./tokens.js";

export const SETUP_STEPS = [
  "exchange_code", // swap Meta's one-time code for the shop's business token
  "find_number", // look up the phone number; save the connection
  "subscribe_app", // subscribe Stem Chat to the shop's WhatsApp account
  "sync_contacts", // start the contacts sync (once, within 24 hours)
  "sync_history", // start the history sync (once, within 24 hours)
  "flows_templates", // create the shop's Flows and message templates
  "finish", // mark the shop connected, awaiting its test message
];

const MAX_TRIES = 3;
// Waits before the second and third tries. Meta's code lasts only 5 minutes, so these are short.
const RETRY_SECONDS = [20, 90];
const SYNC_WINDOW_HOURS = 24;
const SOFT_STEPS = new Set(["sync_contacts", "sync_history", "flows_templates"]);
// Meta's "Application request limit reached". Meta allows each sync once per onboarding, so a number
// connected again (e.g. on the same day, after npm run disconnect-shop) is refused with this, and
// trying again doesn't help. What was imported the first time is still in the inbox.
const REQUEST_LIMIT = 4;

// meta: from createMetaClient (meta.js). setUpFlowsAndTemplates({ shopName, wabaId, token }): creates the
// shop's Flows and templates and returns { flowIds, templateNames }, plus flowProblems and { error, retryable } (shop-setup.js). alert(kind, shopId, detail),
// onConnected(shopId): hooks for the server. now: replaceable in tests.
export function createSetupJob({ database, meta, keys, setUpFlowsAndTemplates = null, alert = () => {}, onConnected = () => {}, now = () => new Date() }) {
  const attemptToken = (attempt) =>
    decryptToken({ tokenEncrypted: attempt.token_encrypted, keyId: attempt.key_id }, keys, `attempt:${attempt.id_hash}`);

  // Each returns { result, requestId } when done, or { error, retryable, requestId } when not.
  const steps = {
    async exchange_code(attempt) {
      if (attempt.token_encrypted) return { result: { already: true } };
      if (!attempt.code_encrypted) return { error: "Meta's code is missing", retryable: false };
      const code = decryptToken({ tokenEncrypted: attempt.code_encrypted, keyId: attempt.code_key_id }, keys, `attempt:${attempt.id_hash}`);
      const reply = await meta.exchangeCode(code);
      if (!reply.ok) return reply;
      if (!reply.data.access_token) return { error: "Meta didn't return a token", retryable: false, requestId: reply.requestId };
      database.transaction(() => {
        database.setAttemptToken(attempt.id_hash, encryptToken(reply.data.access_token, keys, `attempt:${attempt.id_hash}`));
        database.setAttemptCode(attempt.id_hash, {});
      });
      return { result: { tokenType: reply.data.token_type ?? null }, requestId: reply.requestId };
    },

    async find_number(attempt) {
      const existing = database.activeConnection(attempt.shop_id);
      if (existing && existing.waba_id === attempt.waba_id) return { result: { phoneNumberId: existing.phone_number_id, already: true } };
      const reply = await meta.phoneNumbers(attempt.waba_id, attemptToken(attempt));
      if (!reply.ok) return reply;
      const numbers = reply.data.data ?? [];
      const wanted = JSON.parse(attempt.session_event ?? "null")?.data?.phone_number_id;
      const number = numbers.find((n) => n.id === wanted) ?? numbers[0];
      if (!number) return { error: "Meta found no phone number on this WhatsApp account", retryable: false, requestId: reply.requestId };

      const taken = database.connectionForNumber(number.id);
      if (taken && taken.shop_id !== attempt.shop_id) {
        alert("number_taken", attempt.shop_id, `phone number ${number.id} is already active for shop ${taken.shop_id}`);
        return { error: `Phone number ${number.id} is already active for shop ${taken.shop_id}`, retryable: false, requestId: reply.requestId };
      }
      const token = attemptToken(attempt);
      database.saveConnection({
        shopId: attempt.shop_id,
        wabaId: attempt.waba_id,
        phoneNumberId: number.id,
        displayNumber: String(number.display_phone_number ?? "").replace(/\D/g, "") || null,
        verifiedName: number.verified_name ?? null,
        ...encryptToken(token, keys, attempt.shop_id),
        at: now(),
        deadlineAt: new Date(new Date(attempt.used_at).getTime() + SYNC_WINDOW_HOURS * 60 * 60 * 1000),
      });
      return { result: { phoneNumberId: number.id }, requestId: reply.requestId };
    },

    async subscribe_app(attempt) {
      const reply = await meta.subscribeApp(attempt.waba_id, attemptToken(attempt));
      return reply.ok ? { result: { subscribed: true }, requestId: reply.requestId } : reply;
    },

    sync_contacts: (attempt) => startSync(attempt, "smb_app_state_sync"),
    sync_history: (attempt) => startSync(attempt, "history"),

    async flows_templates(attempt) {
      if (!setUpFlowsAndTemplates) return { result: { skipped: true } };
      const shopName = database.getShop(attempt.shop_id).name;
      const created = await setUpFlowsAndTemplates({ shopName, wabaId: attempt.waba_id, token: attemptToken(attempt) });
      // Whatever was made is kept, even if something else couldn't be, and any problem is saved for
      // the shop's WhatsApp tab, which offers Try again (shop-setup.js).
      saveFormsOutcome(database, attempt.shop_id, created, now());
      // Flows are optional (the chat asks instead), so Meta refusing them is news, not a failed step.
      if (created.flowProblems) {
        alert("flows_unpublished", attempt.shop_id, created.flowProblems.map((p) => p.error).join(" | "));
      }
      if (created.error) return created;
      return {
        result: { flowIds: created.flowIds, templateNames: created.templateNames },
        requestId: created.flowProblems?.find((p) => p.requestId)?.requestId ?? null,
      };
    },

    async finish(attempt) {
      database.transaction(() => {
        database.setShopStatus(attempt.shop_id, "connected");
        database.shopEvent(attempt.shop_id, "connect_finished", now());
        database.audit({ shopId: attempt.shop_id, action: "whatsapp_connected", detail: `waba ${attempt.waba_id}`, at: now() });
        database.finishAttempt(attempt.id_hash, "finished", { at: now() });
      });
      onConnected(attempt.shop_id);
      alert("connected", attempt.shop_id, `connected, awaiting the test message (waba ${attempt.waba_id})`);
      return { result: { connected: true } };
    },
  };

  async function startSync(attempt, syncType) {
    const connection = database.activeConnection(attempt.shop_id);
    if (!connection) return { error: "No connection saved", retryable: false };
    if (connection.deadline_at && now().toISOString() >= connection.deadline_at) {
      return { error: `The ${SYNC_WINDOW_HOURS}-hour window for syncing has passed`, retryable: false };
    }
    const reply = await meta.startSync(connection.phone_number_id, attemptToken(attempt), syncType);
    if (!reply.ok && reply.code === REQUEST_LIMIT && database.wasConnectedBefore(connection.phone_number_id, connection.connected_at)) {
      return { result: { skipped: "already_imported", error: reply.error }, requestId: reply.requestId };
    }
    if (!reply.ok) return reply;
    return { result: { syncRequestId: reply.data.request_id ?? null }, requestId: reply.data.request_id ?? reply.requestId };
  }

  // The job stopped: undo a half-made connection, put the shop back where it was, tell David.
  function stop(attempt, step, error) {
    database.transaction(() => {
      database.disconnect(attempt.shop_id, now());
      database.setShopStatus(attempt.shop_id, attempt.previous_status ?? "details_done");
      database.finishAttempt(attempt.id_hash, "failed", { error: `${step.step}: ${error}`, at: now() });
      database.shopEvent(attempt.shop_id, "connect_failed", now());
    });
    onConnected(attempt.shop_id);
    alert("connect_failed", attempt.shop_id, `${step.step}: ${error}`);
  }

  async function runStep(step) {
    const attempt = database.getAttempt(step.attempt_id_hash);
    if (!attempt || attempt.status !== "running") {
      database.failStep(step, { error: "The attempt is no longer running", at: now() });
      return;
    }
    let outcome;
    try {
      outcome = await steps[step.step](attempt);
    } catch (err) {
      outcome = { error: err.message, retryable: false };
    }

    if (!outcome.error) {
      database.completeStep(step, { requestId: outcome.requestId ?? null, result: outcome.result ?? null, at: now() });
      return;
    }
    if (outcome.retryable && step.attempts < MAX_TRIES) {
      const retryAt = new Date(now().getTime() + RETRY_SECONDS[step.attempts - 1] * 1000);
      database.retryStep(step, { retryAt, error: outcome.error, requestId: outcome.requestId ?? null, at: now() });
      return;
    }
    database.failStep(step, { error: outcome.error, requestId: outcome.requestId ?? null, at: now() });
    if (SOFT_STEPS.has(step.step)) {
      alert("step_failed", attempt.shop_id, `${step.step}: ${outcome.error}`);
      database.startStepAfter(step, now());
    } else {
      stop(attempt, step, outcome.error);
    }
  }

  let busy = false;
  // Runs every step that's due, one after another. Returns how many ran.
  async function runDue() {
    if (busy) return 0;
    busy = true;
    let ran = 0;
    try {
      for (let step = database.dueStep(now()); step && ran < 100; step = database.dueStep(now())) {
        const claimed = database.claimStep(step.id, now());
        if (claimed) {
          await runStep(claimed);
          ran++;
        }
      }
    } finally {
      busy = false;
    }
    return ran;
  }

  let timer = null;
  return {
    runDue,
    // Picks up anything left mid-run by a restart, then checks for due steps every few seconds.
    start(everyMs = 5000) {
      database.recoverRunningSteps(now());
      timer = setInterval(() => runDue().catch((err) => console.error("Set-up job failed:", err)), everyMs);
      timer.unref?.();
      return runDue();
    },
    stop() {
      clearInterval(timer);
    },
  };
}
