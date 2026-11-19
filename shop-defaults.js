// The settings a newly invited shop starts with, so its Admin Console and assistant work straight
// away. The owner changes them in Shop details; town, address and delivery areas are left for them.

const day = { open: "09:00", close: "17:30" };

export function newShopSettings(shopName) {
  return {
    shopName,
    town: "",
    collectionAddress: "",
    usualReplyTime: "the same day",
    openingHours: { Monday: day, Tuesday: day, Wednesday: day, Thursday: day, Friday: day, Saturday: day, Sunday: null },
    closedDays: ["Sunday"],
    quickReplies: [
      "Thank you! We'll have that ready for you.",
      "Could you send the delivery address and a contact number, please?",
      "We'd love to help. Could we give you a quick call to talk it through?",
    ],
    deliveryZones: [],
    products: [],
    quietHoursAfterReply: 12,
  };
}
