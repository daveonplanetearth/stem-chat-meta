// Offline tests for website.js: tidying typed links, tracking tags, reading a sitemap, matching a
// flower's name to its page, page previews, and only ever fetching public addresses. Run: npm test

import assert from "node:assert/strict";
import { findPages, matchPages, normaliseLink, normaliseWebsite, pagePreview, sitePages, titleFromAddress, withTracking } from "./website.js";

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

// A pretend web: address → body (or { status, location }). Every fetched address is recorded.
function web(pages, { address = "203.0.113.7" } = {}) {
  const fetched = [];
  const fetch = async (url, options) => {
    fetched.push(url);
    assert.equal(options.redirect, "manual", "redirects are checked, not followed blindly");
    const page = pages[url];
    if (page === undefined) return new Response("", { status: 404 });
    if (typeof page === "object") return new Response("", { status: page.status, headers: { location: page.location } });
    return new Response(page, { status: 200 });
  };
  const lookup = async (host) => [{ address: typeof address === "function" ? address(host) : address, family: 4 }];
  return { fetch, lookup, fetched };
}

await test("typed links and websites are tidied: no https:// needed, spaces dropped", () => {
  assert.equal(normaliseLink(" flowerscrawley.co.uk/ruby.htm "), "https://flowerscrawley.co.uk/ruby.htm");
  assert.equal(normaliseLink("www.flowerscrawley.co.uk/the ruby.htm"), "https://www.flowerscrawley.co.uk/theruby.htm");
  assert.equal(normaliseLink("https://a.co.uk/x"), "https://a.co.uk/x");
  assert.equal(normaliseLink("http://a.co.uk/x"), "http://a.co.uk/x");
  assert.equal(normaliseLink("//a.co.uk/x"), "https://a.co.uk/x");
  assert.equal(normaliseLink("a.co.uk:443/x"), "https://a.co.uk:443/x");
  assert.equal(normaliseLink(""), "");
  assert.equal(normaliseWebsite("flowerscrawley.co.uk/about-us.htm"), "https://flowerscrawley.co.uk");
  assert.equal(normaliseWebsite("https://www.flowerscrawley.co.uk/"), "https://www.flowerscrawley.co.uk");
  assert.equal(normaliseWebsite("my shop"), null);
  assert.equal(normaliseWebsite("ftp://a.co.uk"), null);
});

await test("tracking tags are added once, and a link's own tags are kept", () => {
  assert.equal(withTracking("https://a.co.uk/ruby.htm", "RUBY"), "https://a.co.uk/ruby.htm?utm_source=instagram&utm_medium=stemchat&utm_campaign=ruby");
  assert.equal(withTracking("https://a.co.uk/x?size=large", "PEONY"), "https://a.co.uk/x?size=large&utm_source=instagram&utm_medium=stemchat&utm_campaign=peony");
  const tagged = "https://a.co.uk/x?utm_source=newsletter";
  assert.equal(withTracking(tagged, "RUBY"), tagged);
  assert.equal(withTracking(withTracking("https://a.co.uk/x", "RUBY"), "RUBY"), withTracking("https://a.co.uk/x", "RUBY"), "saving again changes nothing");
  assert.equal(withTracking("not a link", "RUBY"), "not a link");
});

await test("a flower's name finds its page: whole words first, then joined-up and partial words", () => {
  const pages = [
    "https://s.co.uk/",
    "https://s.co.uk/about-us.htm",
    "https://s.co.uk/design-20241094/the-ruby--handtied.htm",
    "https://s.co.uk/design-20241074/pearl---handtied.htm",
    "https://s.co.uk/design-20200240/the-naomi-rose-hand-tied.htm",
    "https://s.co.uk/design-20224045/red-rose-%26-berry-vase.htm",
    "https://s.co.uk/products/ruby-and-rose-bouquet/",
  ];
  assert.equal(matchPages(pages, "Ruby Handtied")[0], pages[2]);
  assert.deepEqual(matchPages(pages, "ruby").slice(0, 2), [pages[2], pages[6]], "the closer fit first");
  assert.equal(matchPages(pages, "hand-tied")[0], pages[4]);
  assert.ok(matchPages(pages, "hand-tied").includes(pages[2]), "hand-tied also finds handtied");
  assert.equal(matchPages(pages, "red roses")[0], pages[5]);
  assert.deepEqual(matchPages(pages, "xyzzy"), []);
  assert.deepEqual(matchPages(pages, "  "), []);
  assert.equal(titleFromAddress(pages[5]), "Red Rose & Berry Vase");
  assert.equal(titleFromAddress(pages[6]), "Ruby And Rose Bouquet");
});

