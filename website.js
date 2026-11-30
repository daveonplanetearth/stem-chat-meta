// The shop's own website, for the link under a post's DM (posts-page.js): florists can tap the right
// flower from their website instead of copying and pasting its address.
//
//   sitePages(site)        every page address the site lists in its sitemap (robots.txt's Sitemap:
//                          lines, or /sitemap.xml; a sitemap index is followed)
//   matchPages(pages, q)   the pages whose address best matches what the florist typed, e.g.
//                          "Ruby Handtied" → /design-20241094/the-ruby--handtied.htm
//   pagePreview(url)       a page's title and photo (its og:title and og:image), to show before it's chosen
//
// The addresses are typed by florists and fetched by our server, so only public web addresses are
// fetched: no IP addresses in private ranges, no internal names, at most 3 redirects, each checked.
// Results are kept for a while, so typing doesn't fetch the site again and again.

import dns from "node:dns/promises";
import net from "node:net";

const USER_AGENT = "Mozilla/5.0 (compatible; StemChat/1.0; +https://stem-chat.fly.dev)";
const TIMEOUT = 8000;
const MAX_SITEMAP_BYTES = 5 * 1024 * 1024;
const MAX_PAGE_BYTES = 1.5 * 1024 * 1024;
const MAX_PAGES = 5000;
const MAX_CHILD_SITEMAPS = 10;
const HOUR = 60 * 60 * 1000;

// --- Tidying what florists type ---

// "flowerscrawley.co.uk/ruby " → "https://flowerscrawley.co.uk/ruby". Left as typed if it already
// has a scheme (checkPostFields says if it isn't a web address).
export function normaliseLink(text) {
  const link = String(text ?? "").trim().replace(/\s+/g, "");
  if (!link) return "";
  if (link.startsWith("//")) return `https:${link}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(link) && !/^[^:/]+\.[^:/]+:\d/.test(link)) return link;
  return `https://${link}`;
}

// The shop's website as an origin ("https://www.flowerscrawley.co.uk"), or null if it isn't one.
export function normaliseWebsite(text) {
  const link = normaliseLink(text);
  if (!link) return null;
  try {
    const url = new URL(link);
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname.includes(".")) return null;
    return url.origin;
  } catch {
    return null;
  }
}

// Adds tracking tags, so the shop's website statistics show visits from the post's button
// (?utm_source=instagram&utm_medium=stemchat&utm_campaign=ruby). A link with its own tags keeps them.
export function withTracking(link, keyword) {
  let url;
  try {
    url = new URL(link);
  } catch {
    return link;
  }
  if (!["http:", "https:"].includes(url.protocol)) return link;
  if ([...url.searchParams.keys()].some((k) => k.toLowerCase().startsWith("utm_"))) return link;
  url.searchParams.set("utm_source", "instagram");
  url.searchParams.set("utm_medium", "stemchat");
  const campaign = String(keyword ?? "").trim().toLowerCase();
  if (campaign) url.searchParams.set("utm_campaign", campaign);
  return url.toString();
}

// --- Only public addresses ---

function privateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  const mapped = v6.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return privateAddress(mapped[1]);
  return v6 === "::" || v6 === "::1" || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || v6.startsWith("ff");
}

async function checkPublic(url, lookup) {
  if (!["http:", "https:"].includes(url.protocol)) return false;
  if (url.port && !["80", "443"].includes(url.port)) return false;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (net.isIP(host)) return !privateAddress(host);
  if (!host.includes(".") || /\.(internal|local|localhost|flycast)$/.test(host)) return false;
  try {
    const addresses = await lookup(host, { all: true });
    return addresses.length > 0 && addresses.every((a) => !privateAddress(a.address));
  } catch {
    return false;
  }
}

