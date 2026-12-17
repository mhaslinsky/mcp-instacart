import assert from "node:assert/strict";
import test from "node:test";
import { parseDeliveredOrder, readDeliveredOrder, receiptItemsFrom } from "../dist/delivered.js";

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
    orderItems: [{ status: "found", selectedQuantityValue: 1, currentItem: { name: "Test apples", basketProduct: { item: { productId: "410" } } } }],
  }, []), /Incomplete delivered order line 1/);
  assert.throws(() => parseDeliveredOrder(order, []), /Could not match receipt line 1/);
});

const line = (name: string, productId: string, price: string, size?: string) => ({
  name,
  basketProduct: { item: { productId } },
  viewSection: { customerPriceString: price, displaySizeString: size },
});
const orderWith = (orderItems: unknown[]) => ({ ...order, orderItems });

test("refunded lines leave charged receipt rows to the delivered line with the same name", () => {
  const receipt = parseDeliveredOrder(orderWith([
    { status: "refunded", selectedQuantityValue: 1, item: line("Test kiwis", "420", "$3.00") },
    { status: "found", selectedQuantityValue: 1, currentItem: line("Test kiwis", "420", "$3.00") },
  ]), [{ label: "Test kiwis", price: "$2.75" }]);
  assert.deepEqual(receipt.lines.map(entry => [entry.refunded, entry.final_price]), [[true, 0], [false, 2.75]]);
});

test("rejects a charged receipt row that only a refunded line could claim", () => {
  assert.throws(() => parseDeliveredOrder(orderWith([
    { status: "refunded", selectedQuantityValue: 1, item: line("Test kiwis", "420", "$3.00") },
  ]), [{ label: "Test kiwis", price: "$3.00" }]), /Could not match all charged receipt lines/);
});

test("matches same-name lines by size, then by price, and ignores longer names", () => {
  const receipt = parseDeliveredOrder(orderWith([
    { status: "found", selectedQuantityValue: 1, currentItem: line("Test milk", "430", "$4.00", "64 oz") },
    { status: "found", selectedQuantityValue: 1, currentItem: line("Test milk", "431", "$2.00", "16 oz") },
    { status: "found", selectedQuantityValue: 1, currentItem: line("Test bread", "432", "$5.00") },
    { status: "found", selectedQuantityValue: 1, currentItem: line("Test bread", "433", "$3.00") },
    { status: "found", selectedQuantityValue: 1, currentItem: line("Test bread (Rye)", "434", "$6.00") },
  ]), [
    { label: "Test milk (16 oz)", price: "$1.80" },
    { label: "Test milk (64 oz)", price: "$3.90" },
    { label: "Test bread (Rye) (24 oz)", price: "$6.00" },
    { label: "Test bread", price: "$3.00" },
    { label: "Test bread", price: "$5.00" },
  ]);
  assert.deepEqual(receipt.lines.map(entry => [entry.store_product_id, entry.size, entry.final_price]), [
    ["430", "64 oz", 3.9],
    ["431", "16 oz", 1.8],
    ["432", null, 5],
    ["433", null, 3],
    ["434", "24 oz", 6],
  ]);
});

test("rejects same-name lines that no size or price can tell apart", () => {
  assert.throws(() => parseDeliveredOrder(orderWith([
    { status: "found", selectedQuantityValue: 1, currentItem: line("Test bread", "432", "$5.00") },
    { status: "found", selectedQuantityValue: 1, currentItem: line("Test bread", "433", "$5.00") },
  ]), [{ label: "Test bread", price: "$4.00" }, { label: "Test bread", price: "$4.50" }]), /Could not match receipt line 1/);
});

test("gives sized rows to the line with that size before comparing prices", () => {
  const receipt = parseDeliveredOrder(orderWith([
    { status: "found", selectedQuantityValue: 1, currentItem: line("Test milk", "440", "$4.00") },
    { status: "found", selectedQuantityValue: 1, currentItem: line("Test milk", "441", "$4.00", "64 oz") },
  ]), [{ label: "Test milk", price: "$3.50" }, { label: "Test milk (64 oz)", price: "$4.00" }]);
  assert.deepEqual(receipt.lines.map(entry => [entry.store_product_id, entry.final_price]), [["440", 3.5], ["441", 4]]);
});

