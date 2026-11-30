// Offline tests for the Enquiries tab (enquiries-page.js): the list, the editor and its buttons, saving
// with every check, and going back to Stem Chat's questions. Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import { DEFAULT_ENQUIRY_TYPES, enquiryTypesFor } from "./enquiry-types.js";
import { applyEditorAction, handleEnquiries, typeFromForm } from "./enquiries-page.js";
import { setFeatures } from "./features.js";
import { menuMessage } from "./conversation.js";

const base = JSON.parse(fs.readFileSync(new URL("./test-settings.json", import.meta.url), "utf8"));

// A pretend Admin Console: keeps the shop's settings, records what each request sends back.
function harness(settings = { ...base }) {
  const state = { settings };
  const ctx = { getSettings: () => state.settings, saveSettings: (s) => (state.settings = s), account: { superAdmin: false } };
  async function go(method, path, form = null) {
    const out = { status: null, html: null, location: null };
    const send = (status, html) => Object.assign(out, { status, html });
    const redirect = (to) => Object.assign(out, { status: 303, location: to });
    const body = form ? new URLSearchParams(form).toString() : "";
    const handled = await handleEnquiries({ req: { method }, res: {}, url: new URL(`http://x${path}`), readBody: async () => Buffer.from(body), ctx, send, redirect });
    return { handled, ...out };
  }
  return { state, go };
}

