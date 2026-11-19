// Offline tests for authenticator-app codes. Run: npm test

import assert from "node:assert/strict";
import { base32Decode, base32Encode, newTotpSecret, otpauthUrl, stepAt, totpCode, verifyTotp } from "./totp.js";

// RFC 6238's test secret ("12345678901234567890") and its SHA-1 test vectors (last 6 digits).
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890"));
const at = (seconds) => new Date(seconds * 1000);

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("codes match RFC 6238's test vectors", () => {
  assert.equal(totpCode(RFC_SECRET, stepAt(at(59))), "287082");
  assert.equal(totpCode(RFC_SECRET, stepAt(at(1111111109))), "081804");
  assert.equal(totpCode(RFC_SECRET, stepAt(at(1234567890))), "005924");
  assert.equal(totpCode(RFC_SECRET, stepAt(at(2000000000))), "279037");
});

test("setup keys survive base32 both ways, ignoring spaces and case", () => {
  const secret = newTotpSecret();
  assert.match(secret, /^[A-Z2-7]{32}$/);
  assert.equal(base32Encode(base32Decode(secret)), secret);
  assert.deepEqual(base32Decode(secret.toLowerCase().replace(/(.{4})/g, "$1 ")), base32Decode(secret));
  assert.throws(() => base32Decode("not!base32"), /Not a valid setup key/);
});

test("a code is accepted 30 seconds either side, not further", () => {
  const now = at(1234567890);
  const code = totpCode(RFC_SECRET, stepAt(now));
  assert.equal(verifyTotp(RFC_SECRET, code, { now }), stepAt(now));
  assert.ok(verifyTotp(RFC_SECRET, code, { now: at(1234567890 + 30) }) !== null);
  assert.ok(verifyTotp(RFC_SECRET, code, { now: at(1234567890 - 30) }) !== null);
  assert.equal(verifyTotp(RFC_SECRET, code, { now: at(1234567890 + 90) }), null);
});

test("a code can't be used twice, and badly typed codes are refused", () => {
  const now = at(1234567890);
  const code = totpCode(RFC_SECRET, stepAt(now));
  const step = verifyTotp(RFC_SECRET, code, { now });
  assert.equal(verifyTotp(RFC_SECRET, code, { now, lastUsedStep: step }), null);
  assert.equal(verifyTotp(RFC_SECRET, code.slice(0, 3) + " " + code.slice(3), { now }), step);
  assert.equal(verifyTotp(RFC_SECRET, "12345", { now }), null);
  assert.equal(verifyTotp(RFC_SECRET, "abcdef", { now }), null);
  assert.equal(verifyTotp(RFC_SECRET, undefined, { now }), null);
});

test("the setup link names Stem Chat and the account", () => {
  const url = otpauthUrl("JBSWY3DPEHPK3PXP", "david@example.com");
  assert.equal(
    url,
    "otpauth://totp/Stem%20Chat%3Adavid%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=Stem%20Chat&algorithm=SHA1&digits=6&period=30"
  );
});

console.log(`\n${passed} tests passed`);
