// Offline tests for the wedding and funeral Flows. Run: npm test

import assert from "node:assert/strict";
import {
  OPTIONS,
  describeEnquiry,
  flowMessage,
  formatDate,
  funeralFlowJson,
  parseFlowCompletion,
  shortSummary,
  weddingFlowJson,
} from "./flows.js";
import { TEMPLATES } from "./templates.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

function children(flow) {
  return flow.screens[0].layout.children;
}

test("Flow components stay within WhatsApp's label limits", () => {
  for (const flow of [weddingFlowJson(), funeralFlowJson()]) {
    for (const c of children(flow)) {
      if (["TextInput", "TextArea", "Dropdown"].includes(c.type)) {
        assert.ok(c.label.length <= 20, `${c.type} label too long: ${c.label}`);
      }
      if (c.type === "DatePicker") assert.ok(c.label.length <= 40, `DatePicker label too long: ${c.label}`);
      if (c.type === "Footer") assert.ok(c.label.length <= 35);
      if (c["helper-text"]) assert.ok(c["helper-text"].length <= 80);
    }
  }
  for (const list of Object.values(OPTIONS)) {
    for (const option of list) assert.ok(option.title.length <= 30, `option too long: ${option.title}`);
  }
});

test("every form field is sent back when the form is submitted", () => {
  for (const flow of [weddingFlowJson(), funeralFlowJson()]) {
    const fields = children(flow).filter((c) => c.name).map((c) => c.name);
    const footer = children(flow).find((c) => c.type === "Footer");
    const payload = footer["on-click-action"].payload;
    for (const field of fields) {
      assert.equal(payload[field], `\${form.${field}}`, `payload missing ${field}`);
    }
    assert.ok(payload.enquiry_type);
  }
});

test("formats dates from both Flow date formats", () => {
  assert.equal(formatDate("2027-06-14"), "Monday 14 June 2027");
  assert.equal(formatDate(String(Date.UTC(2027, 5, 14))), "Monday 14 June 2027");
  assert.equal(formatDate(""), null);
});

test("reads a submitted wedding form", () => {
  const message = {
    type: "interactive",
    interactive: {
      type: "nfm_reply",
      nfm_reply: {
        name: "flow",
        body: "Sent",
        response_json: JSON.stringify({
          flow_token: "wedding:447700900001:1",
          enquiry_type: "wedding",
          event_type: "wedding",
          event_date: "2027-06-14",
          venue: "Leonardslee",
          guests: "50_100",
          budget: "500_1000",
          ideas: "",
        }),
      },
    },
  };
  const result = parseFlowCompletion(message);
  assert.equal(result.type, "wedding");
  assert.deepEqual(describeEnquiry(result.details), [
    "Event: Wedding",
    "Date: Monday 14 June 2027",
    "Venue: Leonardslee",
    "Guests: 50 to 100",
    "Budget: £500 to £1,000",
  ]);
  assert.equal(shortSummary("wedding", result.details), "Monday 14 June 2027, Leonardslee");
});

test("reads a submitted funeral form", () => {
  const message = {
    type: "interactive",
    interactive: {
      type: "nfm_reply",
      nfm_reply: {
        response_json: JSON.stringify({
          flow_token: "funeral:447700900001:1",
          funeral_date: "2026-11-03",
          funeral_director: "Smith & Sons, Horsham",
          tribute: "wreath",
          budget: "50_100",
          in_memory_of: "${form.in_memory_of}",
          card_message: "Forever in our hearts",
        }),
      },
    },
  };
  const result = parseFlowCompletion(message);
  assert.equal(result.type, "funeral");
  assert.equal(result.details.tribute, "Wreath");
  assert.equal(result.details.inMemoryOf, null);
  assert.equal(result.details.cardMessage, "Forever in our hearts");
});

test("ignores messages that aren't Flow replies", () => {
  assert.equal(parseFlowCompletion({ type: "text", text: { body: "hi" } }), null);
  assert.equal(parseFlowCompletion({ type: "interactive", interactive: { type: "nfm_reply", nfm_reply: { response_json: "not json" } } }), null);
});

test("builds the message that opens a Flow", () => {
  const msg = flowMessage({ type: "wedding", flowId: "123", mode: "draft", waId: "447700900001", now: new Date(0) });
  assert.equal(msg.kind, "flow");
  assert.equal(msg.screen, "WEDDING_ENQUIRY");
  assert.equal(msg.mode, "draft");
  assert.equal(msg.token, "wedding:447700900001:0");
  assert.ok(msg.cta.length <= 20);
});

test("templates have matching examples for every placeholder", () => {
  for (const t of TEMPLATES) {
    const placeholders = t.text.match(/\{\{\d+\}\}/g) ?? [];
    assert.equal(placeholders.length, t.example("Petal & Stem").length, t.name);
    assert.equal(t.category, "UTILITY", t.name);
    assert.ok(/^[a-z0-9_]+$/.test(t.name));
  }
});

console.log(`\n${passed} tests passed`);
