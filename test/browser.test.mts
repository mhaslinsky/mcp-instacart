import assert from "node:assert/strict";
import test from "node:test";
import { placeOrder } from "../dist/browser.js";

test("refuses a confirmed order before opening the browser", async () => {
  await assert.rejects(placeOrder(true), /store slug is required/);
  await assert.rejects(placeOrder(true, "  "), /store slug is required/);
  await assert.rejects(placeOrder(true, "test-grocer"), /Placing orders is disabled/);
});
