// Publishing a florist's photo post to Instagram (the Comment keywords PRD, B2 and B3), now or at its
// scheduled time. The photo is kept under the data folder with a random name and served at
// PUBLIC_URL/post-photos/<name>.jpg so Meta can fetch it; it's deleted a week after publishing.
//
// Publishing: check the account's publishing limit, create a media container from the photo's URL and
// caption, wait for it to be ready, publish it, then save the media ID and its link. A post is marked
// "publishing" before anything is sent, so it's never published twice: a post still "publishing"
// (say, after a restart) carries on from its container if it has one.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isTemporary, plainError } from "./keywords.js";

const MINUTE = 60 * 1000;
export const PHOTO_ROUTE = "/post-photos/";
export const MAX_TRIES = 4; // the first try and 3 more, a minute apart
const CONTAINER_WAITS = [2000, 3000, 5000, 10000, 20000, 30000, 50000]; // about 2 minutes in all

// Saves a checked JPEG and returns its file name.
export function savePhoto(dir, buffer) {
  fs.mkdirSync(dir, { recursive: true });
  const name = `${crypto.randomBytes(18).toString("base64url")}.jpg`;
  fs.writeFileSync(path.join(dir, name), buffer);
  return name;
}

export const photoUrl = (publicUrl, name) => `${String(publicUrl).replace(/\/$/, "")}${PHOTO_ROUTE}${name}`;

// Serves GET /post-photos/<name>.jpg from dir. Returns true if the request was for a photo.
export function servePhoto({ req, res, url, dir }) {
  if (!url.pathname.startsWith(PHOTO_ROUTE)) return false;
  const name = url.pathname.slice(PHOTO_ROUTE.length);
  const file = /^[A-Za-z0-9_-]{24}\.jpg$/.test(name) ? path.join(dir, name) : null;
  if (req.method !== "GET" || !file || !fs.existsSync(file)) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
    return true;
  }
  res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=3600", "X-Robots-Tag": "noindex" });
  fs.createReadStream(file).pipe(res);
  return true;
}

// Deletes photos no longer needed: a week after publishing, or once a post is cancelled or failed.
export function deleteOldPhotos({ database, dir, now = new Date() }) {
  let removed = 0;
  for (const post of database.posts.oldPhotos(now)) {
    try {
      fs.rmSync(path.join(dir, path.basename(post.photoPath)), { force: true });
    } catch (err) {
      console.warn(`Couldn't delete the photo for post ${post.id}: ${err.message}`);
      continue;
    }
    database.forShop(post.shopId).posts.updatePost(post.id, { photoPath: null }, now);
    removed++;
  }
  return removed;
}

// Publishes one post (state scheduled or publishing). shop: from shop-context.js. publicUrl: where
// Meta can fetch the photo. sleep: replaceable in tests. Returns the post as saved.
export async function publishPost({ shop, post, publicUrl, now = () => new Date(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), alert = () => {} }) {
  const posts = shop.store.posts;
  const api = shop.instagramApi;
  const save = (fields) => posts.updatePost(post.id, fields, now());
  const attempts = post.attempts + 1;
  save({ state: "publishing", attempts, error: null, nextTryAt: null });

  // Something went wrong: try again in a minute if it's worth it, otherwise mark the post failed.
  const failed = (reply, what) => {
    const error = `${what}: ${plainError(reply)}`;
    console.warn(`Publishing post ${post.id} (shop ${shop.shopId}), try ${attempts}: ${error}`);
    if ((isTemporary(reply) || reply.error === "not_connected") && attempts < MAX_TRIES) {
      save({ state: "publishing", error, nextTryAt: new Date(now().getTime() + MINUTE) });
    } else {
      save({ state: "failed", error, nextTryAt: null });
      alert("post_failed", shop.shopId, `post ${post.id} (${post.keyword}): ${error}`);
    }
    return posts.getPost(post.id);
  };

  if (!api) return failed({ error: "not_connected" }, "Couldn't publish");
  if (!publicUrl) return failed({ error: "PUBLIC_URL isn't set" }, "Couldn't publish");

  let containerId = post.containerId;
  if (!containerId) {
    // Instagram allows apps a limited number of posts a day (100 when written).
    const limit = await api.client.publishingLimit(api.igUserId, api.token);
    if (limit.ok) {
      const row = limit.data?.data?.[0];
      const used = Number(row?.quota_usage ?? 0);
      const total = Number(row?.config?.quota_total ?? 100);
      if (used >= total) return failed({ error: "limit", retryable: true }, `Instagram allows ${total} posts a day from apps, and that's been reached`);
    }
    if (!post.photoPath) return failed({ error: "no photo" }, "The photo has gone: choose it again");
    const created = await api.client.createMedia(api.igUserId, api.token, { imageUrl: photoUrl(publicUrl, path.basename(post.photoPath)), caption: post.caption ?? "" });
    if (!created.ok || !created.data?.id) return failed(created, "Instagram didn't take the photo");
    containerId = String(created.data.id);
    save({ containerId });
  }

  // Wait for Instagram to finish with the photo.
  for (let i = 0; ; i++) {
    const status = await api.client.containerStatus(containerId, api.token);
    const code = status.ok ? status.data?.status_code : null;
    if (code === "FINISHED") break;
    if (code === "PUBLISHED") {
      // Published before a restart, before its media ID was saved: find it among the latest posts.
      const recent = await api.client.recentMedia(api.igUserId, api.token, 5);
      const found = recent.ok ? (recent.data?.data ?? []).find((m) => (m.caption ?? "") === (post.caption ?? "")) : null;
      if (found) return finish(String(found.id));
      return failed({ error: "published, but not found" }, "Instagram published it, but Stem Chat couldn't find the post: add the keyword to it from your recent posts");
    }
    if (code === "ERROR" || code === "EXPIRED") {
      save({ containerId: null });
      return failed({ error: status.data?.status ?? code }, "Instagram couldn't use the photo");
    }
    if (i >= CONTAINER_WAITS.length) return failed({ error: "still processing", retryable: true }, "Instagram is still working on the photo");
    await sleep(CONTAINER_WAITS[i]);
  }

  const published = await api.client.publishMedia(api.igUserId, api.token, containerId);
  if (!published.ok || !published.data?.id) return failed(published, "Instagram didn't publish it");
  return finish(String(published.data.id));

  async function finish(mediaId) {
    const info = await api.client.media(mediaId, api.token);
    save({
      state: "live",
      igMediaId: mediaId,
      permalink: info.ok ? (info.data.permalink ?? null) : null,
      thumbnailUrl: info.ok ? (info.data.media_url ?? info.data.thumbnail_url ?? null) : null,
      publishedAt: now(),
      error: null,
      nextTryAt: null,
    });
    console.log(`Published post ${post.id} (${post.keyword}) for shop ${shop.shopId}`);
    return posts.getPost(post.id);
  }
}

// Publishes every post that's due, one at a time. Returns how many were tried.
let running = false;
export async function publishDue({ database, shopFor, publicUrl, now = () => new Date(), alert, sleep }) {
  if (running) return 0;
  running = true;
  let tried = 0;
  try {
    for (const post of database.posts.duePosts(now())) {
      await publishPost({ shop: shopFor(post.shopId), post, publicUrl, now, alert, sleep });
      tried++;
    }
  } finally {
    running = false;
  }
  return tried;
}
