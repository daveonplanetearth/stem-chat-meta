# Deploying Stem Chat to a permanent address

ngrok is fine for building, but for demos and Meta's App Review you want an address that's always on. Any host that runs Docker containers and has **persistent storage** works. Stem Chat runs on **Fly.io** at `https://stem-chat.fly.dev` (Option A); Railway (Option B) works too. Prices and screens change, so check each host's current docs.

**Run Stem Chat in one place only.** If it runs on your computer and on a host at the same time, both poll Instagram and both answer, so customers get two replies. Once it's on a host, don't start it locally against the real database.

## What any host needs

1. **The code:** the `Dockerfile` in this folder builds and runs it. No `.env` file goes into the image (`.dockerignore` leaves out `.env`, `.env.*` other than the examples, `data/` and `.claude/`).
2. **A persistent volume mounted at `/app/data`:** the database (`florist.db`) lives there. Without a volume, everything resets each time the app restarts. SQLite needs a local disk: avoid hosts that only offer a network share (Azure Files, for example).
3. **Environment variables:** everything from your `.env` except `PORT`, `DB_PATH`, `SETTINGS_PATH` and `NODE_ENV` (the Dockerfile sets those), with **`PUBLIC_URL`** set to the host's address. That includes:
   - **`TOKEN_KEYS`**: the shops' WhatsApp and Instagram tokens are stored encrypted with it. Use the same value as locally, or the copied database's tokens can't be read.
   - **`SUPER_ADMIN_EMAIL`**, **`TERMS_VERSION`** and the three **`ACS_…`** settings (sign-in emails can't be sent without them on a host).
   - **`META_APP_ID`**, **`APP_SECRET`**, **`VERIFY_TOKEN`**, **`META_CONFIG_ID`**, **`INSTAGRAM_CONFIG_ID`** (and `INSTAGRAM_APP_ID` / `INSTAGRAM_APP_SECRET` if set).
4. **Always on:** the webhook, Instagram polling and the scheduled checks need the app running. Avoid free tiers that sleep when idle.

## Option A: Fly.io

`fly.toml` is set up for the app `stem-chat` in London: one always-on `shared-cpu-1x` machine with 512 MB, a 1 GB volume at `/app/data`, and a `/health` check. It costs a few dollars a month. New accounts are on a trial that stops machines after 5 minutes until a card is added at https://fly.io/trial.

Install the `fly` command-line tool (https://fly.io/docs/flyctl/install/) and log in with `fly auth login`, then from this folder:

```bash
# 1. The app and its volume (once). For a different name, change `app` in fly.toml too.
fly apps create stem-chat --org personal
fly volumes create florist_data --app stem-chat --region lhr --size 1

# 2. The settings: copies .env to Fly as secrets (printing only the names) and sets
#    PUBLIC_URL=https://stem-chat.fly.dev. They're applied on the next deploy.
node fly-secrets.js stem-chat

# 3. Build and deploy. --local-only builds with your own Docker instead of Fly's builder.
fly deploy --app stem-chat --local-only --ha=false
```

Check `https://stem-chat.fly.dev/health` says `{"ok":true,...}`. A new volume starts with an empty database; to bring your shops across, see **Moving the database** below.

To change one setting later: `fly secrets set NAME=value --app stem-chat` (this restarts the app). To deploy code changes: step 3 again. The volume, and so the database, is kept between deploys.

Useful commands: `fly logs --app stem-chat` (watch the server log), `fly ssh console --app stem-chat` (a shell on the machine), `fly status --app stem-chat`.

If `fly ssh` can't build its tunnel (for example behind a firewall), run `fly wireguard websockets enable`, and allow the gateway it names (such as `lhr2.gateway.6pn.dev`).

## Option B: Railway

1. Put the project in a **private** GitHub repository (the `.gitignore` already leaves out `.env` and `data/`)
2. In Railway: **New Project → Deploy from GitHub repo** and pick it. Railway finds the `Dockerfile`.
3. On the service: **Variables**, add your settings (see **What any host needs**)
4. Add a **Volume** to the service, mounted at `/app/data`
5. **Settings → Networking → Generate Domain** to get a public `https://….up.railway.app` address
6. Follow **Meta settings for the new address** below

## Moving the database

To move your shops, tokens and conversations from your computer to the host:

1. **Stop the local Stem Chat**, so the database doesn't change while you copy it (and so it never runs in two places).
2. **Make a consistent copy** with SQLite's backup rather than copying the file (it includes anything still in the `-wal` file):

   ```bash
   node --disable-warning=ExperimentalWarning -e "
   const { DatabaseSync, backup } = require('node:sqlite');
   const db = new DatabaseSync('data/florist.db', { readOnly: true });
   console.log(db.prepare('PRAGMA integrity_check').get());
   backup(db, 'florist-copy.db').then(() => console.log('copied'));"
   ```

3. **Upload it next to the empty one, swap it in and restart** (Fly.io):

   ```bash
   fly ssh sftp put florist-copy.db /app/data/florist.db.new --app stem-chat
   fly ssh console --app stem-chat -C "sh -c 'mv -f /app/data/florist.db.new /app/data/florist.db && rm -f /app/data/florist.db-wal /app/data/florist.db-shm'"
   fly machine restart MACHINE_ID --app stem-chat     # the ID from fly status
   ```

   Removing the old `-wal` and `-shm` files matters: they belong to the empty database and would corrupt the copied one.

4. **Check the log** (`fly logs`): each shop is listed at start-up (`Shop 2 (…): … Instagram connected`), and connected Instagram accounts are subscribed again. If tokens can't be read, `TOKEN_KEYS` differs from your local one.
5. Delete `florist-copy.db` from your computer.

## Meta settings for the new address

Replace the ngrok address everywhere Meta has it (`https://stem-chat.fly.dev` here):

| Where | Setting | Value |
| --- | --- | --- |
| Webhooks (app level, WhatsApp and Instagram) | Callback URL | `PUBLIC_URL/webhook`, with your `VERIFY_TOKEN` |
| App settings › Basic | App domains | `stem-chat.fly.dev` |
| App settings › Basic › Website | Site URL | `PUBLIC_URL/` |
| Facebook Login for Business › Settings | Valid OAuth redirect URIs | `PUBLIC_URL/connect/instagram/callback` |
| Instagram settings (or App settings › Basic) | Deauthorize callback URL | `PUBLIC_URL/instagram/deauthorize` |
| Same place | Data deletion request URL | `PUBLIC_URL/instagram/data-deletion` |

The webhook callback can also be moved with the API (`POST /{app-id}/subscriptions` with the app token `{app-id}|{app-secret}`, re-sending each object's fields with the new `callback_url`). Meta checks the new address straight away, so the host must be running. WhatsApp retries webhooks it couldn't deliver, and Instagram polling catches up on DMs, so a few minutes between stopping the local copy and moving the webhooks loses nothing.

Then check:

1. `PUBLIC_URL/health` says `{"ok":true,...}`
2. Sign in at `PUBLIC_URL/login` (as `SUPER_ADMIN_EMAIL`); the email comes through Azure
3. Comment a keyword on a keyword post: the reply comes within seconds, and `fly logs` shows the webhook
4. Send a DM: the assistant replies (within about 2 minutes while Instagram messaging webhooks aren't delivered, through polling)

## Demo data on the host

From a shell on the machine (`fly ssh console`, or Railway's shell):

```bash
node --disable-warning=ExperimentalWarning seed-demo.js           # add
node --disable-warning=ExperimentalWarning seed-demo.js --clear   # remove
```

The Dockerfile already sets `DB_PATH` and `SETTINGS_PATH`, so these use the live database.

## Before a demo

- Send "hi" from the florist phone to the shop number (unless the alert template is approved)
- Run `reset` from the customer phone so you get the greeting
- Check `/health` and `/shop` load on your phone, and that you can sign in
- Have the backup screen recording ready
