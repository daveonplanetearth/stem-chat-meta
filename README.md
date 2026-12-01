# Florist WhatsApp demo – Week 5

A WhatsApp Cloud API service for a fictional florist, "Petal & Stem, Horsham", with an **Admin Console** and a **shared inbox** where the shop's team reads and answers every WhatsApp conversation. No dependencies to install.

**What it does**

- **Greets new conversations with a tappable menu,** worded for whether the shop is open or closed
- **Answers** opening hours, address, delivery (with the shop's own delivery information), and bouquet questions; understands typed questions too
- **Enquiry questions**: wedding, funeral and the florist's own enquiry types (set on the **Enquiries** tab, with the built-in delivery, opening hours and talk to the florist: up to 10 in the menu) each ask the florist's questions in the chat, one at a time (tap to choose, or type), on WhatsApp and Instagram. The florist gets the answers under their own labels
- **Comment keywords** (Instagram): the florist publishes a photo post from the **Posts** tab (or picks one already on Instagram) with a keyword such as RUBY. Anyone who comments it gets a public reply under their comment and one DM with the product and price; when they answer, the chat is handed to the florist
- **Shared inbox (new):** every conversation in one screen, waiting ones first, with the enquiry details beside the chat. Conversations with messages nobody from the shop has read yet are in bold with an unread count (opening one, or replying, marks it read; the super-admin looking in doesn't). New customers (first message in the last 3 days) are tagged, and their conversation is highlighted until someone replies. Reply with text, quick replies or photos, straight from the shop's WhatsApp number.
- **The assistant steps aside** as soon as the team replies, and can be handed back with one tap
- **Phone alerts (legacy):** a shop with an alert phone already saved (e.g. the demo shop, from `FLORIST_PHONE`) still gets alerts with a link to the inbox, and can reply by quoting them. Owners can no longer set one: it confused more than it helped now that the shop phone has the WhatsApp Business app
- **Morning digest, nudges and 24-hour window warnings;** message templates for when the window has closed
- **Admin Console:** on/off switch, how many customers are waiting for a reply and how many customer messages nobody has read, last 30 days, recent enquiries, and a **Shop details** page (address, website, hours, greeting, quick replies). After the shop replies in a chat, the assistant stays quiet there until someone presses **Hand back to assistant** in the inbox
- **Sign-in without passwords:** emailed sign-in links, invitations for new shops, and an authenticator app for the super-admin
- **Demo data, deployment files** and a step-by-step `DEPLOY.md`

## Requirements

- **Node.js 22.13 or newer.** Check with `node -v`.
- ngrok (free) while developing locally, or a host (see `DEPLOY.md`)
- A phone in the test number's **recipient list** to play the customer. A second phone for the florist is now optional.

## 1. Configure

Copy `.env.example` to `.env` and fill it in. New this week:

| Variable | What to put |
| --- | --- |
| `PUBLIC_URL` | Optional. Your public address (e.g. `https://your-app.fly.dev`), so phone alerts link straight to the conversation in the inbox |

`FLORIST_PHONE` is now optional. Leave it blank to use only the inbox; set it to also send alerts to a phone.

**`TOKEN_KEYS` is required** once a shop has a WhatsApp token: shops' tokens are stored encrypted with it. Make one and add it to `.env`, and keep a copy somewhere safe (without it the stored tokens can't be read):

```bash
echo "TOKEN_KEYS=k1:$(node -e "import('./tokens.js').then(t => console.log(t.newTokenKey()))")" >> .env
```

**Shops live in the database.** On first start, `settings.json` and the WhatsApp values in `.env` (number, token, florist phone, templates) are moved into the database as the first shop, with the token encrypted. After that they aren't read, and the server lists the `.env` values you can remove.

## 2. Run

```bash
npm test             # 150 offline tests, no internet needed
npm run seed-demo    # optional: 4 weeks of made-up conversations and enquiries
npm run dev          # start the server
```

Then open `http://localhost:3000/login` and sign in (see **Signing in** below). Upgrading from an earlier week? Your database upgrades automatically, and a copy of it is saved in `data/` first (`florist.db.v….bak`). To refresh the demo data with this week's more realistic messages, run `npm run seed-demo -- --reseed`.

## Signing in

Nobody has a password. People sign in with a link emailed to them, which works once, for 15 minutes.

| Setting | What it does |
| --- | --- |
| `SUPER_ADMIN_EMAIL` | Your address. Signing in with it makes you the super-admin, who invites shops at `/super` and can open any shop |
| `TERMS_VERSION` | The version of the terms, privacy notice and data processing agreement owners accept. Invitations can't be sent until it's set (e.g. `draft-1` for testing); changing it asks owners to accept again |
| `ACS_ENDPOINT`, `ACS_ACCESS_KEY`, `ACS_SENDER_ADDRESS` | Azure Communication Services, for sending the emails. Without them, locally, emails (and their links) are printed in the server log instead. Check them with `npm run test-email -- you@example.com` |
| `PUBLIC_URL` | Where the app is reached, for the links in emails (defaults to `http://localhost:PORT`) |

**The super-admin's first sign-in:** go to `/login`, enter `SUPER_ADMIN_EMAIL`, open the link and press **Sign in**, then scan the QR code with an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password) and enter its code. After that, each sign-in is a link plus a code. Sessions last 12 hours.

**Shops:** on `/super`, enter the shop's name and the owner's email to send an invitation (valid 7 days; resend or revoke from the same page). The owner gives their name, accepts the terms and lands on **Shop details**. Owners stay signed in for 30 days and can add an authenticator app from **Account**. A shop that already exists but has no owner (such as the demo shop) shows **Invite owner** on `/super` instead. Each email address can have only one account, so to be the owner of a shop yourself, use a second address (a Gmail plus-address such as `you+myflorist@gmail.com` works).

**Lost phone?** On the server, `npm run reset-authenticator -- someone@example.com` removes their authenticator and signs them out everywhere; they set up a new one at their next sign-in. While testing the Connect button, add a shop ID to also disconnect that shop's WhatsApp, as `npm run disconnect-shop` does: `npm run reset-authenticator -- someone@example.com 2`.

## Connecting a shop's WhatsApp

Owners connect their own WhatsApp Business number from the **WhatsApp** tab, keeping the WhatsApp Business app on their phone (Meta calls this coexistence). The button opens Meta's Embedded Signup pop-up; afterwards a background job finishes the set-up in about a minute: it swaps Meta's code for the shop's token (stored encrypted), saves the number, subscribes Stem Chat to it, starts the contacts and history syncs (Meta allows these once, within 24 hours), submits the shop's message templates, and marks the shop connected. Each step is logged and retried if Meta is busy; the page shows the progress.

It needs `META_APP_ID`, `META_CONFIG_ID` (and the same app's `APP_SECRET`) in `.env`; without them the WhatsApp tab says it isn't set up.

**Enquiry questions.** Each shop's enquiry types live in its settings (`enquiry-types.js`): menu title and description, keywords that start it when typed, opening and thank-you messages (`{name}`, `{when}`), and up to 8 questions, each typed or tap-to-choose (up to 10 options of 20 characters, so they fit Instagram), and either must-answer or with a skip button. Until a shop saves its own, it has Stem Chat's wedding and funeral, then the three built-in types: **Delivery question** (sends the shop's delivery information: times, charges, areas; customers' postcodes aren't checked, and delivery areas were removed on 30 Nov 2026), **Opening hours** and **Talk to the florist** (passes the chat to the team). A built-in type does its own job instead of asking questions; the shop can reword its title, description, keywords and replies (open and closed, with `{name}`, `{when}`, `{hours}`, `{address}`), move it, remove it and put it back. Opening hours' reply has an **Open in Google Maps** button (Instagram's button template, WhatsApp's link button) when the shop's address has a full UK postcode; the shop can turn it off. Messages are plain text, so the address itself can't be the link. Only what the shop changed is saved; the rest comes from Stem Chat's words. Typed words like "open" or "deliver" are now these types' keywords, so a removed type no longer answers them; "menu" and questions about bouquets or prices are still the chat's own. The **Enquiries** tab (`enquiries-page.js`) lists them in menu order and edits each with a live preview of the chat; it works without JavaScript (adding, moving and removing questions redraw the editor, unsaved, until **Save**). When the questions start, the enquiry keeps its own copy of them, so editing mid-chat changes nothing for that customer, and the inbox, alerts and morning summary show each answer under the florist's label and the type's title. WhatsApp forms (Flows) were removed on 25 Nov 2026: connecting a shop submits only the templates (the set-up step's id is still `flows_templates`), and a form sent before then is still read. Templates Meta won't accept are flagged on the WhatsApp card, with **Try again**.

**Testing the connection again?** `npm run disconnect-shop -- <shop ID>` removes the shop's connection (and its token), cancels a connect attempt left hanging, and puts the shop back to before it connected, so the owner sees **Connect** again. Customers and messages are kept. A live shop needs `--force`. Restart the server afterwards, and remove the app from the business in Meta too. Meta has to be able to reach the server's `/webhook`, so locally that means your fixed ngrok domain. The super-admin sees the steps on the WhatsApp tab when they open a shop, but only the owner can connect. Meta lets the contacts and history syncs run once per onboarding, so reconnecting a number gets `(#4) Application request limit reached` for both; the set-up job marks them "already imported" (what came across the first time is still in the inbox) rather than failing.

## Connecting a shop's Instagram

Owners connect the shop's Instagram professional account from the **Channels** tab (it was the WhatsApp tab) with Meta's **Unified Login**: **Connect Instagram** goes to Meta's login, where they log in with Instagram or Facebook, choose their business portfolio and the shop's Instagram account, and come back to `/connect/instagram/callback`. That swaps the code for the client's token (a business system-user token, stored encrypted, which belongs to their portfolio rather than the person), finds the Instagram account and subscribes Stem Chat to its messages, in a few seconds (`instagram-connect.js`). It uses the same Meta app as WhatsApp (`META_APP_ID`, `APP_SECRET`) plus the configuration's ID, `INSTAGRAM_CONFIG_ID`, and an https `PUBLIC_URL` (see `.env.example`). Tokens aren't refreshed; if the configuration makes them expire, David is warned in the last week and the channel turns red with **Reconnect Instagram** once one has expired.

To try Meta's **Instagram Login** instead, set `INSTAGRAM_LOGIN=instagram` with the Instagram app's own `INSTAGRAM_APP_ID` and `INSTAGRAM_APP_SECRET` (`instagram-login.js`; the Unified Login code is unchanged and comes back with `INSTAGRAM_LOGIN=unified`, the default). Owners then log in on Instagram's own page with the shop's account, no Facebook, business portfolio or Page; the code becomes a 60-day token (refreshed daily once it has under 30 days left) and the same calls are made on graph.instagram.com. Webhooks and Meta's deauthorize requests signed with either app secret are accepted. Switching login means each owner reconnects Instagram, as tokens only work with the login that made them.

**Comment keywords.** The **Posts** tab (`posts-page.js`) publishes a photo post now or at a time, or adds a keyword to one of the account's recent posts, and shows each post's matched comments and totals. A new post's caption always asks for its keyword: if it doesn't have the keyword and the word "comment", "Comment RUBY for more info 💬" is added before any hashtags at the end, shown in the preview as the florist types (`captionWithKeyword` in `keywords.js`); a post published in the Instagram app can't be changed, so its form says to add it there. The browser crops or pads the photo to Instagram's shapes and makes the JPEG; the server checks it (`jpeg.js`), keeps it next to the database in `post-photos/` and serves it at `PUBLIC_URL/post-photos/<random>.jpg` for Meta to fetch, deleting it a week after publishing (`publishing.js`). A comment containing a live post's keyword as a word (any case, punctuation and emoji ignored) gets the public reply and one DM as a private reply (`keywords.js`). If the post has a link, the DM has a button that opens it (Meta's button template); if Instagram refuses the button, the DM goes as plain text with the link. Florists don't have to copy the link: with the shop's website in Shop details, the post form searches it as they type the product (the site's sitemap, from robots.txt or `/sitemap.xml`, matched on page addresses) and shows the closest pages with their titles and photos (og:title, og:image) to tap (`website.js`). A pasted link needs no `https://`, shows the page's title and photo to check, and gets tracking tags (`utm_source=instagram&utm_medium=stemchat&utm_campaign=<keyword>`) when saved, unless it has its own. The server only fetches public addresses (no private or internal IPs, every redirect checked) and keeps sitemaps for an hour and previews for 6 hours. Never twice for a comment, never a second DM to the same person for the same post (except with `TEST_MODE=true`, for trying it repeatedly), never the shop's own comments, and nothing for comments older than 7 days. A failed send is tried again after 1, 5 and 15 minutes. The DM shows in the inbox and hands the chat to the florist for 7 days, so the assistant doesn't answer; the customer's reply opens an enquiry titled "Comment RUBY". Comments arrive by the `comments` webhook and are also checked on live posts, each handled once: every `COMMENT_POLL_SECONDS` (30 by default) for 2 days after a post is published or given its keyword, then every 5 minutes, and every 30 minutes after a week; at most every 10 minutes once comments webhooks arrive for the account (fast again for a day if a check finds a keyword comment they missed). It needs `instagram_content_publish` and `instagram_manage_comments` in the Unified Login configuration: the token's permissions are saved on connecting and on start-up, and the Posts tab asks for a reconnect if they're missing. A post deleted on Instagram is marked **Removed from Instagram** and no longer checked, but only once its comments and the post itself both answer "does not exist" while the account's own posts can still be read (Meta gives the same answer for missing permissions). Posts and matches are in the `posts` and `keyword_matches` tables (migrations 12 and 13).

Instagram customers are kept as `ig-<Instagram-scoped ID>` wherever WhatsApp customers have their number, so the assistant, the inbox and the quiet rule work the same (`instagram.js`). Lists and buttons become Instagram quick replies, and enquiry types ask their questions in the chat. Emoji-only messages, story mentions and shared posts are kept but never answered, and so is any message more than 10 minutes old when it reaches Stem Chat (caught up after an outage, or a late webhook), so the assistant never answers hours late. A reply typed in the Instagram app shows in the inbox and quietens the assistant. The team can reply for 7 days after a customer's last message (after 24 hours with Meta's Human Agent tag, which needs App Review); the assistant only within 24 hours. Photos aren't sent to Instagram yet, and there's no follow-up message (Instagram has no templates). A customer's photo is shown in the inbox: Instagram's link to it stops working after a while, so after the assistant replies Stem Chat keeps a copy in the message's own row (`messages.photo`, migration 21), so it's deleted whenever the message is. It's only downloaded from Meta's servers (`fbsbx.com`, `fbcdn.net`, `cdninstagram.com`), only as JPEG, PNG, WebP or GIF, up to 5 MB; if that fails the inbox shows "📷 Photo". Videos and voice notes aren't downloaded: the inbox shows "🎬 Video" or "🎤 Voice note". Meta's deauthorize and data deletion callbacks are at `/instagram/deauthorize` and `/instagram/data-deletion`. On start-up, each connected Instagram account is subscribed to the message webhooks again (harmless to repeat; it fixes a subscription made on an older API version or lost on Meta's side). As a fallback for Meta's Instagram message webhooks, new messages are also fetched (`instagram-poll.js`) and handled the same way; a tapped quick reply then arrives as its text. Each shop is checked every `INSTAGRAM_POLL_SECONDS` (20 by default; 10 until 1 Dec 2026) while one of its chats has been active in the last 15 minutes, otherwise every minute, and only every 5 minutes once Meta's messages webhooks have arrived for it in the last 7 days; if a check finds a customer's message the webhooks missed, it's back to the fast checks for a day. Straight after connecting, and on start-up, Stem Chat asks Meta for the account's conversations: if Meta lists none (the symptom of connecting under the wrong business portfolio) or says message access is off, the Channels card warns the owner with what to do, and David is told; the warning goes once polling sees conversations. **Meta's rate limits** (`meta-usage.js`): every Instagram response's `X-App-Usage` and `X-Business-Use-Case-Usage` headers are read. From 50% usage the checks above run 3 times less often; from 80%, or after a throttling error (codes 4, 17, 32, 613, 80002, 80006) until Meta's wait is over (15 minutes if it doesn't say), they stop, and David is told (at most hourly, `alert_meta_rate_limit` in the audit log). Stem Chat only learns the usage from its own calls' replies, so while stopped by a high reading (not by Meta saying to wait) one DM check every 5 minutes refreshes it, and checking resumes as soon as it's below 80%. Replies, DMs and publishing are never held back. `/health` shows the current usage as `metaUsage`. `npm run instagram-check -- <shop ID>` shows what the token, the account and the app are subscribed to, and Meta's recent conversations, with the newest one's last messages, their senders' IDs and whether Stem Chat has saved them (add `subscribe` to subscribe the account again).

**Instagram only for now?** Set `FEATURE_WHATSAPP=false` and Stem Chat's pages show no WhatsApp: no WhatsApp card on **Channels**, no WhatsApp rows on the dashboard, only Instagram conversations in the inbox (and in the waiting count), no WhatsApp column for the super-admin, and Instagram-only wording in the footer and invitation emails. `/shop` (the WhatsApp demo page) is switched off too. It only changes the pages (`features.js`): WhatsApp webhooks are still handled, and a shop with a connected number keeps its automatic replies.

## Several shops

One server can serve many florists. Each incoming message is routed to its shop by the WhatsApp number it was sent to (Meta's phone number ID), each shop replies from its own number with its own token, and shops never see each other's customers, messages or settings. Each owner signs in to their own shop; the super-admin can open any shop, and every opening is recorded.

To try it locally without a second real number:

```bash
npm run add-test-shop                                   # adds "Test Shop" on the made-up number ID test-shop-2
npm run dev                                             # restart the server so it picks the shop up
npm run test-message -- test-shop-2 "Hello"             # pretend to be Meta: a signed customer message to that shop
npm run test-message -- <your demo number ID> "Hello"   # and the same to the first shop
npm run seed-demo -- --shop=2                           # optional: demo data for the second shop
```

The server log shows which shop handled each message. Replies from the test shop fail to send (its token is made up), which is expected.

**In Docker:** `docker compose up --build` runs the same thing on `http://localhost:3000`, with settings from `.env` and the database in its own Docker volume (your local `data/florist.db` isn't touched). Add the test shop with `docker compose exec app node --disable-warning=ExperimentalWarning add-test-shop.js`, then `docker compose restart`.

## 3. The inbox

| Part | What it does |
| --- | --- |
| **Conversation list** | Everyone who's messaged in the last 30 days. **Waiting for a reply** conversations come first, with how long they've waited and the enquiry type. Filter to show only those. |
| **Conversation** | The whole chat: the customer (left), the assistant's automatic replies (grey) and the team's replies (green), with photos shown inline |
| **Enquiry panel** | The wedding or funeral form details, above the chat |
| **Reply box** | Type and press Enter to send (Shift+Enter for a new line). Tap a **quick reply** to add it. **📷** sends a JPEG or PNG photo (up to 5 MB), with any text in the box as its caption. |
| **Reply window** | "23h left to reply". Once 24 hours have passed since the customer's last message, the reply box is replaced by **Send follow-up message**, which uses the approved template. |
| **Hand back to assistant** | After the team replies, the assistant pauses for that customer for 24 hours. This turns it back on straight away. |
| **Mark as done** | For conversations that don't need a reply. Replying marks them done automatically. |
| **Live updates** | Checks for new messages every 5 seconds. The browser tab and the Inbox tab show how many are waiting, and **Sound** plays a short chime when a new one arrives. |
| **On a phone** | The list and the conversation become separate screens, with a Back button |

Quick replies are edited on the **Shop details** page, one per line.

**Replies from the WhatsApp Business app.** If a florist keeps using the WhatsApp Business app on the shop's number (coexistence), replies typed there can also appear in the inbox: subscribe the app's webhook to the coexistence message echo field in Meta (check Meta's coexistence docs for its current name). The inbox records them as the team's replies.

**WhatsApp charges.** Inbox replies are sent through the API, so they count towards the free allowance of replies per number each month (1,000 at the time of writing). Replies typed in the WhatsApp Business app don't.

## 4. The demo script (about 3 minutes)

Have the Admin Console inbox open on a laptop or tablet, and the customer phone in hand.

1. **Sunday evening, shop closed.** On the customer phone, tap **Chat with us** on `/shop`. The instant reply says the shop is closed and when it reopens, with the menu.
2. **Instant answers.** Menu → **Delivery question**: the shop's delivery times, charges and areas appear immediately.
3. **Wedding enquiry.** Menu → **Wedding or event**, fill in the form, and send an inspiration photo.
4. **The inbox.** Within seconds it appears at the top of the inbox, marked **Waiting**, with the wedding details beside the chat and the photo inline.
5. **Reply from the shop.** Tap a quick reply, add a sentence, press Enter. Send a bouquet photo. The customer phone receives both from the shop's number, and the conversation is no longer waiting.
6. **The Dashboard.** The new enquiry appears under Recent enquiries, answered in a couple of minutes.

**Before every demo:** send `reset` from the customer phone, check `/health`, and have a backup screen recording.

## 5. Deploy

See `DEPLOY.md`. Set `PUBLIC_URL` to your host's address so phone alerts link to the inbox.

## Changing the shop's settings

Almost everything is on the **Shop details** page: name, address, website, opening hours, greeting and quick replies. There's no bouquet list: a customer asking about bouquets or prices hears that every bouquet is made to order and is asked for the occasion, colours and budget. Anything else can still be changed by copying the shop's settings out to a file, editing it, and copying it back, then restarting the server:

```bash
npm run shop-settings -- export          # writes shop-settings.json (add --shop=2 for another shop)
npm run shop-settings -- import          # replaces the shop's settings with shop-settings.json
```

`settings.json` is only read once, to create the first shop.

## Files

| File | Purpose |
| --- | --- |
| `server.js` | Starts everything: loads the shops, serves the shop page, Admin Console, inbox and webhook routes, runs the scheduled checks for every shop |
| `webhook.js` | Meta's verification check, the signature check, and routing each event to its shop by phone number ID |
| `shop-context.js`, `whatsapp.js` | One shop's store, settings, number, token and sender; sending all message types, uploading and fetching photos |
| `inbox.js` | The inbox's data and actions: list, conversation, reply, photo, follow-up, hand back, done, photos, app echoes |
| `inbox-client.js` | The inbox page's script (live updates, reply box, photos), served at `/admin/inbox.js` |
| `admin.js`, `details.js`, `layout.js`, `stats.js` | Admin Console dashboard; the Shop details page; shared page layout; the 30-day summary |
| `account.js`, `auth.js`, `totp.js`, `qr.js`, `email.js` | Sign-in pages and the super-admin's `/super`; the sign-in rules; authenticator codes; QR codes; sending email through Azure |
| `shop-defaults.js`, `reset-authenticator.js`, `disconnect-shop.js` | The settings an invited shop starts with; `npm run reset-authenticator`; `npm run disconnect-shop` |
| `conversation.js` | The customer conversation: menu, keywords, bouquets, forms, handover |
| `instagram.js`, `instagram-connect.js` | Instagram messages: the client, turning messages into quick replies and back, reply windows and the sender; connecting with Business Login, Meta's callbacks and token refresh |
| `instagram-login.js` | Instagram Login instead of Unified Login (`INSTAGRAM_LOGIN=instagram`): the login link, 60-day tokens and their refresh, the same calls on graph.instagram.com |
| `instagram-poll.js`, `instagram-check.js` | Fetching new Instagram messages when webhooks don't arrive; `npm run instagram-check` |
| `instagram-lab.js` | `npm run instagram-lab`: a stand-alone page for getting Instagram webhooks working on a fresh Meta app (its own `.env.lab`; no database or WhatsApp): connect, subscribe, check, and see every webhook raw |
| `meta-usage.js` | Meta's rate limits: reading the usage headers and throttling errors, and how often DMs and comments are checked |
| `keywords.js`, `publishing.js`, `jpeg.js`, `posts-store.js`, `posts-page.js`, `website.js` | Comment keywords: matching comments, the public reply and DM, retries and checking comments; publishing photo posts; checking the JPEG; saving posts and matches; the Posts tab; finding pages on the shop's website for the DM's link |
| `enquiry-types.js`, `questions.js`, `enquiries-page.js` | Each shop's enquiry types and their checks; asking their questions in the chat, one at a time; the Enquiries tab and its preview |
| `florist.js`, `scheduler.js` | Optional phone alerts and relay; digest, nudges and window warnings |
| `flows.js`, `templates.js`, `setup-meta.js` | Enquiry labels and summaries (and reading old WhatsApp forms), message templates, and `npm run setup` (`shop "Name"` submits the templates on the account in .env, as connecting a shop does; `status` lists them) |
| `hours.js`, `postcode.js`, `time.js` | Opening hours, finding a postcode in the shop's address (for the Maps button), UK-time helpers |
| `store.js`, `migrations.js` | SQLite storage for shops, connections and each shop's data; numbered database upgrades, with a copy saved first |
| `tokens.js`, `demo-import.js` | Encrypting shops' tokens (`TOKEN_KEYS`); moving `settings.json` and the `.env` WhatsApp values into the first shop |
| `seed-demo.js` | `npm run seed-demo`: four weeks of made-up conversations (`--clear`, `--reseed`, `--shop=2`) |
| `add-test-shop.js`, `send-test-message.js`, `shop-settings.js` | `npm run add-test-shop`, `npm run test-message`, `npm run shop-settings` (see above) |
| `shop-page.js` | The Fleurs front page at `/shop` (from `fleurs-home.html`) with a "Chat with us" WhatsApp button |
| `Dockerfile`, `docker-compose.yml`, `fly.toml`, `fly-secrets.js`, `DEPLOY.md` | Running in Docker locally, and deployment (Fly.io: `fly-secrets.js` copies `.env` to Fly secrets) |
| `test-*.js` | 150 offline tests (`npm test`) |

## Notes

- Each shop has one owner login for now. Staff logins (so the inbox could show who replied) come later.
- Photos are fetched from Meta when the inbox shows them. Meta keeps media for a limited time, so very old photos may no longer load.
- Demo customers use Ofcom's TV and film number range (07700 900xxx), so they can never be real people.
- Never commit or share `.env` or the `data` folder: they contain secrets and customers' messages.


# Run: ngrok http 3001     