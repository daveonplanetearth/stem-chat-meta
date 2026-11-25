// Checking a photo before it's published to Instagram (the Comment keywords PRD, B2). The browser
// crops or pads the photo and makes the JPEG; this checks what arrives, reading its size from the
// JPEG's own header, so nothing needs an image library.

export const MAX_BYTES = 8 * 1024 * 1024;
export const MIN_WIDTH = 320;
export const MAX_WIDTH = 1440;
// Instagram's limits on a feed photo's shape: from 4:5 (portrait) to 1.91:1 (landscape).
export const MIN_RATIO = 4 / 5;
export const MAX_RATIO = 1.91;

// The width and height from a JPEG's start-of-frame marker, or null if it isn't a JPEG.
export function jpegSize(buffer) {
  if (!buffer || buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let i = 2;
  while (i + 4 <= buffer.length) {
    if (buffer[i] !== 0xff) return null;
    const marker = buffer[i + 1];
    if (marker === 0xff) {
      i++; // padding
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2; // markers without a length
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // end of image, or the image data, before any frame
    const length = buffer.readUInt16BE(i + 2);
    // Start of frame: every SOFn except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (i + 9 > buffer.length) return null;
      return { height: buffer.readUInt16BE(i + 5), width: buffer.readUInt16BE(i + 7) };
    }
    i += 2 + length;
  }
  return null;
}

// Returns { ok: true, width, height } or { ok: false, problem } in words for the florist.
export function checkPhoto(buffer) {
  if (!buffer?.length) return { ok: false, problem: "Choose a photo." };
  if (buffer.length > MAX_BYTES) return { ok: false, problem: "The photo is over 8 MB. Try again: Stem Chat makes it smaller before sending." };
  const size = jpegSize(buffer);
  if (!size || !size.width || !size.height) return { ok: false, problem: "That photo couldn't be read. Try a different photo, or take a screenshot of it and use that." };
  const { width, height } = size;
  if (width < MIN_WIDTH) return { ok: false, problem: `The photo is too small (${width} pixels wide). Instagram needs at least ${MIN_WIDTH}.` };
  if (width > MAX_WIDTH) return { ok: false, problem: `The photo is too wide (${width} pixels). It should be at most ${MAX_WIDTH}.` };
  const ratio = width / height;
  if (ratio < MIN_RATIO - 0.01 || ratio > MAX_RATIO + 0.01) {
    return { ok: false, problem: "Instagram needs the photo between portrait (4:5) and landscape (1.91:1). Choose Square, Portrait, Landscape or Fit." };
  }
  return { ok: true, width, height };
}
