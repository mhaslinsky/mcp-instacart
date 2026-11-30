import type { Page } from "patchright";

interface OrderProduct {
  name: string;
  basketProduct?: { item?: { productId?: string } };
  viewSection?: {
    customerPriceString?: string;
    priceDescriptionString?: string;
    displaySizeString?: string;
    displaySizeWithUnitString?: string;
    orderedQuantityDisplaySizeString?: string;
  };
}

interface OrderItem {
  status: string;
  selectedQuantityValue: number;
  currentItem?: OrderProduct | null;
  item?: OrderProduct | null;
}

interface OrderDelivery {
  workflowState: string;
  deliveredAt: string;
  receiptUrl?: string;
  legacyOrderUuid?: string;
  retailer?: { name?: string };
  orderItems: OrderItem[];
}

function amount(text?: string) {
  const match = text?.match(/^\s*\$([\d,]+\.\d{2})\s*$/);
  return match ? Number(match[1].replaceAll(",", "")) : undefined;
}

function pounds(text?: string) {
  const match = text?.match(/^(\d+(?:\.\d+)?)\s+lb$/i);
  return match ? Number(match[1]) : undefined;
}

interface ReceiptItem {
  label: string;
  price: string;
}

// null: the label is the bare name; undefined: the label belongs to another product.
function receiptSize(label: string, name: string) {
  if (label === name) return null;
  if (!label.startsWith(`${name} (`)) return undefined;
  return label.slice(name.length).trim().match(/^\(([^()]+)\)$/)?.[1];
}

// Narrow by size, then by price; any tie left must be interchangeable rows.
function pickReceiptItem(candidates: ReceiptItem[], name: string, knownSize: string | undefined, orderPrice: number | undefined) {
  let pool = candidates;
  const narrowings = [
    (item: ReceiptItem) => knownSize !== undefined && receiptSize(item.label, name) === knownSize,
    (item: ReceiptItem) => amount(item.price) === orderPrice,
  ];
  for (const keep of narrowings) {
    if (pool.length <= 1) break;
    const narrowed = pool.filter(keep);
    if (narrowed.length > 0) pool = narrowed;
  }
  const [first] = pool;
  return first && pool.every(item => item.label === first.label && item.price === first.price) ? first : undefined;
}

export function parseDeliveredOrder(order: OrderDelivery, receiptItems: ReceiptItem[]) {
  if (order.workflowState !== "delivered" || !order.retailer?.name ||
      !order.legacyOrderUuid || !Number.isFinite(Date.parse(order.deliveredAt)) ||
      !Array.isArray(order.orderItems) || order.orderItems.length === 0) {
    throw new Error("Missing delivered order details");
  }

  const unusedReceiptItems = receiptItems.slice();
  const lines = order.orderItems.map((row, index) => {
    const refunded = row.status === "refunded";
    const replaced = row.status === "replaced";
    const product = refunded ? row.item : row.currentItem;
    const productId = product?.basketProduct?.item?.productId;
    const view = product?.viewSection;
    const quantity = row.selectedQuantityValue;
    const orderPrice = amount(view?.customerPriceString);
    if (!["found", "replaced", "refunded"].includes(row.status) ||
        !product?.name || !productId || !Number.isFinite(quantity) || quantity <= 0 ||
        (!refunded && orderPrice === undefined) || (replaced && !row.item?.name)) {
      throw new Error(`Incomplete delivered order line ${index + 1}`);
    }

    const knownSize = view?.displaySizeWithUnitString || view?.displaySizeString;
    const candidates = unusedReceiptItems.filter(item => receiptSize(item.label, product.name) !== undefined);
    const zeroRows = candidates.filter(item => amount(item.price) === 0);
    const chargedRows = candidates.filter(item => amount(item.price) !== 0);
    // A refunded line never takes a charged row, so the unmatched-charge check still sees it.
    const receipt = refunded
      ? zeroRows[0]
      : pickReceiptItem(chargedRows.length > 0 ? chargedRows : zeroRows, product.name, knownSize, orderPrice);
    const receiptPrice = amount(receipt?.price);
    if (!refunded && receiptPrice === undefined) {
      throw new Error(`Could not match receipt line ${index + 1}`);
    }
    if (receipt) unusedReceiptItems.splice(unusedReceiptItems.indexOf(receipt), 1);

    const size = (receipt && receiptSize(receipt.label, product.name)) || knownSize || null;
    const unitPrice = amount(view?.priceDescriptionString?.match(/^\$[\d,]+\.\d{2}/)?.[0]);

    const from = pounds(view?.orderedQuantityDisplaySizeString);
    const to = pounds(view?.displaySizeString);
    return {
      store_product_id: productId,
      name: product.name,
      size,
      quantity,
      unit_price: unitPrice ?? (orderPrice === undefined ? null : Number((orderPrice / quantity).toFixed(2))),
      final_price: refunded ? 0 : receiptPrice!,
      substitution: replaced ? { for_name: row.item!.name } : null,
      refunded,
      weight_adjusted: !refunded && from !== undefined && to !== undefined && from !== to ? { from, to } : null,
    };
  });

  if (unusedReceiptItems.some(item => amount(item.price) !== 0)) {
    throw new Error("Could not match all charged receipt lines");
  }

  return {
    store: order.retailer.name,
    order_id: order.legacyOrderUuid,
    delivered_at: new Date(order.deliveredAt).toISOString(),
    lines,
  };
}

