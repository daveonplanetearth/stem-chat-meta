// Fills the database with four weeks of realistic, made-up enquiries and messages,
// so the Admin Console summary looks believable in a demo.
//
//   npm run seed-demo              Add the demo data (once)
//   npm run seed-demo -- --clear   Remove it again
//   npm run seed-demo -- --reseed  Remove and add fresh data
//   Add --shop=2 to any of these for a shop other than the first.
//
// All demo customers are fictional, with numbers in Ofcom's range reserved for
// TV and film (07700 900000–900999), so they can never be real people.
// Every demo enquiry is already answered and more than a day old, so it never
// triggers nudges, digests or window warnings.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { OPTIONS, formatDate } from "./flows.js";
import { isOpenNow } from "./hours.js";
import { londonParts } from "./time.js";
import { openDatabase } from "./store.js";

export const DEMO_PREFIX = "4477009001";

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

const NAMES = [
  "Amelia Clarke", "Oliver Bennett", "Grace Holloway", "Harry Pritchard", "Isla Fenwick", "Thomas Ashby",
  "Chloe Marsh", "Daniel Okafor", "Ruby Whitfield", "Samuel Hart", "Lily Chambers", "Noah Pemberton",
  "Hannah Lowe", "George Ellison", "Freya Dunmore", "Mohammed Rahman", "Evie Sutton", "Arthur Kemp",
  "Priya Shah", "Lucy Barnes", "Callum Reid", "Megan Price", "Ben Thornton", "Zara Malik",
];
const VENUES = ["Hillside Manor", "The Old Granary", "Riverside Barn", "St Peter's Church", "The Walled Garden", "Oak Tree Farm", "Town Hall"];
const DIRECTORS = ["Greenwood & Sons", "Meadow Funeral Care", "Hartley Family Funerals", "Willow Lane Funeral Directors"];
const IDEAS = ["Peach and cream, lots of roses", "Wildflower style, nothing too formal", "White and green only", "Bright summer colours", ""];
const GENERAL = [
  "Do you have sunflowers this week?",
  "Can I collect at 4pm today?",
  "Could you add a card to my order?",
  "Is it possible to deliver to a hospital?",
  "Do you do flower subscriptions for offices?",
  "Can I change the delivery date on my order?",
  "Have you got anything in blue?",
  "What time do you close on Saturday?",
];
const QUICK_QUESTIONS = ["Do you deliver to RH13?", "Are you open on Monday?", "What's your address?", "Do you deliver to Crawley?", "RH12 4AB"];

// A small seeded random generator, so the demo data is the same each time.
function random(seed = 20261024) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Builds the demo data without saving it. Returns { customers, enquiries, extraConversations }.
export function generateDemoData({ settings, now = new Date(), count = 38, seed } = {}) {
  const rand = random(seed);
  const between = (min, max) => min + rand() * (max - min);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const weighted = (pairs) => {
    const total = pairs.reduce((sum, [, w]) => sum + w, 0);
    let r = rand() * total;
    for (const [value, w] of pairs) if ((r -= w) <= 0) return value;
    return pairs[0][0];
  };

  const customers = NAMES.map((name, i) => ({ waId: `${DEMO_PREFIX}${String(i).padStart(2, "0")}`, name }));

  // A random moment 26 hours to 28 days ago, between 7am and 11pm UK time.
  // About two thirds land in opening hours, like a real shop; the rest are evenings and closed days.
  const randomMoment = () => {
    const wantOpen = rand() < 0.65;
    for (let tries = 0; ; tries++) {
      const at = new Date(now.getTime() - between(26 * 60 * MINUTE, 28 * DAY));
      const { minutes } = londonParts(at);
      if (minutes < 7 * 60 || minutes >= 23 * 60) continue;
      if (tries < 200 && isOpenNow(settings, at) !== wantOpen) continue;
      return at;
    }
  };

  // When the florist replied: within the hour in opening hours, or soon after the next opening.
  const answerTime = (created) => {
    if (isOpenNow(settings, created)) return new Date(created.getTime() + between(6, 70) * MINUTE);
    let t = new Date(created.getTime());
    for (let i = 0; i < 4 * 24 * 4 && !isOpenNow(settings, t); i++) t = new Date(t.getTime() + 15 * MINUTE);
    return new Date(t.getTime() + between(5, 45) * MINUTE);
  };

  const futureDate = (from, minDays, maxDays) => {
    const d = new Date(from.getTime() + between(minDays, maxDays) * DAY);
    return formatDate(d.toISOString().slice(0, 10));
  };

  const enquiries = [];
  for (let i = 0; i < count; i++) {
    const customer = pick(customers);
    const type = weighted([["wedding", 7], ["funeral", 5], ["florist", 10], ["general", 16]]);
    const createdAt = randomMoment();
    let details = {};
    let firstMessage = "Hello";

    if (type === "wedding") {
      details = {
        eventType: weighted([["Wedding", 8], ["Engagement or party", 2], ["Corporate event", 1]]),
        date: futureDate(createdAt, 60, 400),
        venue: pick(VENUES),
        guests: pick(OPTIONS.guests).title,
        budget: pick(OPTIONS.wedding_budget.slice(0, 4)).title,
        ideas: pick(IDEAS) || null,
      };
      firstMessage = "Do you do weddings?";
    } else if (type === "funeral") {
      details = {
        date: futureDate(createdAt, 4, 14),
        funeralDirector: pick(DIRECTORS),
        tribute: pick(OPTIONS.tribute.slice(0, 7)).title,
        budget: pick(OPTIONS.funeral_budget.slice(0, 4)).title,
      };
      firstMessage = "I need to order funeral flowers";
    } else if (type === "florist") {
      firstMessage = "Can I speak to someone please?";
    } else {
      firstMessage = pick(GENERAL);
      details = { lastMessage: firstMessage };
    }

    enquiries.push({
      customer,
      type,
      details,
      createdAt,
      whileOpen: isOpenNow(settings, createdAt),
      answeredAt: answerTime(createdAt),
      firstMessage,
    });
  }

  // Conversations the bot handled on its own (delivery checks, hours), with no enquiry.
  const extraConversations = Array.from({ length: 30 }, () => ({
    customer: pick(customers),
    at: randomMoment(),
    text: pick(QUICK_QUESTIONS),
  }));

  enquiries.sort((a, b) => a.createdAt - b.createdAt);
  return { customers, enquiries, extraConversations };
}