// Fetches a public address as text, up to maxBytes. Returns { ok, url, text } or { ok: false, error }.
async function fetchText(address, { fetch, lookup, maxBytes }) {
  let url;
  try {
    url = new URL(address);
  } catch {
    return { ok: false, error: "not a web address" };
  }
  for (let hop = 0; hop <= 3; hop++) {
    if (!(await checkPublic(url, lookup))) return { ok: false, error: "not a public web address" };
    let response;
    try {
      response = await fetch(url.toString(), { redirect: "manual", headers: { "user-agent": USER_AGENT, accept: "text/html,application/xml,text/xml,*/*" }, signal: AbortSignal.timeout(TIMEOUT) });
    } catch {
      return { ok: false, error: "couldn't reach it" };
    }
    if (response.status >= 300 && response.status < 400 && response.headers.get("location")) {
      url = new URL(response.headers.get("location"), url);
      continue;
    }
    if (!response.ok) return { ok: false, error: `the website answered ${response.status}` };
    const reader = response.body?.getReader?.();
    if (!reader) return { ok: true, url: url.toString(), text: String(await response.text()).slice(0, maxBytes) };
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
      if (size >= maxBytes) {
        reader.cancel().catch(() => {});
        break;
      }
    }
    return { ok: true, url: url.toString(), text: Buffer.concat(chunks).toString("utf8") };
  }
  return { ok: false, error: "too many redirects" };
}

// --- Remembering results for a while ---

function cache(ttl, max = 500) {
  const entries = new Map();
  return async (key, make, now = Date.now()) => {
    const hit = entries.get(key);
    if (hit && now - hit.at < ttl) return hit.value;
    const value = await make();
    if (value.ok !== false) {
      entries.delete(key);
      entries.set(key, { at: now, value });
      if (entries.size > max) entries.delete(entries.keys().next().value);
    }
    return value;
  };
}
const sitemapCache = cache(HOUR, 50);
const previewCache = cache(6 * HOUR, 1000);

// --- The sitemap ---

const decodeEntities = (text) =>
  String(text)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");

const locs = (xml) => [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]]+?)\s*(?:\]\]>)?\s*<\/loc>/gi)].map((m) => decodeEntities(m[1]));
const sameSite = (a, b) => a.hostname.replace(/^www\./, "") === b.hostname.replace(/^www\./, "");

// Every page the site lists: { ok: true, pages: [url, …] } or { ok: false, error }.
export async function sitePages(site, { fetch = globalThis.fetch, lookup = dns.lookup, now } = {}) {
  const origin = normaliseWebsite(site);
  if (!origin) return { ok: false, error: "That isn't a website address." };
  return sitemapCache(
    origin,
    async () => {
      const options = { fetch, lookup, maxBytes: MAX_SITEMAP_BYTES };
      const robots = await fetchText(`${origin}/robots.txt`, options);
      const listed = robots.ok ? [...robots.text.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((m) => m[1]).slice(0, 3) : [];
      const queue = listed.length ? listed : [`${origin}/sitemap.xml`];
      const seen = new Set();
      const pages = new Set();
      let fetched = 0;
      while (queue.length && fetched < MAX_CHILD_SITEMAPS + 3 && pages.size < MAX_PAGES) {
        const address = queue.shift();
        if (seen.has(address)) continue;
        seen.add(address);
        const reply = await fetchText(address, options);
        fetched++;
        if (!reply.ok) continue;
        if (/<sitemapindex/i.test(reply.text)) {
          // Product sitemaps first: they're the ones florists want.
          const children = locs(reply.text).sort((a, b) => Number(/product/i.test(b)) - Number(/product/i.test(a)));
          queue.push(...children);
          continue;
        }
        for (const loc of locs(reply.text)) {
          try {
            if (sameSite(new URL(loc), new URL(origin))) pages.add(loc);
          } catch {}
          if (pages.size >= MAX_PAGES) break;
        }
      }
      if (!pages.size) return { ok: false, error: "We couldn't find a list of your website's pages (a sitemap)." };
      return { ok: true, pages: [...pages] };
    },
    now
  );
}

// --- Matching what the florist typed ---

const STOP_WORDS = new Set(["the", "and", "a", "an", "of", "with", "for", "in", "by", "our"]);

const wordsIn = (text) =>
  String(text)
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w && !STOP_WORDS.has(w));

