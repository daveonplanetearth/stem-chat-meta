// An enquiry type's questions asked in the chat, one at a time (the Enquiry questions PRD). The types and
// their questions are the shop's own (enquiry-types.js). When the questions start, the enquiry keeps its
// own copy of them, so a florist editing the type mid-chat changes nothing for that customer, and the
// answers are kept against them, so the inbox and alerts can show each under the florist's label:
//   enquiry.details = { title, thanks, questions: [..], answers: { <question id>: answer or null } }
//
// Tap-to-choose questions are reply buttons or a list; typed questions have a skip button unless the
// florist marked them "must answer". A typed answer to a tap-to-choose question is kept as typed.
// Off script, the questions stop and the team takes over:
// - "menu", or a tap on an older menu: the questions stop, the menu takes over (conversation.js)
// - asking for a person, a photo or other media, or a long message: handed to the team as it is
//   (a photo at a question that asks for photos or ideas counts as the answer)
// Partial answers are kept on the enquiry, which the inbox shows and the scheduler nudges about.

import { fillName } from "./hours.js";

const DAY = 24 * 60 * 60 * 1000;
const AWAITING = "questions:";
// Longer than this, a typed answer is probably the customer telling us everything at once.
const LONG_MESSAGE = 160;
const MAX_ANSWER = 300;

const SKIP_ID = "q:skip";
const optionId = (questionId, index) => `q:${questionId}:${index}`;
const SKIP_WORDS = /^(skip|pass|next|not sure|dont know|don't know|no idea|n\/a|na)$/i;
// Asking for a person in so many words; "something for someone special" doesn't count.
const WANTS_PERSON = /\b(speak|talk|chat) to (someone|somebody|a person|a human|the florist|you|a real person)\b|\breal person\b|\bhuman\b|\b(call|ring) me\b/i;
const ASKS_FOR_PHOTOS = /photo|picture|inspiration|idea|pinterest/i;

// The message asking one question (with the type's opening message before the first).
export function questionMessage(question, { intro = null } = {}) {
  const body = intro ? `${intro}\n\n${question.ask}` : question.ask;
  if (question.kind === "choice") {
    const choices = (question.options ?? []).map((title, i) => ({ id: optionId(question.id, i), title }));
    if (choices.length <= 3) return { kind: "buttons", body, buttons: choices };
    return { kind: "list", body, button: "Choose", sections: [{ title: "Choose one", rows: choices }] };
  }
  if (question.required) return { kind: "text", body };
  return { kind: "buttons", body, buttons: [{ id: SKIP_ID, title: question.skipLabel || "Skip" }] };
}

const answersOf = (enquiry) => enquiry.details?.answers ?? {};

export function currentStep(enquiry) {
  const answers = answersOf(enquiry);
  return (enquiry.details?.questions ?? []).find((q) => !(q.id in answers)) ?? null;
}

// Asks the type's first question. Records the enquiry now, with its own copy of the questions, so the
// inbox shows it even if they stop halfway; the florist's alert waits until the answers are in.
export function startQuestions({ store, from, now, type, whileOpen }) {
  const questions = structuredClone(type.questions ?? []);
  const id = store.createEnquiry({
    waId: from,
    type: type.id,
    details: { title: type.menuTitle, thanks: type.thanks ?? null, questions, answers: {} },
    at: now,
    whileOpen,
  });
  store.setAwaiting(from, `${AWAITING}${id}`);
  return [questionMessage(questions[0], { intro: type.intro || null })];
}

// The enquiry whose questions this customer is part-way through, or null. Questions left for a
// day, or an enquiry the team has already answered, are over.
export function activeQuestions(store, state, now) {
  if (!state.awaiting?.startsWith(AWAITING)) return null;
  const enquiry = store.getEnquiry(Number(state.awaiting.slice(AWAITING.length)));
  const live =
    enquiry && enquiry.status === "open" && Array.isArray(enquiry.details?.questions) && now - new Date(enquiry.created_at) < DAY;
  return live ? enquiry : null;
}

const normalise = (text) => String(text).toLowerCase().replace(/[^a-z0-9£]+/g, " ").trim();

// A typed answer to a tap-to-choose question: the matching option, or what they typed.
function matchOption(question, text) {
  const typed = normalise(text);
  return (question.options ?? []).find((o) => normalise(o) === typed) ?? text;
}

// Reads one message as an answer. Returns { questionId, answer } (answer null if skipped), { reask }
// when a must-answer question was skipped, or { stop: reason } when the customer has gone off script.
// (Menu taps are handled by the caller.) A tap on an earlier question's option changes that answer.
export function readAnswer(enquiry, step, { choice, text, message }) {
  const questions = enquiry.details.questions;
  const reasked = enquiry.details.reasked ?? {};
  const skipped = () => (step.required && !reasked[step.id] ? { reask: true } : { questionId: step.id, answer: null });

  if (choice?.id === SKIP_ID) return skipped();
  if (choice?.id?.startsWith("q:")) {
    const [, questionId, index] = choice.id.split(":");
    const tapped = questions.find((q) => q.id === questionId && q.kind === "choice");
    return { questionId: tapped ? questionId : step.id, answer: tapped?.options?.[Number(index)] ?? choice.title };
  }
  if (text !== null && text !== undefined) {
    if (WANTS_PERSON.test(text)) return { stop: "person" };
    if (text.length > LONG_MESSAGE) return { stop: "long" };
    if (SKIP_WORDS.test(text.trim())) {
      if (step.required) return skipped().reask ? { reask: true } : { questionId: step.id, answer: text.trim() };
      if (step.kind !== "choice") return { questionId: step.id, answer: null };
    }
    return { questionId: step.id, answer: step.kind === "choice" ? matchOption(step, text) : text.slice(0, MAX_ANSWER) };
  }
  if (message.type === "image" && step.kind === "text" && ASKS_FOR_PHOTOS.test(`${step.ask} ${step.label}`)) {
    return { questionId: step.id, answer: message.image?.caption?.trim() || "Photos (see the chat)" };
  }
  return { stop: "media" };
}

// Records an answer and asks the next question, or returns { done: true } when there are no more.
export function answerQuestion(store, enquiry, questionId, answer) {
  const details = { ...enquiry.details, answers: { ...answersOf(enquiry), [questionId]: answer } };
  store.updateEnquiryDetails(enquiry.id, details);
  const step = currentStep({ ...enquiry, details });
  return step ? { ask: questionMessage(step) } : { done: true };
}

// A must-answer question skipped: ask once more, explaining. After that, whatever they say is taken.
export function reask(store, enquiry, step) {
  store.updateEnquiryDetails(enquiry.id, { ...enquiry.details, reasked: { ...(enquiry.details.reasked ?? {}), [step.id]: true } });
  return { ...questionMessage(step), body: `This one really helps the team. ${step.ask}` };
}

// The type's thank-you message for this customer.
export function thanksMessage(enquiry, { name, when }) {
  const thanks = enquiry.details?.thanks || "Thank you, {name}! One of the team will be in touch {when}.";
  return fillName(thanks, name).replaceAll("{when}", when);
}
