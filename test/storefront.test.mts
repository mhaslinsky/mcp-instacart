import assert from "node:assert/strict";
import test from "node:test";
import { parseCartRow } from "../dist/storefront.js";

test("reads the cart quantity and line price without mistaking the package size for quantity", () => {
  assert.deepEqual(parseCartRow({
    label: "Increment quantity of Test juice",
    text: "Test juice (32 oz)\n$8.50\n2 ct",
    href: "/products/112-test-juice",
  }), { name: "Test juice", quantity: 2, price: "$8.50", productId: "112" });
});

test("rejects rows with missing quantity or an unrelated control", () => {
  assert.throws(() => parseCartRow({ label: "Increment quantity of Test juice", text: "Test juice\n$8.50" }), /Could not read cart item/);
  assert.throws(() => parseCartRow({ label: "Remove ice", text: "Test juice\n$8.50\n2 ct" }), /Could not read cart item/);
});
