// Message templates the demo uses when a free-form message isn't allowed
// (more than 24 hours since that person last messaged the shop).
// `npm run setup -- templates` submits them to Meta for approval.

export const TEMPLATES = [
  {
    env: "FLORIST_ALERT_TEMPLATE",
    name: "florist_enquiry_alert",
    category: "UTILITY",
    text: "🔔 {{1}} from {{2}}: {{3}}. Reply to this message to answer them.",
    example: ["Wedding enquiry", "Emma Brown", "Saturday 14 June 2027, Leonardslee"],
  },
  {
    env: "CUSTOMER_FOLLOWUP_TEMPLATE",
    name: "customer_follow_up",
    category: "UTILITY",
    text: "Hi {{1}}, it's {{2}}. Thanks for your enquiry. Just reply to this message and we'll carry on where we left off.",
    example: ["Emma", "Petal & Stem"],
  },
];
