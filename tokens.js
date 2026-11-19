// Encrypts shops' WhatsApp tokens before they're stored, with AES-256-GCM.
// Keys come from the TOKEN_KEYS setting as "id:base64key" pairs, separated by commas. The first
// key encrypts; any listed key can decrypt, so to rotate, put a new key first and keep the old
// one until every token has been re-encrypted. Make a key with: node -e "import('./tokens.js').then(t => console.log(t.newTokenKey()))"
// Each token is bound to its shop, so a stored token copied to another shop's row won't decrypt.
// People's authenticator secrets are encrypted the same way, bound to the person.

import crypto from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;

export function newTokenKey() {
  return crypto.randomBytes(32).toString("base64");
}

// Reads "id:base64key,id:base64key". Returns { current, byId }.
export function parseTokenKeys(text) {
  const byId = new Map();
  let current = null;
  for (const pair of String(text ?? "").split(",").map((p) => p.trim()).filter(Boolean)) {
    const separator = pair.indexOf(":");
    const id = pair.slice(0, separator).trim();
    const key = Buffer.from(pair.slice(separator + 1).trim(), "base64");
    if (separator < 1 || !/^[\w-]+$/.test(id)) throw new Error("TOKEN_KEYS must look like id:base64key,id:base64key");
    if (key.length !== 32) throw new Error(`Token key ${id} must be 32 bytes, base64-encoded (it is ${key.length})`);
    if (byId.has(id)) throw new Error(`Token key ${id} is listed twice`);
    byId.set(id, key);
    current ??= { id, key };
  }
  if (!current) throw new Error("TOKEN_KEYS has no keys");
  return { current, byId };
}

// Returns { tokenEncrypted, keyId } to store. shopId binds the result to that shop.
export function encryptToken(token, keys, shopId) {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, keys.current.key, iv);
  cipher.setAAD(context(shopId));
  const encrypted = Buffer.concat([cipher.update(String(token), "utf8"), cipher.final()]);
  return {
    tokenEncrypted: Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64"),
    keyId: keys.current.id,
  };
}

export function decryptToken({ tokenEncrypted, keyId }, keys, shopId) {
  const key = keys.byId.get(keyId);
  if (!key) throw new Error(`No token key with id ${keyId}: add it back to TOKEN_KEYS`);
  const data = Buffer.from(String(tokenEncrypted), "base64");
  const decipher = crypto.createDecipheriv(ALGORITHM, key, data.subarray(0, IV_BYTES));
  decipher.setAAD(context(shopId));
  decipher.setAuthTag(data.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  try {
    return Buffer.concat([decipher.update(data.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString("utf8");
  } catch {
    const owner = typeof shopId === "number" ? `shop ${shopId}` : shopId;
    throw new Error(`The stored secret for ${owner} couldn't be decrypted (wrong key, wrong owner or damaged)`);
  }
}

// True if the token was encrypted with an older key and should be re-encrypted.
export function needsRotation({ keyId }, keys) {
  return keyId !== keys.current.id;
}

// What a stored secret is bound to: a shop ID (number) for WhatsApp tokens, or a string such as
// "user:5" for a person's authenticator secret.
const context = (owner) => Buffer.from(`stem-chat:${typeof owner === "number" ? `shop:${owner}` : owner}`);