test("keeps a bare label for the product with that exact name", () => {
  const receipt = parseDeliveredOrder(orderWith([
    { status: "found", selectedQuantityValue: 1, currentItem: line("Test bread", "450", "$5.00") },
    { status: "found", selectedQuantityValue: 1, currentItem: line("Test bread (Rye)", "451", "$5.00") },
  ]), [{ label: "Test bread (Rye)", price: "$5.00" }, { label: "Test bread", price: "$4.80" }]);
  assert.deepEqual(receipt.lines.map(entry => [entry.store_product_id, entry.final_price]), [["450", 4.8], ["451", 5]]);
});

test("resolves a same-name line once the other line takes its clear match", () => {
  const receipt = parseDeliveredOrder(orderWith([
    { status: "found", selectedQuantityValue: 1, currentItem: line("Test bread", "460", "$5.00") },
    { status: "found", selectedQuantityValue: 1, currentItem: line("Test bread", "461", "$3.00") },
  ]), [{ label: "Test bread", price: "$4.80" }, { label: "Test bread", price: "$3.00" }]);
  assert.deepEqual(receipt.lines.map(entry => [entry.store_product_id, entry.final_price]), [["460", 4.8], ["461", 3]]);
});

test("matches $0.00 rows by size for refunded and free lines", () => {
  const receipt = parseDeliveredOrder(orderWith([
    { status: "refunded", selectedQuantityValue: 1, item: line("Test milk", "470", "$2.00", "16 oz") },
    { status: "refunded", selectedQuantityValue: 1, item: line("Test milk", "471", "$5.00", "64 oz") },
    { status: "found", selectedQuantityValue: 1, currentItem: line("Test cocoa", "472", "$0.00", "8 oz") },
    { status: "found", selectedQuantityValue: 1, currentItem: line("Test cocoa", "473", "$5.00", "32 oz") },
  ]), [
    { label: "Test milk (64 oz)", price: "$0.00" },
    { label: "Test milk (16 oz)", price: "$0.00" },
    { label: "Test cocoa", price: "$5.00" },
    { label: "Test cocoa", price: "$0.00" },
  ]);
  assert.deepEqual(receipt.lines.map(entry => [entry.store_product_id, entry.size, entry.final_price]), [
    ["470", "16 oz", 0], ["471", "64 oz", 0], ["472", "8 oz", 0], ["473", "32 oz", 5],
  ]);
});

test("a charged line takes the charged row when a same-name $0.00 row is also listed", () => {
  const receipt = parseDeliveredOrder(orderWith([
    { status: "refunded", selectedQuantityValue: 1, item: line("Test kiwis", "480", "$3.00") },
    { status: "found", selectedQuantityValue: 1, currentItem: line("Test kiwis", "480", "$3.00") },
  ]), [{ label: "Test kiwis", price: "$0.00" }, { label: "Test kiwis", price: "$2.75" }]);
  assert.deepEqual(receipt.lines.map(entry => [entry.refunded, entry.final_price]), [[true, 0], [false, 2.75]]);
});

test("a charged sized line skips a $0.00 row of its size", () => {
  const receipt = parseDeliveredOrder(orderWith([
    { status: "found", selectedQuantityValue: 1, currentItem: line("Test milk", "490", "$4.00", "16 oz") },
    { status: "refunded", selectedQuantityValue: 1, item: line("Test milk", "491", "$4.00", "16 oz") },
  ]), [{ label: "Test milk (16 oz)", price: "$0.00" }, { label: "Test milk", price: "$3.80" }]);
  assert.deepEqual(receipt.lines.map(entry => [entry.refunded, entry.final_price]), [[false, 3.8], [true, 0]]);
});

