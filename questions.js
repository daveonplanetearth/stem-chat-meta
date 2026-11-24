// Wedding and funeral enquiries asked in the chat, one question at a time, for shops without
// WhatsApp Flows (Meta only publishes Flows for verified businesses). The answers fill the same
// enquiry details a Flow would, so the inbox and the florist's alerts look the same either way.
//
// Multiple-choice questions are tappable (reply buttons or a list); the others take a typed answer,
// with a button to skip. A typed answer to a multiple-choice question is kept as typed. Nothing here
// needs business verification. Off script, the questions stop and the team takes over:
// - "menu", or a tap on an older menu: the questions stop, the menu takes over
// - asking for a person, a photo or other media, or a long message: handed to the team as it is
//   (a photo at the "ideas" question counts as the answer)
// Partial answers are kept on the enquiry, which the inbox shows and the scheduler nudges about.

import { OPTIONS } from "./flows.js";

const DAY = 24 * 60 * 60 * 1000;
const AWAITING = "questions:";
// Longer than this, a typed answer is probably the customer telling us everything at once.
const LONG_MESSAGE = 160;
const MAX_ANSWER = 300;

// WhatsApp limits: list row titles 24 characters, button titles 20.
const SHORT_TITLES = { "Sympathy flowers for home": "Flowers for the home" };

// free: an answer may naturally say "someone" or "call", so they don't count as asking for a person.
export const QUESTIONS = {
  wedding: {
    intro: "Congratulations! We'd love to help with your flowers. A few quick questions, so the team has what they need.",
    steps: [
      { key: "eventType", ask: "What's the occasion?", options: OPTIONS.event_type },
      { key: "date", ask: "What's the date? For example: Saturday 14 June 2027", skip: "Not sure yet" },
      { key: "venue", ask: "Where's the venue?", skip: "Not decided yet" },
      { key: "budget", ask: "Roughly what's your budget for flowers?", options: OPTIONS.wedding_budget },
      { key: "ideas", ask: "Any colours, flowers or ideas you love? You can send inspiration photos too.", skip: "Nothing yet", free: true },
    ],
  },
  funeral: {
    intro: "We're so sorry for your loss. We'll take care of everything for you. A few quick questions, so the team has what they need. Skip any you're not sure of.",
    steps: [
      { key: "date", ask: "When is the funeral?", skip: "Not sure yet" },
      { key: "funeralDirector", ask: "Which funeral director is looking after things?", skip: "Not sure yet" },
      { key: "tribute", ask: "What kind of tribute did you have in mind?", options: OPTIONS.tribute },
      { key: "budget", ask: "Roughly what's your budget?", options: OPTIONS.funeral_budget },
      { key: "cardMessage", ask: "Would you like a message on the card? Type it here, or tap Later and the team will ask.", skip: "Later", free: true },
    ],
  },
};

const SKIP_ID = "q:skip";
const optionId = (key, id) => `q:${key}:${id}`;

// The message asking one question (with the intro before the first).
export function questionMessage(type, step, first = false) {
  const body = first ? `${QUESTIONS[type].intro}\n\n${step.ask}` : step.ask;
  if (!step.options) return { kind: "buttons", body, buttons: [{ id: SKIP_ID, title: step.skip }] };
  const choices = step.options.map((o) => ({ id: optionId(step.key, o.id), title: SHORT_TITLES[o.title] ?? o.title }));
  if (choices.length <= 3) return { kind: "buttons", body, buttons: choices };
  return { kind: "list", body, button: "Choose", sections: [{ title: "Choose one", rows: choices }] };
}

const nextStep = (type, details) => QUESTIONS[type].steps.find((s) => !(s.key in details)) ?? null;

// Asks the first question. Records the enquiry now, so the inbox shows it even if they stop
// halfway; the florist's alert waits until the answers are in.
export function startQuestions({ store, from, now, type, whileOpen }) {
  const id = store.createEnquiry({ waId: from, type, at: now, whileOpen });
  store.setAwaiting(from, `${AWAITING}${id}`);
  return [questionMessage(type, QUESTIONS[type].steps[0], true)];
}

// The enquiry whose questions this customer is part-way through, or null. Questions left for a
// day, or an enquiry the team has already answered, are over.
export function activeQuestions(store, state, now) {
  if (!state.awaiting?.startsWith(AWAITING)) return null;
  const enquiry = store.getEnquiry(Number(state.awaiting.slice(AWAITING.length)));
  const live = enquiry && enquiry.status === "open" && QUESTIONS[enquiry.type] && now - new Date(enquiry.created_at) < DAY;
  return live ? enquiry : null;
}

const normalise = (text) => String(text).toLowerCase().replace(/[^a-z0-9£]+/g, " ").trim();

// A typed answer to a multiple-choice question: the matching option's title, or what they typed.
function matchOption(step, text) {
  const typed = normalise(text);
  return step.options.find((o) => normalise(o.title) === typed || normalise(o.id) === typed)?.title ?? text;
}

// Reads one message as an answer. Returns { key, answer } (answer null if skipped), or { stop: reason }
// when the customer has gone off script. (Menu taps are handled by the caller.) A tap on an earlier
// question's options changes that answer.
export function readAnswer(type, step, { choice, text, message, wantsPerson }) {
  if (choice?.id === SKIP_ID) return { key: step.key, answer: null };
  if (choice?.id?.startsWith("q:")) {
    const [, key, id] = choice.id.split(":");
    const tapped = QUESTIONS[type].steps.find((s) => s.key === key && s.options);
    return { key: tapped ? key : step.key, answer: tapped?.options.find((o) => o.id === id)?.title ?? choice.title };
  }
  if (text !== null && text !== undefined) {
    if (!step.free && wantsPerson) return { stop: "person" };
    if (text.length > LONG_MESSAGE) return { stop: "long" };
    return { key: step.key, answer: step.options ? matchOption(step, text) : text.slice(0, MAX_ANSWER) };
  }
  if (step.key === "ideas" && message.type === "image") {
    return { key: step.key, answer: message.image?.caption?.trim() || "Inspiration photos (see the chat)" };
  }
  return { stop: "media" };
}

// Records an answer and asks the next question, or returns { done: true } when there are no more.
export function answerQuestion(store, enquiry, key, answer) {
  const details = { ...enquiry.details, [key]: answer };
  store.updateEnquiryDetails(enquiry.id, details);
  const step = nextStep(enquiry.type, details);
  return step ? { ask: questionMessage(enquiry.type, step) } : { done: true };
}

export function currentStep(enquiry) {
  return nextStep(enquiry.type, enquiry.details);
}
