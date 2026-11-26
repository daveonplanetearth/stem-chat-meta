// Saving posts with comment keywords and the comments that matched them (the Comment keywords PRD,
// migration 12). store.js builds this once; database.forShop(id).posts is one shop's, and
// database.posts has the few things that look across shops (the scheduler and the comment checks).

// The states in which a post's keyword is in use (and so must be unique among the shop's posts).
export const ACTIVE_STATES = ["scheduled", "publishing", "live"];

const iso = (d) => (d ? new Date(d).toISOString() : null);

// Columns a post can be saved or edited with, from the camelCase names the code uses.
const POST_FIELDS = {
  source: "source",
  state: "state",
  paused: "paused",
  igMediaId: "ig_media_id",
  permalink: "permalink",
  thumbnailUrl: "thumbnail_url",
  caption: "caption",
  photoPath: "photo_path",
  keyword: "keyword",
  product: "product",
  price: "price",
  publicReply: "public_reply",
  dmText: "dm_text",
  link: "link",
  buttonLabel: "button_label",
  scheduledAt: "scheduled_at",
  publishedAt: "published_at",
  containerId: "container_id",
  attempts: "attempts",
  nextTryAt: "next_try_at",
  error: "error",
};

const MATCH_FIELDS = {
  skipped: "skipped",
  replyState: "reply_state",
  replyId: "reply_id",
  replyAttempts: "reply_attempts",
  replyError: "reply_error",
  dmState: "dm_state",
  dmId: "dm_id",
  dmAttempts: "dm_attempts",
  dmError: "dm_error",
  nextTryAt: "next_try_at",
};

function toValue(value) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "boolean") return value ? 1 : 0;
  return value ?? null;
}

