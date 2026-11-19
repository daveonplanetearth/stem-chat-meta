// Sends one real email through Azure Communication Services, to check the ACS settings work.
// Run: npm run test-email -- you@example.com
// Uses ACS_ENDPOINT, ACS_ACCESS_KEY and ACS_SENDER_ADDRESS from .env.

import { createEmailSender } from "./email.js";

const [to] = process.argv.slice(2);
const { ACS_ENDPOINT, ACS_ACCESS_KEY, ACS_SENDER_ADDRESS } = process.env;
if (!to) {
  console.error("Usage: npm run test-email -- you@example.com");
  process.exit(1);
}
if (!ACS_ENDPOINT || !ACS_ACCESS_KEY || !ACS_SENDER_ADDRESS) {
  console.error("Set ACS_ENDPOINT, ACS_ACCESS_KEY and ACS_SENDER_ADDRESS in .env first");
  process.exit(1);
}

const sendEmail = createEmailSender({ endpoint: ACS_ENDPOINT, accessKey: ACS_ACCESS_KEY, senderAddress: ACS_SENDER_ADDRESS });
const result = await sendEmail({
  to,
  subject: "Stem Chat test email",
  text: "This is a test email from Stem Chat. If you can read it, sign-in emails will work.",
});
console.log(result.ok ? `Accepted by Azure (operation ${result.id}). Check ${to}'s inbox and spam folder.` : `Not sent: ${result.error}`);
process.exitCode = result.ok ? 0 : 1;