// The last part of a page's address, as words: ".../the-ruby--handtied.htm" → "the ruby handtied".
function slugOf(address) {
  let path;
  try {
    path = new URL(address).pathname;
  } catch {
    return "";
  }
  const parts = path.split("/").filter(Boolean);
  let last = parts.at(-1) ?? "";
  try {
    last = decodeURIComponent(last);
  } catch {}
  return last.replace(/\.(html?|php|aspx?)$/i, "").replace(/[-_+]+/g, " ").replace(/\s+/g, " ").trim();
}

// A title made from the address, for when the page itself can't be read: "The Ruby Handtied".
export function titleFromAddress(address) {
  return slugOf(address).replace(/(^|\s)(\p{L})/gu, (_, space, letter) => space + letter.toUpperCase());
}

// The best few pages for what the florist typed, best first.
export function matchPages(pages, query, limit = 5) {
  const wanted = wordsIn(query);
  if (!wanted.length) return [];
  const joinedQuery = wanted.join("");
  const scored = [];
  for (const address of pages) {
    const words = wordsIn(slugOf(address)).filter((w) => !/^\d+$/.test(w));
    if (!words.length) continue;
    const joined = words.join("");
    let score = 0;
    let hits = 0;
    for (const w of wanted) {
      if (words.includes(w)) {
        score += 3;
        hits++;
      } else if (w.length >= 3 && joined.includes(w)) {
        score += 2;
        hits++;
      } else if (w.length >= 4 && words.some((x) => x.length >= 4 && (x.startsWith(w) || w.startsWith(x)))) {
        score += 1;
        hits++;
      }
    }
    if (!hits) continue;
    if (wanted.length > 1 && joined.includes(joinedQuery)) score += 2;
    scored.push({ address, score, fit: hits / Math.max(words.length, wanted.length), length: joined.length });
  }
  return scored
    .sort((a, b) => b.score - a.score || b.fit - a.fit || a.length - b.length)
    .slice(0, limit)
    .map((s) => s.address);
}

// --- A page's title and photo ---

const metaContent = (html, name) => {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const key = tag.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i)?.[1];
    if (key?.toLowerCase() === name) return decodeEntities(tag.match(/\bcontent\s*=\s*"([^"]*)"|\bcontent\s*=\s*'([^']*)'/i)?.slice(1).find((v) => v !== undefined) ?? "").trim();
  }
  return "";
};

const tidy = (text) => decodeEntities(String(text).replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

// { ok: true, url, title, image } (image may be null), or { ok: false, error }.
export async function pagePreview(address, { fetch = globalThis.fetch, lookup = dns.lookup, now } = {}) {
  return previewCache(
    address,
    async () => {
      const reply = await fetchText(address, { fetch, lookup, maxBytes: MAX_PAGE_BYTES });
      if (!reply.ok) return { ok: false, error: `We couldn't open that page (${reply.error}).` };
      const html = reply.text;
      // "The Ruby Handtied – buy online or call 01293 525383" → "The Ruby Handtied"
      const title =
        tidy(metaContent(html, "og:title")) ||
        tidy(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").split(/\s+[–—|]\s+|\s+-\s+/)[0] ||
        tidy(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? "") ||
        titleFromAddress(address);
      let image = null;
      const og = metaContent(html, "og:image");
      if (og) {
        try {
          const url = new URL(og, reply.url);
          if (["http:", "https:"].includes(url.protocol)) image = url.toString();
        } catch {}
      }
      return { ok: true, url: address, title: title.slice(0, 120), image };
    },
    now
  );
}

// The best few pages on the shop's website for what was typed, with their titles and photos.
export async function findPages(site, query, options = {}) {
  const listed = await sitePages(site, options);
  if (!listed.ok) return listed;
  const found = matchPages(listed.pages, query);
  const previews = await Promise.all(found.map((address) => pagePreview(address, options)));
  return {
    ok: true,
    pages: found.map((address, i) => (previews[i].ok ? { url: address, title: previews[i].title, image: previews[i].image } : { url: address, title: titleFromAddress(address), image: null })),
  };
}
