# Florist WhatsApp demo – Week 5

A WhatsApp Cloud API service for a fictional florist, "Petal & Stem, Horsham", with an **Admin Console** and a **shared inbox** where the shop's team reads and answers every WhatsApp conversation. No dependencies to install.

**What it does**

- **Greets new conversations with a tappable menu,** worded for whether the shop is open or closed
- **Answers** opening hours, address, delivery by postcode, and bouquet questions; understands typed questions too
- **Wedding and funeral forms** inside WhatsApp (WhatsApp Flows), or chat questions if the forms aren't set up
- **Shared inbox (new):** every conversation in one screen, waiting ones first, with the enquiry details beside the chat. Reply with text, quick replies or photos, straight from the shop's WhatsApp number.
- **The assistant steps aside** as soon as the team replies, and can be handed back with one tap
- **Optional phone alerts:** the florist's phone can still get alerts, now with a link to the conversation in the inbox, and can still reply by quoting them
- **Morning digest, nudges and 24-hour window warnings;** message templates for when the window has closed
- **Admin Console:** on/off switch, last 30 days, recent enquiries, shop settings and quick replies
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

## 2. Run

```bash
npm test             # 99 offline tests, no internet needed
npm run seed-demo    # optional: 4 weeks of made-up conversations and enquiries
npm run dev          # start the server
```

Then open `http://localhost:3000/admin/inbox` and log in with `ADMIN_PASSWORD`. Upgrading from Week 4? Your database upgrades automatically. To refresh the demo data with this week's more realistic messages, run `npm run seed-demo -- --reseed`.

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

Quick replies are edited in the Admin Console under **Shop settings**, one per line.

**Replies from the WhatsApp Business app.** If a florist keeps using the WhatsApp Business app on the shop's number (coexistence), replies typed there can also appear in the inbox: subscribe the app's webhook to the coexistence message echo field in Meta (check Meta's coexistence docs for its current name). The inbox records them as the team's replies.

**WhatsApp charges.** Inbox replies are sent through the API, so they count towards the free allowance of replies per number each month (1,000 at the time of writing). Replies typed in the WhatsApp Business app don't.

## 4. The demo script (about 3 minutes)

Have the Admin Console inbox open on a laptop or tablet, and the customer phone in hand.

1. **Sunday evening, shop closed.** On the customer phone, tap **Chat with us** on `/shop`. The instant reply says the shop is closed and when it reopens, with the menu.
2. **Instant answers.** Menu → **Delivery question**, send a postcode: the charge and next delivery day appear immediately.
3. **Wedding enquiry.** Menu → **Wedding or event**, fill in the form, and send an inspiration photo.
4. **The inbox.** Within seconds it appears at the top of the inbox, marked **Waiting**, with the wedding details beside the chat and the photo inline.
5. **Reply from the shop.** Tap a quick reply, add a sentence, press Enter. Send a bouquet photo. The customer phone receives both from the shop's number, and the conversation is no longer waiting.
6. **The Dashboard.** The new enquiry appears under Recent enquiries, answered in a couple of minutes.

**Before every demo:** send `reset` from the customer phone, check `/health`, and have a backup screen recording.

## 5. Deploy

See `DEPLOY.md`. Set `PUBLIC_URL` to your host's address so phone alerts link to the inbox.

## Changing the shop's settings

Most settings are in the Admin Console: name, address, reply time, opening hours and quick replies. Delivery zones and products are in `settings.json` (or the file at `SETTINGS_PATH`); restart the server after editing it by hand.

## Files

| File | Purpose |
| --- | --- |
| `server.js` | Webhook, shop page, Admin Console and inbox routes; sends all message types; uploads and fetches photos; runs the scheduled checks |
| `inbox.js` | The inbox's data and actions: list, conversation, reply, photo, follow-up, hand back, done, photos, app echoes |
| `inbox-client.js` | The inbox page's script (live updates, reply box, photos), served at `/admin/inbox.js` |
| `admin.js`, `layout.js`, `stats.js` | Admin Console login, dashboard, settings; shared page layout; the 30-day summary |
| `conversation.js` | The customer conversation: menu, keywords, postcodes, bouquets, forms, handover |
| `florist.js`, `scheduler.js` | Optional phone alerts and relay; digest, nudges and window warnings |
| `flows.js`, `templates.js`, `setup-meta.js` | Wedding and funeral forms, message templates, and `npm run setup` |
| `hours.js`, `delivery.js`, `time.js` | Opening hours, delivery by postcode, UK-time helpers |
| `store.js` | SQLite storage; upgrades databases from earlier weeks automatically |
| `seed-demo.js` | `npm run seed-demo`: four weeks of made-up conversations (`--clear`, `--reseed`) |
| `shop-page.js` | The Fleurs front page at `/shop` (from `fleurs-home.html`) with a "Chat with us" WhatsApp button |
| `Dockerfile`, `fly.toml`, `DEPLOY.md` | Deployment |
| `test-*.js` | 99 offline tests (`npm test`) |

## Notes

- The inbox uses the one shared Admin Console password, which is fine for a demo. A real product would give each member of staff their own login, so the inbox could show who replied.
- Photos are fetched from Meta when the inbox shows them. Meta keeps media for a limited time, so very old photos may no longer load.
- Demo customers use Ofcom's TV and film number range (07700 900xxx), so they can never be real people.
- Never commit or share `.env` or the `data` folder: they contain secrets and customers' messages.


# Run: ngrok http 3001     