test("refunded lines match in any order and keep their own size when unclear", () => {
  const rows = [{ label: "Test milk (16 oz)", price: "$0.00" }, { label: "Test milk (64 oz)", price: "$0.00" }];
  const unsized = { status: "refunded", selectedQuantityValue: 1, item: line("Test milk", "500", "$2.00") };
  const sized = { status: "refunded", selectedQuantityValue: 1, item: line("Test milk", "501", "$2.00", "16 oz") };
  const other = { status: "refunded", selectedQuantityValue: 1, item: line("Test milk", "502", "$5.00", "32 oz") };
  for (const items of [[unsized, sized], [sized, unsized]]) {
    const sizes = parseDeliveredOrder(orderWith(items), rows).lines.map(entry => [entry.store_product_id, entry.size]);
    assert.deepEqual(sizes.sort(), [["500", "64 oz"], ["501", "16 oz"]]);
  }
  assert.equal(parseDeliveredOrder(orderWith([other]), rows).lines[0].size, "32 oz");
});

test("a toRefund line reads as refunded, and a substitution's block is named by its delivered row", () => {
  const receipt = parseDeliveredOrder(orderWith([
    { status: "replaced", selectedQuantityValue: 1, currentItem: line("Test lemons", "441", "$3.10"), item: line("Test limes", "440", "$3.50") },
    { status: "toRefund", selectedQuantityValue: 1, currentItem: line("Test dates", "431", "$6.00"), item: line("Test dates", "431", "$6.00") },
  ]), receiptItemsFrom([{ label: "Test limes", deliveredLabel: "Test lemons (2 ct)", price: "$3.10" }, { label: "Test blank" }]));
  assert.deepEqual(receipt.lines.map(entry => [entry.name, entry.size, entry.refunded, entry.final_price]), [["Test lemons", "2 ct", false, 3.1], ["Test dates", null, true, 0]]);
});

// A fake orders page: `counts` are successive link counts, and a missing nth link times out like patchright.
function ordersPage({ counts, lateLink = false, failRead = false }: { counts: number[]; lateLink?: boolean; failRead?: boolean }) {
  const clicked: number[] = [];
  const timeout = () => Promise.reject(Object.assign(new Error("timed out"), { name: "TimeoutError" }));
  const details = { first: () => ({ waitFor: async () => {} }), count: async () => counts.shift() ?? 0, nth: (index: number) => ({ waitFor: () => lateLink ? Promise.resolve() : timeout(), click: async () => { clicked.push(index); } }) };
  const delivery = { ...orderWith([{ status: "found", selectedQuantityValue: 1, currentItem: line("Test apples", "410", "$6.50") }]), receiptUrl: "/orders/test/receipt" };
  const response = { ok: () => true, url: () => "https://example.test/graphql", json: async () => ({ data: { orderDelivery: delivery } }) };
  const rows = { first: () => ({ waitFor: async () => {} }), evaluateAll: async () => [{ label: "Test apples", price: "$6.50" }] };
  const receiptPage = { goto: async () => {}, locator: () => ({ filter: () => rows }), close: async () => {} };
  const page = { goto: async () => {}, getByText: () => details, context: () => ({ newPage: async () => receiptPage }),
    waitForResponse: async (match: (reply: typeof response) => Promise<boolean>) => { if (failRead || !(await match(response))) throw new Error("no response"); return response; } };
  return { page: page as never, clicked };
}
const read = (fake: ReturnType<typeof ordersPage>, offset: number) => readDeliveredOrder(fake.page, "https://example.test", offset);

test("end of history is answered only after the offset's link fails to appear and a recount agrees", async () => {
  const late = ordersPage({ counts: [1, 2], lateLink: true });
  assert.equal(((await read(late, 1)) as { order_id?: string }).order_id, "test-order");
  assert.deepEqual(late.clicked, [1]);
  const short = ordersPage({ counts: [2, 2] });
  assert.deepEqual(await read(short, 2), { end_of_history: true, offset: 2, orders_listed: 2 });
  assert.deepEqual(short.clicked, []);
  await assert.rejects(read(ordersPage({ counts: [0] }), 0), /Could not read delivered order details/);
});

test("a failed read at an in-range offset stays a failure", async () => {
  await assert.rejects(read(ordersPage({ counts: [2], failRead: true }), 1), /Could not read delivered order details/);
});
