// Numbered changes to the database. Each runs once, in order, inside a transaction, and
// PRAGMA user_version records the last one applied. Before any change runs on an existing
// database file, a copy is saved next to it.
// To change the schema, add a new migration to the end of the list. Never edit, reorder or
// remove one that has already run on a real database.

import path from "node:path";

export const MIGRATIONS = [
  {
    version: 1,
    name: "Demo schema",
    // The single-shop demo's tables. Databases created before migrations existed already have
    // some of them, possibly without later columns, so this both creates and upgrades.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS customers (
          wa_id       TEXT PRIMARY KEY,
          name        TEXT,
          first_seen  TEXT NOT NULL,
          last_seen   TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS messages (
          id          TEXT PRIMARY KEY,
          wa_id       TEXT NOT NULL,
          direction   TEXT NOT NULL CHECK (direction IN ('in', 'out')),
          type        TEXT NOT NULL,
          body        TEXT,
          created_at  TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS messages_by_customer ON messages (wa_id, created_at);

        CREATE TABLE IF NOT EXISTS conversation_state (
          wa_id                 TEXT PRIMARY KEY,
          awaiting              TEXT,
          last_greeting_at      TEXT
        );

        -- One row per enquiry the florist should see: wedding, funeral, "talk to the florist" or a general message.
        CREATE TABLE IF NOT EXISTS enquiries (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          wa_id             TEXT NOT NULL,
          type              TEXT NOT NULL,
          details           TEXT,
          status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered')),
          created_at        TEXT NOT NULL,
          answered_at       TEXT,
          last_nudged_at    TEXT,
          window_warned_at  TEXT
        );
        CREATE INDEX IF NOT EXISTS enquiries_by_status ON enquiries (status, created_at);

        -- Links each alert sent to the florist to the customer it's about,
        -- so when the florist replies to an alert we know who to send it to.
        CREATE TABLE IF NOT EXISTS relay_messages (
          alert_id    TEXT PRIMARY KEY,
          wa_id       TEXT NOT NULL,
          enquiry_id  INTEGER,
          created_at  TEXT NOT NULL
        );

        -- Small settings the service remembers, e.g. when the last morning digest was sent.
        CREATE TABLE IF NOT EXISTS kv (
          key    TEXT PRIMARY KEY,
          value  TEXT
        );
      `);

      // Handover to a person: until when, and why.
      addColumns(db, "conversation_state", { handover_until: "TEXT", handover_reason: "TEXT" });
      // Whether the shop was open when each enquiry arrived (1 or 0), recorded at the time,
      // so changing opening hours later doesn't rewrite the summary.
      addColumns(db, "enquiries", { arrived_while_open: "INTEGER" });
      // Who sent each message (customer, assistant, team, florist, system) and any photo's media ID, for the inbox.
      addColumns(db, "messages", { sender: "TEXT", media_id: "TEXT" });
    },
  },
  {
    version: 2,
    name: "Shops",
    // One database for many florists. Adds shops, their settings and WhatsApp connections, and
    // rebuilds every demo table with a shop_id. Data from the single-shop demo becomes shop 1.
    up(db) {
      db.exec(`
        CREATE TABLE shops (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          name         TEXT NOT NULL,
          status       TEXT NOT NULL DEFAULT 'invited' CHECK (status IN
                         ('invited', 'signed_up', 'details_done', 'connecting', 'connected', 'live', 'disconnected')),
          approved_at  TEXT,
          timezone     TEXT NOT NULL DEFAULT 'Europe/London',
          created_at   TEXT NOT NULL
        );

        -- Replaces settings.json. Lists and objects are stored as JSON text.
        CREATE TABLE shop_settings (
          shop_id                  INTEGER PRIMARY KEY REFERENCES shops (id),
          opening_hours            TEXT,
          closed_days              TEXT,
          delivery_zones           TEXT,
          greeting                 TEXT,
          never_say                TEXT,
          quiet_hours_after_reply  INTEGER NOT NULL DEFAULT 12,
          town                     TEXT,
          collection_address       TEXT,
          usual_reply_time         TEXT,
          florist_alert_phone      TEXT,
          extra                    TEXT,
          updated_at               TEXT NOT NULL
        );

        -- A shop's WhatsApp number. Old connections are kept, marked disconnected.
        -- The token is encrypted (see tokens.js); key_id says which key encrypted it.
        CREATE TABLE whatsapp_connections (
          id               INTEGER PRIMARY KEY AUTOINCREMENT,
          shop_id          INTEGER NOT NULL REFERENCES shops (id),
          status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disconnected')),
          waba_id          TEXT NOT NULL,
          phone_number_id  TEXT NOT NULL,
          display_number   TEXT,
          verified_name    TEXT,
          token_encrypted  TEXT,
          key_id           TEXT,
          connected_at     TEXT NOT NULL,
          disconnected_at  TEXT,
          deadline_at      TEXT,
          health           TEXT NOT NULL DEFAULT 'green' CHECK (health IN ('green', 'amber', 'red')),
          last_webhook_at  TEXT,
          flow_ids         TEXT,
          template_names   TEXT
        );
        -- One active connection per shop, and a number or WhatsApp account can't be active for two shops.
        CREATE UNIQUE INDEX one_active_connection_per_shop ON whatsapp_connections (shop_id) WHERE status = 'active';
        CREATE UNIQUE INDEX active_phone_number ON whatsapp_connections (phone_number_id) WHERE status = 'active';
        CREATE UNIQUE INDEX active_waba ON whatsapp_connections (waba_id) WHERE status = 'active';
      `);

      const hasDemoData = Object.keys(SHOP_TABLES).some(
        (table) => db.prepare(`SELECT EXISTS (SELECT 1 FROM ${table}) AS found`).get().found
      );
      if (hasDemoData) {
        db.exec(`
          INSERT INTO shops (id, name, status, approved_at, created_at)
          VALUES (1, 'Demo shop', 'live', strftime('%Y-%m-%dT%H:%M:%fZ'), strftime('%Y-%m-%dT%H:%M:%fZ'))
        `);
      }

      for (const [table, { columns, create, indexes = [] }] of Object.entries(SHOP_TABLES)) {
        db.exec(create(`${table}_new`));
        db.exec(`
          INSERT INTO ${table}_new (shop_id, ${columns})
          SELECT 1, ${columns} FROM ${table} ORDER BY rowid
        `);
        db.exec(`DROP TABLE ${table}`);
        db.exec(`ALTER TABLE ${table}_new RENAME TO ${table}`);
        for (const index of indexes) db.exec(index);
      }
    },
  },
  {
    version: 3,
    name: "Sign-in",
    // People who sign in (shop owners and the super-admin), invitations, emailed sign-in links,
    // sessions, terms acceptances, and logs of who did what and how far each shop has got.
    up(db) {
      db.exec(`
        -- shop_id is empty for the super-admin. Emails are stored in lower case.
        -- The authenticator-app secret is encrypted like shop tokens (see tokens.js). It's set up but
        -- not yet on until totp_enabled_at is set. totp_last_step stops a code being used twice.
        CREATE TABLE users (
          id                     INTEGER PRIMARY KEY AUTOINCREMENT,
          shop_id                INTEGER REFERENCES shops (id),
          email                  TEXT NOT NULL UNIQUE,
          name                   TEXT,
          role                   TEXT NOT NULL CHECK (role IN ('owner', 'staff', 'super_admin')),
          totp_secret_encrypted  TEXT,
          totp_key_id            TEXT,
          totp_enabled_at        TEXT,
          totp_last_step         INTEGER,
          created_at             TEXT NOT NULL,
          last_sign_in_at        TEXT
        );

        CREATE TABLE invites (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          shop_id      INTEGER NOT NULL REFERENCES shops (id),
          email        TEXT NOT NULL,
          created_by   INTEGER REFERENCES users (id),
          created_at   TEXT NOT NULL,
          expires_at   TEXT NOT NULL,
          revoked_at   TEXT,
          accepted_at  TEXT
        );

        -- Emailed links. Only a hash of each token is kept; each works once, until it expires.
        CREATE TABLE login_tokens (
          token_hash  TEXT PRIMARY KEY,
          purpose     TEXT NOT NULL CHECK (purpose IN ('sign_in', 'invite')),
          user_id     INTEGER REFERENCES users (id),
          invite_id   INTEGER REFERENCES invites (id),
          created_at  TEXT NOT NULL,
          expires_at  TEXT NOT NULL,
          used_at     TEXT
        );

        -- Only a hash of each session ID is kept. second_factor_at: when the authenticator code was
        -- checked this session. acting_shop_id: the shop the super-admin has opened.
        CREATE TABLE sessions (
          id_hash           TEXT PRIMARY KEY,
          user_id           INTEGER NOT NULL REFERENCES users (id),
          created_at        TEXT NOT NULL,
          expires_at        TEXT NOT NULL,
          last_seen_at      TEXT NOT NULL,
          second_factor_at  TEXT,
          acting_shop_id    INTEGER REFERENCES shops (id)
        );
        CREATE INDEX sessions_by_user ON sessions (user_id);

        CREATE TABLE acceptances (
          user_id        INTEGER NOT NULL REFERENCES users (id),
          terms_version  TEXT NOT NULL,
          accepted_at    TEXT NOT NULL,
          PRIMARY KEY (user_id, terms_version)
        );

        -- Super-admin actions, invitations, sign-ins to shops, connects and disconnects. IDs only.
        CREATE TABLE audit_log (
          id       INTEGER PRIMARY KEY AUTOINCREMENT,
          at       TEXT NOT NULL,
          user_id  INTEGER REFERENCES users (id),
          shop_id  INTEGER REFERENCES shops (id),
          action   TEXT NOT NULL,
          detail   TEXT
        );

        -- How far each shop has got, for the success measures (invite accepted, connected, live...).
        CREATE TABLE shop_events (
          id       INTEGER PRIMARY KEY AUTOINCREMENT,
          shop_id  INTEGER NOT NULL REFERENCES shops (id),
          event    TEXT NOT NULL,
          at       TEXT NOT NULL
        );
        CREATE INDEX shop_events_by_shop ON shop_events (shop_id, at);
      `);
    },
  },
  {
    version: 4,
    name: "Connecting WhatsApp",
    // Each press of Connect WhatsApp is an attempt; the set-up job's steps for it are its log.
    up(db) {
      db.exec(`
        -- id: the one-time attempt ID given to the page (stored as a hash). The business token from
        -- Meta is kept here, encrypted, until the phone number is known and the connection is saved.
        -- session_event: Meta's raw Embedded Signup event, for David to read if something goes wrong.
        -- code: Meta's one-time code (valid 5 minutes), encrypted until the job swaps it for the token.
        -- previous_status: the shop's stage before connecting, to go back to if the attempt is cancelled.
        CREATE TABLE connect_attempts (
          id_hash          TEXT PRIMARY KEY,
          shop_id          INTEGER NOT NULL REFERENCES shops (id),
          user_id          INTEGER REFERENCES users (id),
          previous_status  TEXT,
          status           TEXT NOT NULL DEFAULT 'started' CHECK (status IN
                             ('started', 'running', 'finished', 'cancelled', 'failed')),
          created_at       TEXT NOT NULL,
          used_at          TEXT,
          finished_at      TEXT,
          waba_id          TEXT,
          session_event    TEXT,
          code_encrypted   TEXT,
          code_key_id      TEXT,
          token_encrypted  TEXT,
          key_id           TEXT,
          error            TEXT
        );
        CREATE INDEX connect_attempts_by_shop ON connect_attempts (shop_id, created_at);

        -- The set-up job's queue and log: one row per step per attempt. next_run_at: when a waiting or
        -- failed-but-retrying step should run. meta_request_id: Meta's request ID, for support.
        CREATE TABLE setup_steps (
          id               INTEGER PRIMARY KEY AUTOINCREMENT,
          attempt_id_hash  TEXT NOT NULL REFERENCES connect_attempts (id_hash),
          shop_id          INTEGER NOT NULL REFERENCES shops (id),
          position         INTEGER NOT NULL,
          step             TEXT NOT NULL,
          status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed')),
          attempts         INTEGER NOT NULL DEFAULT 0,
          next_run_at      TEXT,
          meta_request_id  TEXT,
          result           TEXT,
          error            TEXT,
          updated_at       TEXT NOT NULL,
          UNIQUE (attempt_id_hash, step)
        );
        CREATE INDEX setup_steps_due ON setup_steps (status, next_run_at);
      `);
    },
  },
  {
    version: 5,
    name: "Columns added after migrations 3 and 4 had run",
    // Migrations 3 and 4 were changed after they had already run on some databases. This adds any
    // of those columns a database is missing; on newer databases it changes nothing.
    up(db) {
      addColumns(db, "users", { totp_last_step: "INTEGER" });
      addColumns(db, "connect_attempts", { previous_status: "TEXT", code_encrypted: "TEXT", code_key_id: "TEXT" });
    },
  },
  {
    version: 6,
    name: "Where messages came from",
    // origin: empty for messages through Stem Chat, "app" for replies typed in the WhatsApp Business
    // app (coexistence echoes), "history" for past chats imported when a shop connects.
    up(db) {
      addColumns(db, "messages", { origin: "TEXT" });
    },
  },
  {
    version: 7,
    name: "Connection problems and template status",
    // problem: why Meta disconnected the number (e.g. PRIMARY_INACTIVITY), until it reconnects.
    // status_before_problem: the shop's stage to go back to then. template_status: each template's
    // latest status from Meta, as JSON.
    up(db) {
      addColumns(db, "whatsapp_connections", { problem: "TEXT", problem_at: "TEXT", status_before_problem: "TEXT", template_status: "TEXT" });
    },
  },
  {
    version: 8,
    name: "When each conversation was last read",
    // read_at: when someone from the shop last had the conversation open in the inbox. Customer
    // messages after that (and after the team's last reply) are unread.
    // Everything before the upgrade counts as read, so the inbox doesn't light up with old messages.
    up(db) {
      addColumns(db, "conversation_state", { read_at: "TEXT" });
      db.prepare(`
        INSERT INTO conversation_state (shop_id, wa_id, read_at) SELECT shop_id, wa_id, ? FROM customers WHERE true
        ON CONFLICT (shop_id, wa_id) DO UPDATE SET read_at = excluded.read_at
      `).run(new Date().toISOString());
    },
  },
  {
    version: 9,
    name: "Quiet period after a reply: 24 hours by default",
    // The default went from 12 hours to 24. Shops still on the old default move to the new one;
    // the column's own default (migration 2) is never used, as every save writes the value.
    up(db) {
      db.exec(`UPDATE shop_settings SET quiet_hours_after_reply = 24 WHERE quiet_hours_after_reply = 12`);
    },
  },
  {
    version: 10,
    name: "Instagram",
    // A shop's Instagram professional account, connected with Business Login for Instagram (see the
    // Instagram PRD). Instagram customers are keyed "ig-<Instagram-scoped ID>" in the wa_id columns;
    // customers.channel says which channel a customer is on, and username is their Instagram handle.
    up(db) {
      db.exec(`
        CREATE TABLE instagram_connections (
          id                   INTEGER PRIMARY KEY AUTOINCREMENT,
          shop_id              INTEGER NOT NULL REFERENCES shops (id),
          status               TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disconnected')),
          ig_user_id           TEXT NOT NULL,
          username             TEXT,
          name                 TEXT,
          profile_picture_url  TEXT,
          token_encrypted      TEXT,
          key_id               TEXT,
          token_expires_at     TEXT,
          token_refreshed_at   TEXT,
          connected_at         TEXT NOT NULL,
          disconnected_at      TEXT,
          health               TEXT NOT NULL DEFAULT 'green' CHECK (health IN ('green', 'amber', 'red')),
          problem              TEXT,
          problem_at           TEXT,
          last_webhook_at      TEXT
        );
        CREATE UNIQUE INDEX one_active_instagram_per_shop ON instagram_connections (shop_id) WHERE status = 'active';
        CREATE UNIQUE INDEX active_instagram_account ON instagram_connections (ig_user_id) WHERE status = 'active';
      `);
      addColumns(db, "customers", { channel: "TEXT NOT NULL DEFAULT 'whatsapp'", username: "TEXT" });
    },
  },
  {
    version: 11,
    name: "Instagram with Unified Login",
    // Instagram connects with Unified Login: the token belongs to the client's business portfolio,
    // whose ID is kept for managing the token.
    up(db) {
      addColumns(db, "instagram_connections", { client_business_id: "TEXT" });
    },
  },
  {
    version: 12,
    name: "Comment keywords on Instagram posts",
    // Posts with a keyword (the Comment keywords PRD): published from Stem Chat, or published in the
    // Instagram app and given a keyword here. keyword_matches: each comment that contained a post's
    // keyword, with how its public reply and DM went. instagram_connections.permissions: what the
    // token was granted, from Meta's debug_token.
    up(db) {
      db.exec(`
        CREATE TABLE posts (
          id             INTEGER PRIMARY KEY AUTOINCREMENT,
          shop_id        INTEGER NOT NULL REFERENCES shops (id),
          source         TEXT NOT NULL DEFAULT 'stem_chat' CHECK (source IN ('stem_chat', 'instagram')),
          state          TEXT NOT NULL CHECK (state IN ('scheduled', 'publishing', 'live', 'failed', 'cancelled', 'removed')),
          paused         INTEGER NOT NULL DEFAULT 0,
          ig_media_id    TEXT,
          permalink      TEXT,
          thumbnail_url  TEXT,
          caption        TEXT,
          photo_path     TEXT,
          keyword        TEXT NOT NULL,
          product        TEXT,
          price          TEXT,
          public_reply   TEXT NOT NULL,
          dm_text        TEXT NOT NULL,
          scheduled_at   TEXT,
          published_at   TEXT,
          container_id   TEXT,
          attempts       INTEGER NOT NULL DEFAULT 0,
          next_try_at    TEXT,
          error          TEXT,
          created_at     TEXT NOT NULL,
          updated_at     TEXT NOT NULL
        );
        CREATE UNIQUE INDEX one_post_per_media ON posts (shop_id, ig_media_id) WHERE ig_media_id IS NOT NULL;
        CREATE UNIQUE INDEX active_keyword ON posts (shop_id, keyword)
          WHERE paused = 0 AND state IN ('scheduled', 'publishing', 'live');
        CREATE INDEX posts_by_state ON posts (state, scheduled_at);

        CREATE TABLE keyword_matches (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          shop_id         INTEGER NOT NULL REFERENCES shops (id),
          post_id         INTEGER NOT NULL REFERENCES posts (id),
          comment_id      TEXT NOT NULL UNIQUE,
          commenter_id    TEXT,
          username        TEXT,
          text            TEXT,
          commented_at    TEXT,
          matched_at      TEXT NOT NULL,
          skipped         TEXT,
          reply_state     TEXT NOT NULL DEFAULT 'pending' CHECK (reply_state IN ('pending', 'sent', 'failed', 'skipped')),
          reply_id        TEXT,
          reply_attempts  INTEGER NOT NULL DEFAULT 0,
          reply_error     TEXT,
          dm_state        TEXT NOT NULL DEFAULT 'pending' CHECK (dm_state IN ('pending', 'sent', 'failed', 'skipped')),
          dm_id           TEXT,
          dm_attempts     INTEGER NOT NULL DEFAULT 0,
          dm_error        TEXT,
          next_try_at     TEXT
        );
        CREATE INDEX matches_by_post ON keyword_matches (post_id, matched_at);
        CREATE INDEX matches_to_retry ON keyword_matches (next_try_at) WHERE next_try_at IS NOT NULL;
      `);
      addColumns(db, "instagram_connections", { permissions: "TEXT" });
    },
  },
  {
    version: 13,
    name: "A link button on comment keyword DMs",
    // posts.link: a web page the DM's button opens (e.g. the product on the shop's website), or null
    // for a DM without a button. posts.button_label: the button's words.
    up(db) {
      addColumns(db, "posts", { link: "TEXT", button_label: "TEXT" });
    },
  },
  {
    version: 14,
    name: "Reviewer links for Meta's App Review",
    // A secret link that signs Meta's reviewers in to a test shop as its reviewer user, without email,
    // until it expires or is revoked. Only a hash of the link is kept. sessions.review_link_id: the
    // link a session came from, so revoking the link ends its sessions.
    up(db) {
      db.exec(`
        CREATE TABLE review_links (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          token_hash    TEXT NOT NULL UNIQUE,
          user_id       INTEGER NOT NULL REFERENCES users (id),
          created_by    INTEGER REFERENCES users (id),
          created_at    TEXT NOT NULL,
          expires_at    TEXT NOT NULL,
          revoked_at    TEXT,
          uses          INTEGER NOT NULL DEFAULT 0,
          last_used_at  TEXT
        );
      `);
      addColumns(db, "sessions", { review_link_id: "INTEGER REFERENCES review_links (id)" });
    },
  },
  {
    version: 15,
    name: "The assistant stays quiet after the shop replies until it's handed back",
    // A shop reply used to pause the assistant for the shop's quiet hours. Now it pauses it until
    // someone presses Hand back in the inbox, so chats paused that way now stay paused.
    // shop_settings.quiet_hours_after_reply is no longer used.
    up(db) {
      db.prepare(`
        UPDATE conversation_state SET handover_until = '9999-12-31T23:59:59.000Z'
        WHERE handover_reason IN ('team_replied', 'florist_replied') AND handover_until > ?
      `).run(new Date().toISOString());
    },
  },
  {
    version: 16,
    name: "Bouquets cleared",
    // Bouquets were taken off Shop details and the menu: asking about bouquets or prices gets the
    // "made to order" reply, so saved bouquets (shop_settings.extra's products) are removed.
    up(db) {
      db.exec(`UPDATE shop_settings SET extra = json_remove(extra, '$.products') WHERE json_type(extra, '$.products') IS NOT NULL`);
    },
  },
  {
    version: 17,
    name: "Delivery, opening hours and talk to the florist become enquiry types",
    // They were always at the end of the menu. Now they're built-in enquiry types (enquiry-types.js) a
    // shop can move, remove and reword, so a shop that saved its own enquiry types gets them at the end
    // of its list, as before. Only their ids are saved: the rest is filled in from Stem Chat's words.
    // Names a shop gave them before (shop_settings.extra's menuOptions) are carried over.
    up(db) {
      const rows = db.prepare(`SELECT shop_id, extra FROM shop_settings`).all();
      const save = db.prepare(`UPDATE shop_settings SET extra = ? WHERE shop_id = ?`);
      for (const row of rows) {
        const extra = JSON.parse(row.extra ?? "{}");
        if (!Array.isArray(extra.enquiryTypes) && !extra.menuOptions) continue;
        const own = extra.menuOptions ?? {};
        delete extra.menuOptions;
        if (Array.isArray(extra.enquiryTypes) && !extra.enquiryTypes.some((t) => t.action)) {
          for (const action of ["delivery", "hours", "florist"]) {
            const type = { id: action, action };
            if (own[action]?.title) type.menuTitle = own[action].title;
            if (own[action]?.description) type.menuDescription = own[action].description;
            extra.enquiryTypes.push(type);
          }
        }
        save.run(JSON.stringify(extra), row.shop_id);
      }
    },
  },
  {
    version: 18,
    name: "Built-in enquiry types keep only the words a shop changed",
    // Saving a built-in type's editor used to keep all its words, so a shop that saved Opening hours
    // kept that reply even as Stem Chat's changed. Words the same as Stem Chat's (now, or the opening
    // hours replies with the {map link} placeholder that came before the Google Maps button) are
    // dropped, so they follow Stem Chat's again; words a shop wrote itself are kept.
    up(db) {
      // Stem Chat's words on 30 Nov 2026, written out so this migration never changes.
      const standard = {
        "delivery": {
          "menuTitle": "Delivery question",
          "menuDescription": "Check delivery to your postcode",
          "keywords": [
            "deliver",
            "delivers",
            "delivery",
            "deliveries",
            "delivering",
            "delivered"
          ],
          "reply": "Of course! What's the delivery postcode? For example: RH12 1EE",
          "replyClosed": ""
        },
        "hours": {
          "menuTitle": "Opening hours",
          "menuDescription": "When we're open and where to find us",
          "keywords": [
            "open",
            "opening",
            "hours",
            "close",
            "closing",
            "what time",
            "address",
            "where are you",
            "located",
            "location",
            "find you",
            "directions",
            "parking"
          ],
          "reply": "Our opening hours:\n{hours}\n\nWe're open now.\n\nYou'll find us at {address}.",
          "replyClosed": "Our opening hours:\n{hours}\n\nWe're closed right now and will reply {when}.\n\nYou'll find us at {address}.",
          "mapButton": true
        },
        "florist": {
          "menuTitle": "Talk to the florist",
          "menuDescription": "Send a message to the team",
          "keywords": [
            "real person",
            "human",
            "someone",
            "speak to",
            "talk to",
            "call me",
            "ring me"
          ],
          "reply": "No problem, I've let the team know. Just type your message here and one of us will reply {when}.",
          "replyClosed": "No problem, I've let the team know. We're closed right now, so we'll reply {when}. Just type your message here."
        }
      };
      const before = {
        hours: {
          reply: "Our opening hours:\n{hours}\n\nWe're open now.\n\nYou'll find us at {address}.\n{map link}",
          replyClosed: "Our opening hours:\n{hours}\n\nWe're closed right now and will reply {when}.\n\nYou'll find us at {address}.\n{map link}",
        },
      };
      const rows = db.prepare(`SELECT shop_id, extra FROM shop_settings WHERE json_type(extra, '$.enquiryTypes') = 'array'`).all();
      const save = db.prepare(`UPDATE shop_settings SET extra = ? WHERE shop_id = ?`);
      for (const row of rows) {
        const extra = JSON.parse(row.extra);
        let changed = false;
        extra.enquiryTypes = extra.enquiryTypes.map((type) => {
          if (!type?.action) return type;
          const original = standard[type.action] ?? {};
          const kept = { ...type };
          for (const field of ["menuTitle", "menuDescription", "keywords", "reply", "replyClosed", "mapButton"]) {
            if (!(field in kept)) continue;
            const same = (value) => value !== undefined && JSON.stringify(kept[field]) === JSON.stringify(value);
            if (same(original[field]) || same(before[type.action]?.[field])) {
              delete kept[field];
              changed = true;
            }
          }
          return kept;
        });
        if (changed) save.run(JSON.stringify(extra), row.shop_id);
      }
    },
  },
  {
    version: 19,
    name: "Delivery areas and the postcode check removed",
    // Delivery question now sends the shop's own delivery information (enquiry-types.js) instead of
    // checking a customer's postcode against the shop's delivery areas. The areas are removed
    // (shop_settings.delivery_zones, and any copy in extra), and so is any chat still waiting for a
    // postcode (conversation_state.awaiting).
    up(db) {
      db.exec(`
        ALTER TABLE shop_settings DROP COLUMN delivery_zones;
        UPDATE shop_settings SET extra = json_remove(extra, '$.deliveryZones') WHERE json_type(extra, '$.deliveryZones') IS NOT NULL;
        UPDATE conversation_state SET awaiting = NULL WHERE awaiting = 'postcode';
      `);
    },
  },
  {
    version: 20,
    name: "Town removed",
    // The town was only shown in the footer of WhatsApp's menu ("Petal & Stem, Horsham"), which now
    // shows just the shop's name; the address (on several lines) can hold the town. Saved towns are
    // removed (shop_settings.town, and any copy in extra).
    up(db) {
      db.exec(`
        ALTER TABLE shop_settings DROP COLUMN town;
        UPDATE shop_settings SET extra = json_remove(extra, '$.town') WHERE json_type(extra, '$.town') IS NOT NULL;
      `);
    },
  },
  {
    version: 21,
    name: "Customers' Instagram photos",
    // Instagram's link to a customer's photo stops working after a while, so the inbox keeps a copy
    // in the message's own row (messages.photo, with its type): deleting the message, by age, by
    // "Delete conversation" or for Meta's data deletion, deletes the photo with it. media_id then
    // holds "igphoto-…", the name the inbox asks for it by.
    up(db) {
      addColumns(db, "messages", { photo: "BLOB", photo_type: "TEXT" });
      db.exec(`CREATE INDEX IF NOT EXISTS messages_by_media ON messages (shop_id, media_id) WHERE media_id IS NOT NULL`);
    },
  },
];

// The demo's tables as rebuilt by migration 2: the same columns, plus shop_id, with keys per shop.
const SHOP_TABLES = {
  customers: {
    columns: "wa_id, name, first_seen, last_seen",
    create: (name) => `
      CREATE TABLE ${name} (
        shop_id     INTEGER NOT NULL REFERENCES shops (id),
        wa_id       TEXT NOT NULL,
        name        TEXT,
        first_seen  TEXT NOT NULL,
        last_seen   TEXT NOT NULL,
        PRIMARY KEY (shop_id, wa_id)
      )`,
  },
  messages: {
    columns: "id, wa_id, direction, type, body, created_at, sender, media_id",
    create: (name) => `
      CREATE TABLE ${name} (
        shop_id     INTEGER NOT NULL REFERENCES shops (id),
        id          TEXT NOT NULL,
        wa_id       TEXT NOT NULL,
        direction   TEXT NOT NULL CHECK (direction IN ('in', 'out')),
        type        TEXT NOT NULL,
        body        TEXT,
        created_at  TEXT NOT NULL,
        sender      TEXT,
        media_id    TEXT,
        PRIMARY KEY (shop_id, id)
      )`,
    indexes: [`CREATE INDEX messages_by_customer ON messages (shop_id, wa_id, created_at)`],
  },
  conversation_state: {
    columns: "wa_id, awaiting, last_greeting_at, handover_until, handover_reason",
    create: (name) => `
      CREATE TABLE ${name} (
        shop_id           INTEGER NOT NULL REFERENCES shops (id),
        wa_id             TEXT NOT NULL,
        awaiting          TEXT,
        last_greeting_at  TEXT,
        handover_until    TEXT,
        handover_reason   TEXT,
        PRIMARY KEY (shop_id, wa_id)
      )`,
  },
  enquiries: {
    columns:
      "id, wa_id, type, details, status, created_at, answered_at, last_nudged_at, window_warned_at, arrived_while_open",
    create: (name) => `
      CREATE TABLE ${name} (
        id                  INTEGER PRIMARY KEY AUTOINCREMENT,
        shop_id             INTEGER NOT NULL REFERENCES shops (id),
        wa_id               TEXT NOT NULL,
        type                TEXT NOT NULL,
        details             TEXT,
        status              TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered')),
        created_at          TEXT NOT NULL,
        answered_at         TEXT,
        last_nudged_at      TEXT,
        window_warned_at    TEXT,
        arrived_while_open  INTEGER
      )`,
    indexes: [`CREATE INDEX enquiries_by_status ON enquiries (shop_id, status, created_at)`],
  },
  relay_messages: {
    columns: "alert_id, wa_id, enquiry_id, created_at",
    create: (name) => `
      CREATE TABLE ${name} (
        shop_id     INTEGER NOT NULL REFERENCES shops (id),
        alert_id    TEXT NOT NULL,
        wa_id       TEXT NOT NULL,
        enquiry_id  INTEGER,
        created_at  TEXT NOT NULL,
        PRIMARY KEY (shop_id, alert_id)
      )`,
  },
  kv: {
    columns: "key, value",
    create: (name) => `
      CREATE TABLE ${name} (
        shop_id  INTEGER NOT NULL REFERENCES shops (id),
        key      TEXT NOT NULL,
        value    TEXT,
        PRIMARY KEY (shop_id, key)
      )`,
  },
};

// Adds the columns a table doesn't have yet.
function addColumns(db, table, columns) {
  const existing = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  for (const [name, type] of Object.entries(columns)) {
    if (!existing.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
}

export function schemaVersion(db) {
  return db.prepare("PRAGMA user_version").get().user_version;
}

// Brings the database up to the latest version. Returns { from, to, applied, backupPath }.
// dbPath is the database file (or ":memory:"), used to name the backup copy.
export function migrate(db, { dbPath = ":memory:", migrations = MIGRATIONS, now = new Date() } = {}) {
  const from = schemaVersion(db);
  const latest = migrations.at(-1)?.version ?? 0;
  if (from > latest) {
    throw new Error(
      `The database is at version ${from}, but this code only knows up to version ${latest}. ` +
        "Run a newer version of the app, or restore the backup made before the upgrade."
    );
  }

  const pending = migrations.filter((m) => m.version > from);
  if (pending.length === 0) return { from, to: from, applied: [], backupPath: null };

  const backupPath = backUp(db, dbPath, from, now);

  for (const migration of pending) {
    db.exec("BEGIN IMMEDIATE");
    try {
      migration.up(db);
      const broken = db.prepare("PRAGMA foreign_key_check").all();
      if (broken.length > 0) throw new Error(`${broken.length} rows point at missing rows, e.g. in ${broken[0].table}`);
      db.exec(`PRAGMA user_version = ${Number(migration.version)}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw new Error(`Migration ${migration.version} (${migration.name}) failed and was undone: ${err.message}`, {
        cause: err,
      });
    }
    if (dbPath !== ":memory:") console.log(`Database migrated to version ${migration.version}: ${migration.name}`);
  }

  return { from, to: latest, applied: pending.map((m) => m.version), backupPath };
}

// Saves a copy of an existing database file before it's changed. Returns the copy's path,
// or null when there's nothing worth keeping (an in-memory or brand-new empty database).
function backUp(db, dbPath, version, now) {
  if (dbPath === ":memory:") return null;
  const tables = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'`).get().n;
  if (tables === 0) return null;

  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(path.dirname(dbPath), `${path.basename(dbPath)}.v${version}.${stamp}.bak`);
  db.prepare("VACUUM INTO ?").run(backupPath);
  console.log(`Saved a copy of the database before upgrading: ${backupPath}`);
  return backupPath;
}
