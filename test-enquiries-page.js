// Offline tests for the Enquiries tab (enquiries-page.js): the list, the editor and its buttons, saving
// with every check, and going back to Stem Chat's questions. Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import { DEFAULT_ENQUIRY_TYPES } from "./enquiry-types.js";
import { applyEditorAction, handleEnquiries, typeFromForm } from "./enquiries-page.js";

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

await test("the list shows Stem Chat's two types until the shop saves its own, in the nav as Enquiries", async () => {
  const h = harness();
  const list = await h.go("GET", "/admin/enquiries");
  assert.equal(list.status, 200);
  assert.match(list.html, /<a href="\/admin\/enquiries" aria-current="page">Enquiries<\/a>/);
  assert.match(list.html, /Wedding or event[\s\S]*5 questions · starts with: wedding, weddings[\s\S]*Funeral flowers/);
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
  assert.match(bad.html, /Not saved[\s\S]*&quot;delivery&quot; already means Delivery question/);

  const saved = await h.go("POST", "/admin/enquiries/new", formFor(draft, { action: "save" }));
  assert.deepEqual([saved.status, saved.location], [303, "/admin/enquiries?saved=saved"]);
  const types = h.state.settings.enquiryTypes;
  assert.deepEqual(types.map((t) => t.id), ["wedding", "funeral", "corporate-flowers"], "Stem Chat's two are kept alongside");
  const corp = types[2];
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
  assert.deepEqual(h.state.settings.enquiryTypes.map((t) => t.id), ["funeral", "wedding"]);
  await h.go("POST", "/admin/enquiries/wedding/reset");
  assert.deepEqual(h.state.settings.enquiryTypes[1], DEFAULT_ENQUIRY_TYPES[0]);
  await h.go("POST", "/admin/enquiries/funeral/remove");
  assert.deepEqual(h.state.settings.enquiryTypes.map((t) => t.id), ["wedding"]);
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

await test("six types is the most: no Add button, and the new editor sends you back", async () => {
  const six = Array.from({ length: 6 }, (_, i) => ({ ...DEFAULT_ENQUIRY_TYPES[0], id: `t${i}`, menuTitle: `Type ${i}`, keywords: [] }));
  const h = harness({ ...base, enquiryTypes: six });
  assert.match((await h.go("GET", "/admin/enquiries")).html, /the most enquiry types the chat menu can hold \(6\)/);
  assert.equal((await h.go("GET", "/admin/enquiries/new")).location, "/admin/enquiries");
});

console.log(`\n${passed} tests passed`);