export function toPost(row) {
  if (!row) return null;
  return {
    id: row.id,
    shopId: row.shop_id,
    source: row.source,
    state: row.state,
    paused: Boolean(row.paused),
    igMediaId: row.ig_media_id,
    permalink: row.permalink,
    thumbnailUrl: row.thumbnail_url,
    caption: row.caption,
    photoPath: row.photo_path,
    keyword: row.keyword,
    product: row.product,
    price: row.price,
    publicReply: row.public_reply,
    dmText: row.dm_text,
    link: row.link,
    buttonLabel: row.button_label,
    scheduledAt: row.scheduled_at,
    publishedAt: row.published_at,
    containerId: row.container_id,
    attempts: row.attempts,
    nextTryAt: row.next_try_at,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toMatch(row) {
  if (!row) return null;
  return {
    id: row.id,
    shopId: row.shop_id,
    postId: row.post_id,
    commentId: row.comment_id,
    commenterId: row.commenter_id,
    username: row.username,
    text: row.text,
    commentedAt: row.commented_at,
    matchedAt: row.matched_at,
    skipped: row.skipped,
    replyState: row.reply_state,
    replyId: row.reply_id,
    replyAttempts: row.reply_attempts,
    replyError: row.reply_error,
    dmState: row.dm_state,
    dmId: row.dm_id,
    dmAttempts: row.dm_attempts,
    dmError: row.dm_error,
    nextTryAt: row.next_try_at,
  };
}

export function createPostStore(db) {
  const active = ACTIVE_STATES.map((s) => `'${s}'`).join(", ");
  const statements = {
    insertPost: db.prepare(`
      INSERT INTO posts (shop_id, source, state, paused, ig_media_id, permalink, thumbnail_url, caption, photo_path, keyword,
        product, price, public_reply, dm_text, link, button_label, scheduled_at, published_at, created_at, updated_at)
      VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getPost: db.prepare(`SELECT * FROM posts WHERE shop_id = ? AND id = ?`),
    listPosts: db.prepare(`SELECT * FROM posts WHERE shop_id = ? AND state != 'cancelled' ORDER BY COALESCE(published_at, scheduled_at, created_at) DESC, id DESC LIMIT ?`),
    postForMedia: db.prepare(`SELECT * FROM posts WHERE shop_id = ? AND ig_media_id = ?`),
    activeWithKeyword: db.prepare(`SELECT * FROM posts WHERE shop_id = ? AND keyword = ? AND paused = 0 AND state IN (${active})`),
    // Posts whose comments are checked: live, with a keyword in use.
    watched: db.prepare(`SELECT * FROM posts WHERE state = 'live' AND paused = 0 AND ig_media_id IS NOT NULL ORDER BY shop_id, id`),
    // Posts to publish now: scheduled for now or earlier, or publishing and due another try.
    duePosts: db.prepare(`
      SELECT * FROM posts
      WHERE (state = 'scheduled' AND scheduled_at <= ?) OR (state = 'publishing' AND (next_try_at IS NULL OR next_try_at <= ?))
      ORDER BY scheduled_at, id
    `),
    // Photos to delete: a week after publishing, or once a post is cancelled or failed for good.
    oldPhotos: db.prepare(`
      SELECT * FROM posts WHERE photo_path IS NOT NULL
        AND ((state IN ('live', 'removed') AND published_at <= ?) OR (state IN ('cancelled', 'failed') AND updated_at <= ?))
    `),

    insertMatch: db.prepare(`
      INSERT OR IGNORE INTO keyword_matches (shop_id, post_id, comment_id, commenter_id, username, text, commented_at, matched_at,
        skipped, reply_state, dm_state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getMatch: db.prepare(`SELECT * FROM keyword_matches WHERE shop_id = ? AND id = ?`),
    matchForComment: db.prepare(`SELECT * FROM keyword_matches WHERE comment_id = ?`),
    matchesForPost: db.prepare(`SELECT * FROM keyword_matches WHERE shop_id = ? AND post_id = ? ORDER BY matched_at DESC, id DESC LIMIT ? OFFSET ?`),
    // Whether this person has already been sent (or is being sent) a DM for this post.
    dmAlready: db.prepare(`
      SELECT 1 FROM keyword_matches WHERE shop_id = ? AND post_id = ? AND commenter_id = ? AND dm_state IN ('pending', 'sent') AND skipped IS NULL LIMIT 1
    `),
    totals: db.prepare(`
      SELECT post_id,
        COUNT(*) AS matched,
        SUM(reply_state = 'sent') AS replies,
        SUM(dm_state = 'sent') AS dms,
        SUM(reply_state = 'failed' OR dm_state = 'failed') AS failed
      FROM keyword_matches WHERE shop_id = ? GROUP BY post_id
    `),
    dueMatches: db.prepare(`SELECT * FROM keyword_matches WHERE next_try_at IS NOT NULL AND next_try_at <= ? ORDER BY next_try_at, id LIMIT 50`),
    deleteMatchesBefore: db.prepare(`DELETE FROM keyword_matches WHERE shop_id = ? AND matched_at < ?`),
    deleteMatchesFor: db.prepare(`DELETE FROM keyword_matches WHERE shop_id = ? AND commenter_id = ?`),
  };

  function update(table, fields, map, where, values) {
    const sets = [];
    const params = [];
    for (const [key, value] of Object.entries(fields)) {
      if (!(key in map)) throw new Error(`Unknown field ${key}`);
      sets.push(`${map[key]} = ?`);
      params.push(toValue(value));
    }
    if (!sets.length) return;
    db.prepare(`UPDATE ${table} SET ${sets.join(", ")} WHERE ${where}`).run(...params, ...values);
  }

  function forShop(shopId) {
    return {
      // Returns the new post's id. Throws if the keyword is already in use on another active post.
      createPost({ source = "stem_chat", state, igMediaId = null, permalink = null, thumbnailUrl = null, caption = null, photoPath = null, keyword, product = null, price = null, publicReply, dmText, link = null, buttonLabel = null, scheduledAt = null, publishedAt = null, at = new Date() }) {
        const result = statements.insertPost.run(
          shopId, source, state, igMediaId, permalink, thumbnailUrl, caption, photoPath, keyword, product, price, publicReply, dmText,
          link, buttonLabel, iso(scheduledAt), iso(publishedAt), at.toISOString(), at.toISOString()
        );
        return Number(result.lastInsertRowid);
      },

      getPost: (id) => toPost(statements.getPost.get(shopId, Number(id))),

      updatePost(id, fields, at = new Date()) {
        update("posts", { ...fields }, POST_FIELDS, "shop_id = ? AND id = ?", [shopId, Number(id)]);
        db.prepare(`UPDATE posts SET updated_at = ? WHERE shop_id = ? AND id = ?`).run(at.toISOString(), shopId, Number(id));
      },

      listPosts: (limit = 100) => statements.listPosts.all(shopId, limit).map(toPost),

      postForMedia: (mediaId) => toPost(statements.postForMedia.get(shopId, String(mediaId))),

      // The active post using this keyword, or null.
      postWithKeyword: (keyword) => toPost(statements.activeWithKeyword.get(shopId, keyword)),

      // Records a comment that matched. Returns the match, or null if this comment was already seen.
      addMatch({ postId, commentId, commenterId = null, username = null, text = null, commentedAt = null, skipped = null, at = new Date() }) {
        const state = skipped ? "skipped" : "pending";
        const result = statements.insertMatch.run(
          shopId, postId, String(commentId), commenterId ? String(commenterId) : null, username, text, iso(commentedAt), at.toISOString(), skipped, state, state
        );
        if (Number(result.changes) === 0) return null;
        return toMatch(statements.getMatch.get(shopId, Number(result.lastInsertRowid)));
      },

      getMatch: (id) => toMatch(statements.getMatch.get(shopId, Number(id))),

      updateMatch(id, fields) {
        update("keyword_matches", fields, MATCH_FIELDS, "shop_id = ? AND id = ?", [shopId, Number(id)]);
      },

      matchesForPost: (postId, { limit = 50, offset = 0 } = {}) => statements.matchesForPost.all(shopId, Number(postId), limit, offset).map(toMatch),

      dmAlreadySent: (postId, commenterId) => Boolean(statements.dmAlready.get(shopId, Number(postId), String(commenterId))),

      // { [postId]: { matched, replies, dms, failed } }
      totals() {
        const out = {};
        for (const r of statements.totals.all(shopId)) {
          out[r.post_id] = { matched: Number(r.matched), replies: Number(r.replies ?? 0), dms: Number(r.dms ?? 0), failed: Number(r.failed ?? 0) };
        }
        return out;
      },

      deleteMatchesOlderThan(days, now = new Date()) {
        return Number(statements.deleteMatchesBefore.run(shopId, new Date(now - days * 86400000).toISOString()).changes);
      },

      // A data deletion request: everything kept about one commenter.
      deleteMatchesFor(commenterId) {
        return Number(statements.deleteMatchesFor.run(shopId, String(commenterId)).changes);
      },
    };
  }

  return {
    forShop,
    watchedPosts: () => statements.watched.all().map(toPost),
    duePosts: (now = new Date()) => statements.duePosts.all(now.toISOString(), now.toISOString()).map(toPost),
    dueMatches: (now = new Date()) => statements.dueMatches.all(now.toISOString()).map(toMatch),
    matchForComment: (commentId) => toMatch(statements.matchForComment.get(String(commentId))),
    oldPhotos: (now = new Date(), keepDays = 7) => {
      const before = new Date(now - keepDays * 86400000).toISOString();
      return statements.oldPhotos.all(before, now.toISOString()).map(toPost);
    },
  };
}