// The editor's form for a type, as the browser would send it.
function formFor(type, extra = {}) {
  const f = { menuTitle: type.menuTitle, menuDescription: type.menuDescription ?? "", keywords: (type.keywords ?? []).join(", "), intro: type.intro ?? "", thanks: type.thanks ?? "", q_count: String(type.questions.length) };
  type.questions.forEach((q, i) => {
    Object.assign(f, { [`q_present_${i}`]: "1", [`q_id_${i}`]: q.id ?? "", [`q_ask_${i}`]: q.ask, [`q_label_${i}`]: q.label, [`q_kind_${i}`]: q.kind });
    if (q.kind === "choice") f[`q_options_${i}`] = q.options.join("\n");
    if (q.required) f[`q_required_${i}`] = "on";
    else f[`q_skip_${i}`] = q.skipLabel ?? "";
  });
  return { ...f, ...extra };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("the list shows Stem Chat's types until the shop saves its own, built-in ones too, in the nav as Enquiries", async () => {
  const h = harness();
  const list = await h.go("GET", "/admin/enquiries");
  assert.equal(list.status, 200);
  assert.match(list.html, /<a href="\/admin\/enquiries" aria-current="page">Enquiries<\/a>/);
  assert.match(list.html, /Wedding or event[\s\S]*5 questions · starts with: wedding, weddings[\s\S]*Funeral flowers/);
  assert.match(list.html, /Funeral flowers[\s\S]*Delivery question[\s\S]*Opening hours[\s\S]*Talk to the florist/, "the built-in three, in menu order");
  assert.match(list.html, /Built in: sends your opening hours and address\. · starts with: open, opening/);
  assert.match(list.html, /href="\/admin\/enquiries\/hours">Edit/);
  assert.match(list.html, /action="\/admin\/enquiries\/hours\/up"[\s\S]*action="\/admin\/enquiries\/hours\/down"[\s\S]*action="\/admin\/enquiries\/hours\/remove"/);
  assert.doesNotMatch(list.html, /Always in your menu|Put back/);
  assert.match(list.html, /href="\/admin\/enquiries\/new">Add an enquiry type/);
  assert.equal((await h.go("GET", "/admin/elsewhere")).handled, false);
});

await test("adding a type: the editor's buttons add, move and remove questions without saving, keeping the typing; Save checks and saves", async () => {
  const h = harness();
  const blank = await h.go("GET", "/admin/enquiries/new");
  assert.match(blank.html, /New enquiry type[\s\S]*name="menuTitle"[\s\S]*Question 1/);
  assert.match(blank.html, /id="preview"/);

  const draft = { menuTitle: "Corporate flowers", keywords: ["office", "corporate"], intro: "Hello <b>business</b>", thanks: "Thanks {name}", questions: [
    { ask: "What's the company called?", label: "Company", kind: "text", required: true },
    { ask: "How often?", label: "How often", kind: "choice", options: ["Weekly", "Monthly"], required: false, skipLabel: "Not sure" },
  ] };
  const added = await h.go("POST", "/admin/enquiries/new", formFor(draft, { action: "add" }));
  assert.equal(added.status, 200);
  assert.match(added.html, /Question 3/);
  assert.match(added.html, /Hello &lt;b&gt;business&lt;\/b&gt;/, "the typing is kept, escaped");
  assert.equal(h.state.settings.enquiryTypes, undefined, "nothing saved yet");

  const moved = await h.go("POST", "/admin/enquiries/new", formFor(draft, { action: "down:0" }));
  assert.ok(moved.html.indexOf("How often?") < moved.html.indexOf("What's the company called?"), "moved down");

  const bad = await h.go("POST", "/admin/enquiries/new", formFor({ ...draft, keywords: ["delivery"] }, { action: "save" }));
  assert.equal(bad.status, 400);
  assert.match(bad.html, /Not saved[\s\S]*&quot;delivery&quot; is already a keyword for Delivery question/);

  const saved = await h.go("POST", "/admin/enquiries/new", formFor(draft, { action: "save" }));
  assert.deepEqual([saved.status, saved.location], [303, "/admin/enquiries?saved=saved"]);
  const types = h.state.settings.enquiryTypes;
  assert.deepEqual(types.map((t) => t.id), ["wedding", "funeral", "delivery", "hours", "florist", "corporate-flowers"], "Stem Chat's are kept alongside");
  const corp = types[5];
  assert.deepEqual(corp.questions.map((q) => [q.id, q.kind, q.required, q.skipLabel ?? null]), [["q1", "text", true, null], ["q2", "choice", false, "Not sure"]]);
  assert.deepEqual(corp.questions[1].options, ["Weekly", "Monthly"]);
});

await test("editing a type keeps its id and question ids; removing a question, moving and removing types, and putting Stem Chat's questions back", async () => {
  const h = harness();
  const wedding = DEFAULT_ENQUIRY_TYPES[0];
  const edited = { ...wedding, menuTitle: "Weddings", questions: wedding.questions.slice(1) };
  const r = await h.go("POST", "/admin/enquiries/wedding", formFor(edited, { action: "save" }));
  assert.equal(r.status, 303);
  const saved = h.state.settings.enquiryTypes[0];
  assert.equal(saved.id, "wedding");
  assert.equal(saved.menuTitle, "Weddings");
  assert.deepEqual(saved.questions.map((q) => q.id), ["date", "venue", "budget", "ideas"]);

  await h.go("POST", "/admin/enquiries/funeral/up");
  assert.deepEqual(h.state.settings.enquiryTypes.map((t) => t.id), ["funeral", "wedding", "delivery", "hours", "florist"]);
  await h.go("POST", "/admin/enquiries/wedding/reset");
  assert.deepEqual(h.state.settings.enquiryTypes[1], DEFAULT_ENQUIRY_TYPES[0]);
  await h.go("POST", "/admin/enquiries/funeral/remove");
  assert.deepEqual(h.state.settings.enquiryTypes.map((t) => t.id), ["wedding", "delivery", "hours", "florist"]);
  assert.equal((await h.go("GET", "/admin/enquiries/funeral")).location, "/admin/enquiries", "a removed type's editor goes back to the list");
  const list = await h.go("GET", "/admin/enquiries?saved=removed");
  assert.match(list.html, /notice ok">Removed\./);
});

await test("reading the editor: questions marked removed are left out, new ones get the next free id, options one per line", () => {
  const form = new URLSearchParams({
    menuTitle: " Sympathy ", keywords: "Sympathy, condolence ,", thanks: "x", q_count: "3",
    q_present_0: "1", q_id_0: "q2", q_ask_0: "A?", q_label_0: "A", q_kind_0: "text", q_skip_0: "",
    q_ask_1: "gone", // not present: removed
    q_present_2: "1", q_ask_2: "B?", q_label_2: "B", q_kind_2: "choice", q_options_2: "One\n\n Two \n", q_required_2: "on",
  });
  const t = typeFromForm(form);
  assert.equal(t.menuTitle, "Sympathy");
  assert.deepEqual(t.keywords, ["sympathy", "condolence"]);
  assert.deepEqual(t.questions, [
    { id: "q2", label: "A", ask: "A?", kind: "text", required: false, skipLabel: "Skip" },
    { id: "q1", label: "B", ask: "B?", kind: "choice", options: ["One", "Two"], required: true },
  ]);
  assert.equal(applyEditorAction({ questions: Array.from({ length: 8 }, () => ({})) }, "add").questions.length, 8, "no more than 8");
  assert.deepEqual(applyEditorAction({ questions: [{ id: "a" }, { id: "b" }] }, "up:1").questions.map((q) => q.id), ["b", "a"]);
});

await test("ten options is the most, built-in ones included: no Add button, and the new editor sends you back", async () => {
  const ten = Array.from({ length: 10 }, (_, i) => ({ ...DEFAULT_ENQUIRY_TYPES[0], id: `t${i}`, menuTitle: `Type ${i}`, keywords: [] }));
  const h = harness({ ...base, enquiryTypes: ten });
  const list = (await h.go("GET", "/admin/enquiries")).html;
  assert.match(list, /Your menu is full: it can hold 10 options/);
  assert.match(list, /<button class="secondary" type="submit" disabled>Put back Delivery question<\/button>/, "no room to put one back");
  assert.equal((await h.go("GET", "/admin/enquiries/new")).location, "/admin/enquiries");
  await h.go("POST", "/admin/enquiries/hours/restore");
  assert.equal(h.state.settings.enquiryTypes.length, 10);
});

await test("a built-in type's editor: its title, words and replies, but no questions; saved, and back to Stem Chat's words", async () => {
  const { state, go } = harness();
  let r = await go("GET", "/admin/enquiries/florist");
  assert.equal(r.status, 200);
  assert.match(r.html, /Built in: Lets the customer type a message for you/);
  assert.match(r.html, /<textarea id="reply" name="reply"[^>]*>No problem, I(&#39;|')ve let the team know\. Just type/);
  assert.match(r.html, /name="replyClosed"/);
  assert.match(r.html, /data-built-in/);
  assert.doesNotMatch(r.html, /Question 1|Add a question/);

  r = await go("POST", "/admin/enquiries/florist", {
    action: "save", menuTitle: " Message Sally ", menuDescription: "", keywords: "Sally, talk to",
    reply: "Sally will reply {when}.\r\nType away!", replyClosed: " ",
  });
  assert.deepEqual([r.status, r.location], [303, "/admin/enquiries?saved=saved"]);
  const saved = state.settings.enquiryTypes.find((t) => t.id === "florist");
  assert.deepEqual(saved, { id: "florist", action: "florist", menuTitle: "Message Sally", menuDescription: "", keywords: ["sally", "talk to"], reply: "Sally will reply {when}.\nType away!", replyClosed: "" });
  assert.ok(state.settings.enquiryTypes.every((t) => !("does" in t)), "what it does isn't saved: it comes from Stem Chat");
  assert.equal(menuMessage(state.settings, "Hi").sections[0].rows.at(-1).title, "Message Sally");

  r = await go("POST", "/admin/enquiries/florist", { action: "save", menuTitle: "Funeral flowers", reply: "" });
  assert.equal(r.status, 400);
  assert.match(r.html, /&quot;Funeral flowers&quot; is already in your menu|"Funeral flowers" is already in your menu/);
  assert.match(r.html, /add the reply/);

  await go("POST", "/admin/enquiries/florist/reset");
  assert.equal(menuMessage(state.settings, "Hi").sections[0].rows.at(-1).title, "Talk to the florist");
});

await test("saving a built-in type keeps only the words the shop changed, so the rest follow Stem Chat's (the map link)", async () => {
  const { state, go } = harness();
  const r = await go("GET", "/admin/enquiries/hours");
  assert.match(r.html, /data-built-in>/);
  const standard = enquiryTypesFor({}).find((t) => t.id === "hours");
  await go("POST", "/admin/enquiries/hours", {
    action: "save", menuTitle: standard.menuTitle, menuDescription: "Times and where we are", keywords: standard.keywords.join(", "),
    reply: standard.reply, replyClosed: standard.replyClosed, mapButton: "on",
  });
  assert.deepEqual(state.settings.enquiryTypes.find((t) => t.id === "hours"), { id: "hours", action: "hours", menuDescription: "Times and where we are" });
  assert.match((await go("GET", "/admin/enquiries/hours")).html, /<input type="checkbox" id="mapButton" name="mapButton" checked>/);

  await go("POST", "/admin/enquiries/hours", { action: "save", menuTitle: standard.menuTitle, keywords: standard.keywords.join(", "), reply: standard.reply });
  assert.equal(state.settings.enquiryTypes.find((t) => t.id === "hours").mapButton, false, "unticked: no button");
  assert.match((await go("GET", "/admin/enquiries/hours")).html, /<input type="checkbox" id="mapButton" name="mapButton">/);
  assert.doesNotMatch((await go("GET", "/admin/enquiries/florist")).html, /id="mapButton"/, "only opening hours has it");
});

await test("a removed built-in type can be put back, at the end of the menu", async () => {
  const { state, go } = harness();
  await go("POST", "/admin/enquiries/hours/remove");
  await go("POST", "/admin/enquiries/wedding/down");
  let r = await go("GET", "/admin/enquiries?saved=removed");
  assert.match(r.html, /action="\/admin\/enquiries\/hours\/restore"><button class="secondary" type="submit">Put back Opening hours/);
  assert.deepEqual(menuMessage(state.settings, "Hi").sections[0].rows.map((r) => r.id), ["funeral", "wedding", "delivery", "florist"]);

  r = await go("POST", "/admin/enquiries/hours/restore");
  assert.equal(r.location, "/admin/enquiries?saved=restored");
  assert.deepEqual(state.settings.enquiryTypes.map((t) => t.id), ["funeral", "wedding", "delivery", "florist", "hours"]);
  r = await go("POST", "/admin/enquiries/hours/restore");
  assert.equal(state.settings.enquiryTypes.length, 5, "not twice");
  assert.equal((await go("POST", "/admin/enquiries/wedding/restore")).location, "/admin/enquiries", "only built-in ones");
});

await test("the menu description (WhatsApp only) is hidden while WhatsApp is off, and saving keeps what's saved", async () => {
  setFeatures({ whatsapp: false });
  try {
    const { state, go } = harness();
    for (const id of ["wedding", "hours", "new"]) assert.doesNotMatch((await go("GET", `/admin/enquiries/${id}`)).html, /name="menuDescription"|Description \(up to/, id);

    const wedding = DEFAULT_ENQUIRY_TYPES[0];
    const { menuDescription, ...form } = formFor({ ...wedding, menuTitle: "Weddings" }, { action: "save" });
    await go("POST", "/admin/enquiries/wedding", form);
    assert.equal(state.settings.enquiryTypes[0].menuTitle, "Weddings");
    assert.equal(state.settings.enquiryTypes[0].menuDescription, wedding.menuDescription, "kept");

    await go("POST", "/admin/enquiries/hours", { action: "save", menuTitle: "Our hours", keywords: "open, hours", reply: "Open 9 to 5.", mapButton: "on" });
    const hours = state.settings.enquiryTypes.find((t) => t.id === "hours");
    assert.equal(hours.menuTitle, "Our hours");
    assert.ok(!("menuDescription" in hours), "Stem Chat's description, so not saved");
  } finally {
    setFeatures({ whatsapp: true });
  }
  const { go } = harness();
  assert.match((await go("GET", "/admin/enquiries/hours")).html, /name="menuDescription"/, "shown while WhatsApp is on");
});

console.log(`\n${passed} tests passed`);