await test("the sitemap: robots.txt's Sitemap line, a sitemap index (products first), only the shop's own pages", async () => {
  const w = web({
    "https://shop-a.co.uk/robots.txt": "User-agent: *\nSitemap: https://shop-a.co.uk/sitemap_index.xml",
    "https://shop-a.co.uk/sitemap_index.xml": `<sitemapindex><sitemap><loc>https://shop-a.co.uk/sitemap-pages.xml</loc></sitemap><sitemap><loc>https://shop-a.co.uk/sitemap-products.xml</loc></sitemap></sitemapindex>`,
    "https://shop-a.co.uk/sitemap-products.xml": `<urlset><url><loc><![CDATA[https://shop-a.co.uk/products/ruby]]></loc></url><url><loc>https://elsewhere.com/x</loc></url></urlset>`,
    "https://shop-a.co.uk/sitemap-pages.xml": `<urlset><url><loc>https://www.shop-a.co.uk/about?a=1&amp;b=2</loc></url></urlset>`,
  });
  const listed = await sitePages("shop-a.co.uk", w);
  assert.deepEqual(listed, { ok: true, pages: ["https://shop-a.co.uk/products/ruby", "https://www.shop-a.co.uk/about?a=1&b=2"] });
  const before = w.fetched.length;
  await sitePages("shop-a.co.uk", w);
  assert.equal(w.fetched.length, before, "kept for a while, not fetched again");

  const plain = web({ "https://shop-b.co.uk/sitemap.xml": `<urlset><url><loc>https://shop-b.co.uk/ruby.htm</loc></url></urlset>` });
  assert.deepEqual((await sitePages("https://shop-b.co.uk", plain)).pages, ["https://shop-b.co.uk/ruby.htm"], "no robots.txt: /sitemap.xml");
  const none = await sitePages("shop-c.co.uk", web({}));
  assert.equal(none.ok, false);
  assert.match(none.error, /couldn't find a list of your website's pages/);
  assert.equal((await sitePages("not a website", web({}))).ok, false);
});

await test("a page's preview: og:title or the title's first part, og:image made absolute", async () => {
  const w = web({
    "https://shop-d.co.uk/ruby.htm": `<html><head><title>The Ruby  Handtied – buy online or call 01293 525383</title><meta property="og:image" content="/upload/ruby.jpg"/></head></html>`,
    "https://shop-d.co.uk/peony.htm": `<meta content="Peony &amp; Rose" property="og:title"><meta property="og:image" content="javascript:alert(1)">`,
    "https://shop-d.co.uk/lily.htm": `<h1>Simply <b>Lilies</b></h1>`,
  });
  assert.deepEqual(await pagePreview("https://shop-d.co.uk/ruby.htm", w), { ok: true, url: "https://shop-d.co.uk/ruby.htm", title: "The Ruby Handtied", image: "https://shop-d.co.uk/upload/ruby.jpg" });
  assert.deepEqual(await pagePreview("https://shop-d.co.uk/peony.htm", w), { ok: true, url: "https://shop-d.co.uk/peony.htm", title: "Peony & Rose", image: null }, "only web addresses as images");
  assert.equal((await pagePreview("https://shop-d.co.uk/lily.htm", w)).title, "Simply Lilies");
  assert.match((await pagePreview("https://shop-d.co.uk/gone.htm", w)).error, /the website answered 404/);
});

await test("only public addresses are fetched, after every redirect", async () => {
  for (const address of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "::1", "fdaa:0:1::3", "fe80::1", "::ffff:10.0.0.1"]) {
    const w = web({ "https://shop-e.co.uk/x": "<title>x</title>" }, { address });
    const reply = await pagePreview("https://shop-e.co.uk/x", w);
    assert.equal(reply.ok, false, address);
    assert.equal(w.fetched.length, 0, `${address} isn't fetched`);
  }
  for (const link of ["http://localhost/x", "http://127.0.0.1/x", "http://[::1]/x", "http://stem-chat.internal/x", "https://shop-e.co.uk:8080/x", "file:///etc/passwd", "http://intranet/x"]) {
    const w = web({});
    assert.equal((await pagePreview(link, w)).ok, false, link);
    assert.equal(w.fetched.length, 0, link);
  }
  const redirected = web(
    { "https://shop-f.co.uk/x": { status: 302, location: "http://inside.example/secret" }, "http://inside.example/secret": "<title>secret</title>" },
    { address: (host) => (host === "inside.example" ? "10.0.0.5" : "203.0.113.7") }
  );
  assert.equal((await pagePreview("https://shop-f.co.uk/x", redirected)).ok, false);
  assert.deepEqual(redirected.fetched, ["https://shop-f.co.uk/x"], "a redirect to a private address isn't followed");
  const hops = web({ "https://shop-g.co.uk/a": { status: 301, location: "/b" }, "https://shop-g.co.uk/b": "<title>B page</title>" });
  assert.equal((await pagePreview("https://shop-g.co.uk/a", hops)).title, "B page", "ordinary redirects are followed");
  const loop = web({ "https://shop-h.co.uk/a": { status: 302, location: "/a" } });
  assert.match((await pagePreview("https://shop-h.co.uk/a", loop)).error, /too many redirects/);
});

await test("finding pages: matches with their titles and photos", async () => {
  const w = web({
    "https://shop-i.co.uk/sitemap.xml": `<urlset><url><loc>https://shop-i.co.uk/the-ruby-handtied.htm</loc></url><url><loc>https://shop-i.co.uk/tulips.htm</loc></url></urlset>`,
    "https://shop-i.co.uk/the-ruby-handtied.htm": `<meta property="og:title" content="The Ruby Handtied"><meta property="og:image" content="https://cdn.shop-i.co.uk/ruby.jpg">`,
  });
  assert.deepEqual(await findPages("shop-i.co.uk", "ruby", w), { ok: true, pages: [{ url: "https://shop-i.co.uk/the-ruby-handtied.htm", title: "The Ruby Handtied", image: "https://cdn.shop-i.co.uk/ruby.jpg" }] });
  assert.deepEqual(await findPages("shop-i.co.uk", "orchid", w), { ok: true, pages: [] });
});

console.log(`\n${passed} tests passed`);