export async function readDeliveredOrder(page: Page, baseUrl: string, offset: number) {
  try {
    await page.goto(`${baseUrl}/store/account/orders`, { waitUntil: "domcontentloaded" });
    const detail = page.getByText("View order detail", { exact: true }).nth(offset);
    await detail.waitFor({ timeout: 20000 });
    let delivery: OrderDelivery | undefined;
    const response = page.waitForResponse(async response => {
      if (!response.ok() || new URL(response.url()).origin !== baseUrl ||
          !new URL(response.url()).pathname.includes("graphql")) return false;
      try {
        const order = (await response.json()).data?.orderDelivery as OrderDelivery | undefined;
        if (!order?.workflowState || !order.receiptUrl || !order.legacyOrderUuid || !Array.isArray(order.orderItems)) return false;
        if (!order.orderItems.every(row => row.item?.basketProduct || row.currentItem?.basketProduct)) return false;
        delivery = order;
        return true;
      } catch {
        return false;
      }
    }, { timeout: 20000 });
    await Promise.all([response, detail.click({ timeout: 20000 })]);
    if (!delivery?.receiptUrl) throw new Error("Missing delivered order details");
    const receiptUrl = new URL(delivery.receiptUrl, baseUrl);
    if (receiptUrl.origin !== baseUrl || !/^\/orders\/[^/]+\/receipt$/.test(receiptUrl.pathname)) {
      throw new Error("Could not read delivered order receipt");
    }
    receiptUrl.searchParams.set("full", "true");
    const receiptPage = await page.context().newPage();
    try {
      await receiptPage.goto(receiptUrl.href, { waitUntil: "domcontentloaded" });
      const rows = receiptPage.locator("td.order-item .item-block").filter({
        has: receiptPage.locator(".total:not(.strike)"),
      });
      await rows.first().waitFor({ timeout: 15000 });
      const receiptItems = await rows.evaluateAll(items => items.flatMap(item => {
        if (!(item instanceof HTMLElement)) return [];
        const label = item.innerText.trim().split("\n")[0]?.trim();
        const price = item.querySelector(".total:not(.strike)")?.textContent?.trim();
        return label && price ? [{ label, price }] : [];
      }));
      return parseDeliveredOrder(delivery, receiptItems);
    } finally {
      await receiptPage.close();
    }
  } catch (error) {
    if (error instanceof Error &&
        /^(Missing delivered order details|Incomplete delivered order line \d+|Could not match receipt line \d+|Could not match all charged receipt lines|Could not read delivered order receipt)$/.test(error.message)) throw error;
    throw new Error("Could not read delivered order details");
  }
}
