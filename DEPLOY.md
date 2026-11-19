# Deploying the demo to a permanent address

ngrok is fine for building, but for demos you want an address that's always on. Any host that runs Docker containers and has **persistent storage** works. Two straightforward options are below. Prices and screens change, so check each host's current docs.

## What any host needs

1. **The code:** the `Dockerfile` in this folder builds and runs it. No `.env` file is used on the host.
2. **A persistent volume mounted at `/app/data`:** the database (`florist.db`) and the shop settings you edit in the Admin Console live there. Without a volume, everything resets each time the app restarts.
3. **Environment variables:** everything from your `.env` except `PORT`, `DB_PATH` and `SETTINGS_PATH` (the Dockerfile sets those). Include **`SUPER_ADMIN_EMAIL`**, **`TERMS_VERSION`**, the three **`ACS_…`** settings (sign-in emails can't be sent without them on a host) and **`PUBLIC_URL`** (your host's address, for the links in emails). Include **`TOKEN_KEYS`**: the shops' WhatsApp tokens are stored encrypted with it, and the server won't start without it once a shop has a token. On first start the WhatsApp values are moved into the database; the log then lists the ones you can remove from the host.
4. **Always on:** the webhook and the scheduled checks (digest, nudges) need the app running. Avoid free tiers that sleep when idle.

Once it's running:

1. Open `https://YOUR-APP-ADDRESS/health` and check it says `{"ok":true,...}`
2. In Meta: WhatsApp → Configuration → Webhook → **Edit**, set the Callback URL to `https://YOUR-APP-ADDRESS/webhook` with your verify token, then **Verify and save**
3. Update `SHOP_WHATSAPP_NUMBER` if needed, set `PUBLIC_URL=https://YOUR-APP-ADDRESS`, and open `https://YOUR-APP-ADDRESS/shop` and `/login` (sign in as `SUPER_ADMIN_EMAIL`)
4. Optional: load the demo data on the host (see below)

## Option A: Railway

1. Put the project in a **private** GitHub repository (the `.gitignore` already leaves out `.env` and `data/`)
2. In Railway: **New Project → Deploy from GitHub repo** and pick it. Railway finds the `Dockerfile`.
3. On the service: **Variables**, add your settings (VERIFY_TOKEN, APP_SECRET, PHONE_NUMBER_ID, ACCESS_TOKEN, WABA_ID, FLORIST_PHONE, flow and template settings, SUPER_ADMIN_EMAIL, TERMS_VERSION, ACS_ENDPOINT, ACS_ACCESS_KEY, ACS_SENDER_ADDRESS, PUBLIC_URL, TOKEN_KEYS, and so on)
4. Add a **Volume** to the service, mounted at `/app/data`
5. **Settings → Networking → Generate Domain** to get a public `https://….up.railway.app` address
6. Point the Meta webhook at `https://….up.railway.app/webhook`

## Option B: Fly.io

Install the `fly` command-line tool and log in, then from this folder:

```bash
# 1. Edit fly.toml: change app = "petal-and-stem-demo" to a unique name
fly launch --no-deploy --copy-config        # creates the app using fly.toml
fly volumes create florist_data --region lhr --size 1

# 2. Set the secrets (one line per setting, or several at once)
fly secrets set VERIFY_TOKEN=... APP_SECRET=... TOKEN_KEYS=k1:... PHONE_NUMBER_ID=... ACCESS_TOKEN=... \
  WABA_ID=... FLORIST_PHONE=... SHOP_WHATSAPP_NUMBER=... SUPER_ADMIN_EMAIL=... TERMS_VERSION=... \
  ACS_ENDPOINT=... ACS_ACCESS_KEY=... ACS_SENDER_ADDRESS=... PUBLIC_URL=https://YOUR-APP-NAME.fly.dev TEST_MODE=true

# 3. Deploy
fly deploy
```

Your address is `https://YOUR-APP-NAME.fly.dev`. Point the Meta webhook at `https://YOUR-APP-NAME.fly.dev/webhook`.

Useful commands: `fly logs` (watch the server log), `fly ssh console` (a shell on the machine).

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
