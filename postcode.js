// Finding a UK postcode in text, e.g. the shop's address for its Google Maps button (enquiry-types.js).
// Customers' postcodes aren't checked any more: the delivery areas and postcode check were removed
// (30 Nov 2026), and Delivery question now sends the shop's own delivery information.

const IN_TEXT = /\b([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})\b/i;

// A full postcode inside some text: "1 West St, Horsham rh12 1ee" -> "RH12 1EE", or null.
export function findPostcodeInText(text) {
  const match = String(text ?? "").match(IN_TEXT);
  return match ? `${match[1]} ${match[2]}`.toUpperCase() : null;
}
