// Message templates every shop gets, for when a free-form message isn't allowed (more than 24 hours
// since that person last messaged the shop). Created on the shop's WhatsApp account when it connects
// (shop-setup.js), or with `npm run setup -- templates`; Meta approves them, usually within hours.
// key: where the app keeps the template's name (the connection's templateNames).

export const TEMPLATES = [
  {
    key: "floristAlert",
    name: "florist_enquiry_alert",
    category: "UTILITY",
    text: "🔔 {{1}} from {{2}}: {{3}}. Reply to this message to answer them.",
    example: () => ["Wedding enquiry", "Emma Brown", "Saturday 14 June 2027, Leonardslee"],
  },
  {
    key: "customerFollowUp",
    name: "customer_follow_up",
    category: "UTILITY",
    text: "Hi {{1}}, it's {{2}}. Thanks for your enquiry. Just reply to this message and we'll carry on where we left off.",
    example: (shopName) => ["Emma", shopName],
  },
  {
    key: "orderReady",
    name: "order_ready",
    category: "UTILITY",
    text: "Hi {{1}}, your order from {{2}} is ready to collect. Reply to this message if you have any questions.",
    example: (shopName) => ["Emma", shopName],
  },
  {
    key: "deliveryConfirmation",
    name: "delivery_confirmation",
    category: "UTILITY",
    text: "Hi {{1}}, your flowers from {{2}} have been delivered. Thank you for ordering with us.",
    example: (shopName) => ["Emma", shopName],
  },
];
