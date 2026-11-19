// Offline tests for the QR code generator: the parts every QR reader looks for are in the right
// places. (While it was written, codes for 216 texts of every length 1–213 bytes, versions 1–10,
// were also decoded with an independent reader, jsQR, and all matched.) Run: npm test

import assert from "node:assert/strict";
import { qrMatrix, qrSvg } from "./qr.js";

const OTPAUTH = "otpauth://totp/Stem%20Chat%3Adaveonplanetearth%40gmail.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Stem%20Chat";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

// The 7×7 finder pattern: dark ring, light ring, dark 3×3 centre.
function hasFinder(m, left, top) {
  for (let dy = 0; dy < 7; dy++) {
    for (let dx = 0; dx < 7; dx++) {
      const ring = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
      if (m[top + dy][left + dx] !== (ring !== 2)) return false;
    }
  }
  return true;
}

test("the size grows with the text, from version 1 (21×21) to version 10 (57×57)", () => {
  assert.equal(qrMatrix("a").length, 21);
  assert.equal(qrMatrix("a".repeat(14)).length, 21);
  assert.equal(qrMatrix("a".repeat(15)).length, 25);
  assert.equal(qrMatrix(OTPAUTH).length, 45);
  assert.equal(qrMatrix("a".repeat(213)).length, 57);
  assert.throws(() => qrMatrix("a".repeat(214)), /Too long/);
});

test("finder patterns sit in three corners, with timing patterns between them", () => {
  for (const text of ["a", OTPAUTH, "a".repeat(213)]) {
    const m = qrMatrix(text);
    const n = m.length;
    assert.ok(hasFinder(m, 0, 0) && hasFinder(m, n - 7, 0) && hasFinder(m, 0, n - 7));
    for (let i = 8; i < n - 8; i++) {
      assert.equal(m[6][i], i % 2 === 0);
      assert.equal(m[i][6], i % 2 === 0);
    }
    assert.equal(m[n - 8][8], true); // the dark module
  }
});

test("both copies of the format information say level M and pass their checksum", () => {
  const m = qrMatrix(OTPAUTH);
  const n = m.length;
  const bit = (x, y) => (m[y][x] ? 1 : 0);
  let first = 0;
  let second = 0;
  const firstPositions = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  firstPositions.forEach(([x, y], i) => (first |= bit(x, y) << i));
  for (let i = 0; i < 8; i++) second |= bit(n - 1 - i, 8) << i;
  for (let i = 8; i < 15; i++) second |= bit(8, n - 15 + i) << i;
  assert.equal(first, second);

  const raw = first ^ 0x5412;
  assert.equal(raw >>> 13, 0, "error correction level M");
  let rem = raw >>> 10;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  assert.equal(raw & 0x3ff, rem & 0x3ff, "BCH checksum");
});

test("version 7 and above carry version information", () => {
  const m = qrMatrix(OTPAUTH);
  const n = m.length;
  let bits = 0;
  for (let i = 0; i < 18; i++) bits |= (m[Math.floor(i / 3)][n - 11 + (i % 3)] ? 1 : 0) << i;
  assert.equal(bits >>> 12, 7);
});

test("the SVG is dark on white, with a quiet zone and a label", () => {
  const svg = qrSvg("hello", { label: 'Scan "me"' });
  assert.match(svg, /^<svg [^>]*viewBox="0 0 29 29"/);
  assert.match(svg, /<rect width="29" height="29" fill="#fff"\/>/);
  assert.match(svg, /fill="#000"/);
  assert.match(svg, /aria-label="Scan &quot;me&quot;"/);
});

console.log(`\n${passed} tests passed`);