// Saves generated demo data into the store.
export function seedStore(store, data) {
  let n = 0;
  const id = (waId) => `seed.${waId}.${++n}`;

  for (const c of data.customers) {
    const first = data.enquiries.find((e) => e.customer === c)?.createdAt ?? new Date();
    store.upsertCustomer(c.waId, c.name, first);
  }

  const assistantReply = {
    wedding: "Congratulations! We'd love to help with your wedding or event flowers. One of the team will be in touch soon.",
    funeral: "We're so sorry for your loss. We'll take care of everything for you, and one of the team will be in touch soon.",
    florist: "No problem, I've let the team know. Just type your message here and one of us will reply.",
    general: "Thanks for your message! One of the team will reply shortly.",
  };
  const teamReply = {
    wedding: "Hi! Thanks so much for your enquiry. I'd love to chat about your ideas. Are you free for a quick call this week?",
    funeral: "I'm so sorry. We'll take good care of this for you. I'll confirm everything with the funeral director.",
    florist: "Hi, it's the florist here. How can I help?",
    general: "Thanks for asking! Yes, we can do that. Just let me know if there's anything else.",
  };

  for (const e of data.enquiries) {
    const waId = e.customer.waId;
    store.saveMessage({ id: id(waId), waId, direction: "in", type: "text", body: e.firstMessage, at: e.createdAt, sender: "customer" });
    store.saveMessage({
      id: id(waId),
      waId,
      direction: "out",
      type: "text",
      body: assistantReply[e.type],
      at: new Date(e.createdAt.getTime() + 2000),
      sender: "assistant",
    });
    store.createEnquiry({ waId, type: e.type, details: e.details, at: e.createdAt, whileOpen: e.whileOpen });
    store.markAnswered(waId, e.answeredAt);
    store.saveMessage({ id: id(waId), waId, direction: "out", type: "text", body: teamReply[e.type], at: e.answeredAt, sender: "team" });
  }

  for (const x of data.extraConversations) {
    const waId = x.customer.waId;
    store.saveMessage({ id: id(waId), waId, direction: "in", type: "text", body: x.text, at: x.at, sender: "customer" });
    store.saveMessage({
      id: id(waId),
      waId,
      direction: "out",
      type: "text",
      body: "Thanks for your message! Here's the information you asked for.",
      at: new Date(x.at.getTime() + 2000),
      sender: "assistant",
    });
  }

  return { customers: data.customers.length, enquiries: data.enquiries.length, messages: n };
}

// Run from the command line.
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const database = openDatabase(process.env.DB_PATH || "data/florist.db");
  const shopArg = args.find((a) => a.startsWith("--shop="));
  const store = database.forShop(shopArg ? Number(shopArg.slice("--shop=".length)) : database.firstShopId());
  const settingsPath = path.resolve(process.env.SETTINGS_PATH || "settings.json");
  const settings =
    store.getSettings() ?? JSON.parse(fs.readFileSync(fs.existsSync(settingsPath) ? settingsPath : "settings.json", "utf8"));

  if (args.includes("--clear") || args.includes("--reseed")) {
    const removed = store.deleteCustomersWithPrefix(DEMO_PREFIX);
    console.log(`Removed demo data for ${removed} made-up customers.`);
  }

  if (!args.includes("--clear")) {
    const already = store.customerName(`${DEMO_PREFIX}00`);
    if (already) {
      console.log("Demo data is already there. Use --reseed to replace it, or --clear to remove it.");
    } else {
      const result = seedStore(store, generateDemoData({ settings }));
      console.log(
        `Added ${result.enquiries} enquiries and ${result.messages} messages from ${result.customers} made-up customers over the last 4 weeks.\n` +
          "Refresh the Admin Console to see them."
      );
    }
  }
  store.close();
}
