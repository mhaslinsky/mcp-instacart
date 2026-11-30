import assert from "node:assert/strict";
import test from "node:test";
import { parseDeliveredOrder } from "../dist/delivered.js";

const product = (name = "Test apples", productId = "410") => ({
  name,
  basketProduct: { item: { productId } },
  viewSection: { customerPriceString: "$6.50", displaySizeString: "2 lb", orderedQuantityDisplaySizeString: "3 lb" },
});

const original = product("Test pears", "411");
const order = {
  workflowState: "delivered",
  legacyOrderUuid: "test-order",
  retailer: { name: "Test Grocer" },
  deliveredAt: "2026-01-02T12:00:00Z",
  deliveryAddress: { lineOne: "private address" },
  userInstructions: "private instructions",
  orderItems: [
    { status: "found", selectedQuantityValue: 2, currentItem: product() },
    { status: "replaced", selectedQuantityValue: 1, currentItem: product("Test plums", "412"), item: original },
    { status: "refunded", selectedQuantityValue: 1, currentItem: null, item: original },
  ],
};

const receiptItems = [
  { label: "Test plums (8 oz)", price: "$5.00" },
  { label: "Test apples", price: "$6.50" },
];

test("reads full line prices, original product names, refunds and changed weights", () => {
  const receipt = parseDeliveredOrder(order, receiptItems);
  assert.deepEqual(receipt, {
    store: "Test Grocer",
    order_id: "test-order",
    delivered_at: "2026-01-02T12:00:00.000Z",
    lines: [
      { store_product_id: "410", name: "Test apples", size: "2 lb", quantity: 2, unit_price: 3.25, final_price: 6.5, substitution: null, refunded: false, weight_adjusted: { from: 3, to: 2 } },
      { store_product_id: "412", name: "Test plums", size: "8 oz", quantity: 1, unit_price: 6.5, final_price: 5, substitution: { for_name: "Test pears" }, refunded: false, weight_adjusted: { from: 3, to: 2 } },
      { store_product_id: "411", name: "Test pears", size: "2 lb", quantity: 1, unit_price: 6.5, final_price: 0, substitution: null, refunded: true, weight_adjusted: null },
    ],
  });
});

test("rejects undelivered, empty, and incomplete order data", () => {
  assert.throws(() => parseDeliveredOrder({ ...order, workflowState: "canceled" }, []), /Missing delivered order details/);
  assert.throws(() => parseDeliveredOrder({ ...order, orderItems: [] }, []), /Missing delivered order details/);
  assert.throws(() => parseDeliveredOrder({
    ...order,
    orderItems: [{ status: "found", selectedQuantityValue: 1, currentItem: { name: "Test apples" } }],
  }, []), /Incomplete delivered order line 1/);
  assert.throws(() => parseDeliveredOrder(order, []), /Could not match receipt line 1/);
});
