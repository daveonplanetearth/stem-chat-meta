// Offline tests for token encryption. Run: npm test

import assert from "node:assert/strict";
import { decryptToken, encryptToken, needsRotation, newTokenKey, parseTokenKeys } from "./tokens.js";

const TOKEN = "EAAG-example-business-token";
const oldKey = newTokenKey();
const newKey = newTokenKey();

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("a token encrypts and decrypts for its own shop", () => {
  const keys = parseTokenKeys(`k1:${oldKey}`);
  const stored = encryptToken(TOKEN, keys, 7);
  assert.equal(stored.keyId, "k1");
  assert.ok(!stored.tokenEncrypted.includes(TOKEN));
  assert.equal(decryptToken(stored, keys, 7), TOKEN);
});

test("the same token encrypts differently each time", () => {
  const keys = parseTokenKeys(`k1:${oldKey}`);
  assert.notEqual(encryptToken(TOKEN, keys, 7).tokenEncrypted, encryptToken(TOKEN, keys, 7).tokenEncrypted);
});

test("a token copied to another shop won't decrypt", () => {
  const keys = parseTokenKeys(`k1:${oldKey}`);
  const stored = encryptToken(TOKEN, keys, 7);
  assert.throws(() => decryptToken(stored, keys, 8), /couldn't be decrypted/);
});

test("a damaged token won't decrypt", () => {
  const keys = parseTokenKeys(`k1:${oldKey}`);
  const stored = encryptToken(TOKEN, keys, 7);
  const bytes = Buffer.from(stored.tokenEncrypted, "base64");
  bytes[bytes.length - 1] ^= 1;
  assert.throws(() => decryptToken({ ...stored, tokenEncrypted: bytes.toString("base64") }, keys, 7), /couldn't be decrypted/);
});

test("rotation: the first key encrypts, older keys still decrypt", () => {
  const before = parseTokenKeys(`k1:${oldKey}`);
  const stored = encryptToken(TOKEN, before, 7);
  const after = parseTokenKeys(`k2:${newKey}, k1:${oldKey}`);
  assert.equal(decryptToken(stored, after, 7), TOKEN);
  assert.equal(needsRotation(stored, after), true);
  const again = encryptToken(TOKEN, after, 7);
  assert.equal(again.keyId, "k2");
  assert.equal(needsRotation(again, after), false);
});

test("a token whose key was removed says which key is missing", () => {
  const stored = encryptToken(TOKEN, parseTokenKeys(`k1:${oldKey}`), 7);
  assert.throws(() => decryptToken(stored, parseTokenKeys(`k2:${newKey}`), 7), /No token key with id k1/);
});

test("badly written keys are refused", () => {
  assert.throws(() => parseTokenKeys(""), /no keys/);
  assert.throws(() => parseTokenKeys("k1:c2hvcnQ="), /must be 32 bytes/);
  assert.throws(() => parseTokenKeys(oldKey), /id:base64key/);
  assert.throws(() => parseTokenKeys(`k1:${oldKey},k1:${newKey}`), /listed twice/);
});

console.log(`\n${passed} tests passed`);
