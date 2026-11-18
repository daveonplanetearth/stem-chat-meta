// Shared by the tests: a fresh in-memory database with one shop, and that shop's store.

import { openDatabase } from "./store.js";

export function newShopStore(name = "Petal & Stem") {
  const database = openDatabase(":memory:");
  return database.forShop(database.createShop({ name, status: "live" }));
}
