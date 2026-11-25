// Connecting a shop's WhatsApp (B2), for the signed-in owner:
//   POST /api/whatsapp/connect/start   gives the page a one-time attempt ID and the pop-up's settings
//   POST /api/whatsapp/connect         { attemptId, code, event }: what Meta's pop-up returned
//   GET  /api/whatsapp/status          the shop's stage, its connection, and the set-up job's progress
//   POST /api/whatsapp/forms/retry     sets up the Flows and templates again (owner or super-admin)
// The set-up itself runs afterwards as a background job (setup-job.js).

import crypto from "node:crypto";
import { hashSecret } from "./auth.js";
import { detailsComplete } from "./details.js";
import { SETUP_STEPS } from "./setup-job.js";
import { parseSignupEvent } from "./signup-events.js";
import { encryptToken } from "./tokens.js";

// Stages a shop can start connecting from (not before it's signed up, not while connecting).
const CAN_CONNECT_FROM = new Set(["signed_up", "details_done", "disconnected", "connected", "live"]);

export const STEP_LABELS = {
  exchange_code: "Connecting",
  find_number: "Finding your number",
  subscribe_app: "Linking Stem Chat",
  sync_contacts: "Syncing contacts",
  sync_history: "Syncing past chats",
  flows_templates: "Setting up message templates",
  finish: "Finishing",
};

// A step's label, saying when a sync was skipped because Meta had already sent it (setup-job.js).
export function stepLabel(step) {
  const label = STEP_LABELS[step.step] ?? step.step;
  return step.result?.skipped === "already_imported" ? `${label} (already imported)` : label;
}

// What the page can say for each outcome; never Meta's raw wording or another shop's details.
const MESSAGES = {
  already_connected: "This shop already has a WhatsApp number connected.",
  not_configured: "Connecting WhatsApp isn't set up on this server yet.",
  not_ready: "Finish signing up before connecting WhatsApp.",
  in_progress: "Connecting is already under way. Give it a minute.",
  expired: "That took too long. Please press Connect WhatsApp again.",
  number_taken: "This number is already connected to another Stem Chat shop. We've told David and he'll be in touch.",
  failed: "Meta couldn't finish connecting your number. Please try again.",
  owners_only: "Only the shop's owner can connect WhatsApp.",
  not_connected: "Connect WhatsApp first.",
  busy: "Already trying. Give it a minute.",
};

