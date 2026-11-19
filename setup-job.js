// The set-up job that finishes connecting a shop's WhatsApp after Meta's pop-up (B2). Each press
// of Connect WhatsApp queues these steps in setup_steps; they run in order, one at a time.
export const SETUP_STEPS = [
  "exchange_code", // swap Meta's one-time code for the shop's business token
  "find_number", // look up the phone number; save the connection
  "subscribe_app", // subscribe Stem Chat to the shop's WhatsApp account
  "sync_contacts", // start the contacts sync (once, within 24 hours)
  "sync_history", // start the history sync (once, within 24 hours)
  "flows_templates", // create the shop's Flows and message templates
  "finish", // mark the shop connected, awaiting its test message
];