// ctx: { database, keys, signupConfig: { appId, configId, graphVersion, extras }, alert(kind, shopId, detail), now() }
export async function handleConnect({ req, res, url, readBody, session, shopId, ctx }) {
  const p = url.pathname;
  if (!p.startsWith("/api/whatsapp/")) return false;
  const { database } = ctx;
  const now = () => ctx.now?.() ?? new Date();
  const json = (status, body) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const refuse = (status, code) => json(status, { ok: false, error: code, message: MESSAGES[code] ?? code });
  const shop = database.getShop(shopId);
  const isOwner = session.user.role === "owner" && session.user.shop_id === shopId;

  if (p === "/api/whatsapp/status" && req.method === "GET") {
    const connection = database.activeConnection(shopId);
    const attempt = database.latestAttempt(shopId);
    json(200, {
      shopStatus: shop.status,
      connection: connection
        ? { number: connection.display_number, verifiedName: connection.verified_name, health: connection.health, connectedAt: connection.connected_at }
        : null,
      attempt: attempt
        ? {
            status: attempt.status,
            error: attempt.status === "failed" ? attempt.error : null,
            steps: database.stepsForAttempt(attempt.id_hash).map((s) => ({ step: s.step, label: stepLabel(s), status: s.status })),
          }
        : null,
    });
    return true;
  }

  if (req.method !== "POST") {

    refuse(405, "method_not_allowed");

    return true;

  }

  // Try again after the forms or templates couldn't all be set up (e.g. once a payment method is added).
  if (p === "/api/whatsapp/forms/retry") {
    if (!isOwner && session.user.role !== "super_admin") {
      refuse(403, "owners_only");
      return true;
    }
    if (!ctx.retryForms || shop.status === "connecting") {
      refuse(409, ctx.retryForms ? "in_progress" : "not_configured");
      return true;
    }
    const outcome = await ctx.retryForms(shopId);
    if (!outcome.ok) {
      refuse(409, outcome.error);
      return true;
    }
    ctx.onFormsChanged?.(shopId);
    json(200, { ok: true, ready: outcome.ready });
    return true;
  }
  if (!isOwner) {
    refuse(403, "owners_only");
    return true;
  }

  if (p === "/api/whatsapp/connect/start") {
    if (!ctx.signupConfig?.appId || !ctx.signupConfig?.configId) {
      refuse(503, "not_configured");
      return true;
    }
    const current = database.activeConnection(shopId);
    if (current && current.health !== "red") {
      refuse(409, "already_connected");
      return true;
    }
    if (shop.status === "connecting") {
      const latest = database.latestAttempt(shopId);
      // A started attempt that was never used (the pop-up was closed) can be replaced after 30 minutes.
      const stale = latest && latest.status === "started" && now() - new Date(latest.created_at) > 30 * 60 * 1000;
      if (!stale) {
        refuse(409, "in_progress");
        return true;
      }
    } else if (!CAN_CONNECT_FROM.has(shop.status)) {
      refuse(409, "not_ready");
      return true;
    }
    const attemptId = crypto.randomBytes(24).toString("base64url");
    const previousStatus = shop.status === "connecting" ? database.latestAttempt(shopId)?.previous_status ?? "signed_up" : shop.status;
    database.transaction(() => {
      // Reconnecting after Meta disconnected the number: the old connection is retired (and its token deleted).
      if (current) database.disconnect(shopId, now());
      database.createAttempt({ idHash: hashSecret(attemptId), shopId, userId: session.user.id, previousStatus, at: now() });
      database.setShopStatus(shopId, "connecting");
      database.shopEvent(shopId, "connect_started", now());
    });
    json(200, { ok: true, attemptId, signup: ctx.signupConfig });
    return true;
  }

  if (p === "/api/whatsapp/connect") {
    let body;
    try {
      body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
    } catch {
      refuse(400, "bad_request");
      return true;
    }
    const idHash = hashSecret(String(body.attemptId ?? ""));
    const attempt = database.getAttempt(idHash);
    if (!attempt || attempt.shop_id !== shopId) {
      refuse(400, "expired");
      return true;
    }

    const event = parseSignupEvent(body.event);
    const rawEvent = JSON.stringify(body.event ?? null).slice(0, 4000);
    const goBack = () => database.setShopStatus(shopId, attempt.previous_status ?? (detailsComplete(database.forShop(shopId).getSettings() ?? {}) ? "details_done" : "signed_up"));

    if (event.outcome === "cancelled") {
      if (!database.useAttempt(idHash, { status: "cancelled", sessionEvent: rawEvent, at: now() })) {
        refuse(400, "expired");
        return true;
      }
      database.finishAttempt(idHash, "cancelled", { at: now() });
      goBack();
      database.shopEvent(shopId, "connect_cancelled", now());
      json(200, { ok: true, outcome: "cancelled" });
      return true;
    }

    const code = String(body.code ?? "");
    if (event.outcome !== "finished" || !code) {
      const error = event.outcome === "error" ? `Embedded Signup error ${event.code ?? ""}: ${event.message}`.trim() : "Unrecognised Embedded Signup event";
      if (!database.useAttempt(idHash, { status: "failed", sessionEvent: rawEvent, at: now() })) {
        refuse(400, "expired");
        return true;
      }
      database.finishAttempt(idHash, "failed", { error, at: now() });
      goBack();
      ctx.alert?.("connect_failed", shopId, error);
      json(200, { ok: false, outcome: "failed", message: MESSAGES.failed });
      return true;
    }

    // The same WhatsApp account can't be active for two shops. The owner isn't told which shop has it.
    const existing = database.connectionForWaba(event.wabaId);
    if (existing && existing.shop_id !== shopId) {
      if (!database.useAttempt(idHash, { status: "failed", wabaId: event.wabaId, sessionEvent: rawEvent, at: now() })) {
        refuse(400, "expired");
        return true;
      }
      database.finishAttempt(idHash, "failed", { error: `WhatsApp account ${event.wabaId} is already active for shop ${existing.shop_id}`, at: now() });
      goBack();
      ctx.alert?.("number_taken", shopId, `WhatsApp account ${event.wabaId} is already active for shop ${existing.shop_id}`);
      json(200, { ok: false, outcome: "failed", error: "number_taken", message: MESSAGES.number_taken });
      return true;
    }

    if (!ctx.keys) {

      refuse(500, "not_configured");

      return true;

    }
    const used = database.transaction(() => {
      const attemptRow = database.useAttempt(idHash, { status: "running", wabaId: event.wabaId, sessionEvent: rawEvent, at: now() });
      if (!attemptRow) return null;
      const { tokenEncrypted, keyId } = encryptToken(code, ctx.keys, `attempt:${idHash}`);
      database.setAttemptCode(idHash, { codeEncrypted: tokenEncrypted, keyId });
      database.addSetupSteps(idHash, shopId, SETUP_STEPS, now());
      database.audit({ userId: session.user.id, shopId, action: "connect_submitted", detail: `waba ${event.wabaId}`, at: now() });
      return attemptRow;
    });
    if (!used) {
      refuse(400, "expired");
      return true;
    }
    ctx.onQueued?.();
    json(200, { ok: true, outcome: "running" });
    return true;
  }

  refuse(404, "not_found");
  return true;
}
