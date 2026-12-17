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
  return interchangeable(pool);
}

// A charged line takes charged rows and a $0.00 line takes $0.00 rows whenever both kinds exist.
function preferPriceKind(rows: ReceiptItem[], orderPrice: number | undefined) {
  const wanted = rows.filter(item => (amount(item.price) === 0) === (orderPrice === 0));
  return wanted.length > 0 ? wanted : rows;
}

function interchangeable(rows: ReceiptItem[]) {
  const [first] = rows;
  return first && rows.every(item => item.label === first.label && item.price === first.price) ? first : undefined;
}

export function parseDeliveredOrder(order: OrderDelivery, receiptItems: ReceiptItem[]) {
  if (order.workflowState !== "delivered" || !order.retailer?.name ||
      !order.legacyOrderUuid || !Number.isFinite(Date.parse(order.deliveredAt)) ||
      !Array.isArray(order.orderItems) || order.orderItems.length === 0) {
    throw new Error("Missing delivered order details");
  }

  const parsed = order.orderItems.map((row, index) => {
    // toRefund is a line Instacart did not charge and will refund, so it reads like a refunded line.
    const refunded = row.status === "refunded" || row.status === "toRefund";
    const replaced = row.status === "replaced";
    const product = refunded ? row.item : row.currentItem;
    const productId = product?.basketProduct?.item?.productId;
    const view = product?.viewSection;
    const quantity = row.selectedQuantityValue;
    const orderPrice = amount(view?.customerPriceString);
    if (!["found", "replaced", "refunded", "toRefund"].includes(row.status) ||
        !product?.name || !productId || !Number.isFinite(quantity) || quantity <= 0 ||
        (!refunded && orderPrice === undefined) || (replaced && !row.item?.name)) {
      throw new Error(`Incomplete delivered order line ${index + 1}`);
    }
    return {
      index, refunded, replaced, productId, view, quantity, orderPrice,
      name: product.name,
      forName: replaced ? row.item!.name : undefined,
      knownSize: view?.displaySizeWithUnitString || view?.displaySizeString,
      receipt: undefined as ReceiptItem | undefined,
    };
  });

  const productNames = new Set(parsed.map(line => line.name));
  const unusedReceiptItems = receiptItems.slice();
  const claim = (line: typeof parsed[number], item: ReceiptItem) => {
    line.receipt = item;
    unusedReceiptItems.splice(unusedReceiptItems.indexOf(item), 1);
  };
  // A label that is another product's exact name belongs to that product, not to a shorter prefix.
  const candidatesFor = (line: typeof parsed[number]) => unusedReceiptItems.filter(item => {
    const size = receiptSize(item.label, line.name);
    return size === null || (size !== undefined && !productNames.has(item.label));
  });
  const delivered = parsed.filter(line => !line.refunded);

  // Rows labeled with a line's own size go to that line before any price comparison.
  for (const line of delivered) {
    if (line.knownSize === undefined) continue;
    const sized = candidatesFor(line).filter(item => receiptSize(item.label, line.name) === line.knownSize &&
      (amount(item.price) === 0) === (line.orderPrice === 0));
    const pick = interchangeable(sized);
    if (pick) claim(line, pick);
  }
  // Repeat so a line whose match is clear frees the remaining rows for an ambiguous one.
  for (let progress = true; progress;) {
    progress = false;
    for (const line of delivered.filter(entry => !entry.receipt)) {
      const pick = pickReceiptItem(preferPriceKind(candidatesFor(line), line.orderPrice), line.name, line.knownSize, line.orderPrice);
      if (pick) {
        claim(line, pick);
        progress = true;
      }
    }
  }
  const unmatched = delivered.find(line => !line.receipt || amount(line.receipt.price) === undefined);
  if (unmatched) throw new Error(`Could not match receipt line ${unmatched.index + 1}`);

  // A refunded line takes only $0.00 rows of its own size; an unclear one keeps its order-detail size.
  for (let progress = true; progress;) {
    progress = false;
    for (const line of parsed.filter(entry => entry.refunded && !entry.receipt)) {
      const zeroRows = candidatesFor(line).filter(item => amount(item.price) === 0 &&
        (line.knownSize === undefined || [null, line.knownSize].includes(receiptSize(item.label, line.name) ?? null)));
      const pick = pickReceiptItem(zeroRows, line.name, line.knownSize, 0);
      if (pick) {
        claim(line, pick);
        progress = true;
      }
    }
  }

  if (unusedReceiptItems.some(item => amount(item.price) !== 0)) {
    throw new Error("Could not match all charged receipt lines");
  }

  const lines = parsed.map(line => {
    const unitPrice = amount(line.view?.priceDescriptionString?.match(/^\$[\d,]+\.\d{2}/)?.[0]);
    const from = pounds(line.view?.orderedQuantityDisplaySizeString);
    const to = pounds(line.view?.displaySizeString);
    return {
      store_product_id: line.productId,
      name: line.name,
      size: (line.receipt && receiptSize(line.receipt.label, line.name)) || line.knownSize || null,
      quantity: line.quantity,
      unit_price: unitPrice ?? (line.orderPrice === undefined ? null : Number((line.orderPrice / line.quantity).toFixed(2))),
      final_price: line.refunded ? 0 : amount(line.receipt!.price)!,
      substitution: line.forName ? { for_name: line.forName } : null,
      refunded: line.refunded,
      weight_adjusted: !line.refunded && from !== undefined && to !== undefined && from !== to ? { from, to } : null,
    };
  });

  return {
    store: order.retailer.name,
    order_id: order.legacyOrderUuid,
    delivered_at: new Date(order.deliveredAt).toISOString(),
    lines,
  };
}

/** A substitution's receipt block lists the wanted item first and the delivered one second; the delivered row names the line. */
export function receiptItemsFrom(rows: { label?: string; deliveredLabel?: string; price?: string }[]): ReceiptItem[] {
  return rows.flatMap(row => {
    const label = row.deliveredLabel || row.label;
    return label && row.price ? [{ label, price: row.price }] : [];
  });
}

/** How long an offset past the counted links may take to render before it counts as end of history. */
const LATE_LINK_MS = 5000;

/** An offset past the listed orders is its own result, so callers never confuse it with a failed read. */
export function endOfHistory(offset: number, listed: number) {
  return { end_of_history: true as const, offset, orders_listed: listed };
}

export async function readDeliveredOrder(page: Page, baseUrl: string, offset: number) {
  try {
    await page.goto(`${baseUrl}/store/account/orders`, { waitUntil: "domcontentloaded" });
    const details = page.getByText("View order detail", { exact: true });
    await details.first().waitFor({ timeout: 20000 });
    const listed = await details.count();
    if (listed === 0) throw new Error("No listed orders after the first link appeared");
    const detail = details.nth(offset);
    if (offset >= listed) {
      // count() does not wait, so a list still rendering could look short; give the link time, then recount.
      try { await detail.waitFor({ timeout: LATE_LINK_MS }); }
      catch (error) {
        if (!(error instanceof Error && error.name === "TimeoutError")) throw error;
        const recounted = await details.count();
        if (recounted > 0 && offset >= recounted) return endOfHistory(offset, recounted);
        throw error;
      }
    }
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
      const rawItems = await rows.evaluateAll(items => items.flatMap(item => {
        if (!(item instanceof HTMLElement)) return [];
        const firstLine = (element: Element | null) => element instanceof HTMLElement ? element.innerText.trim().split("\n")[0]?.trim() : undefined;
        return [{
          label: firstLine(item),
          deliveredLabel: firstLine(item.querySelector(".item-row.item-delivered")),
          price: item.querySelector(".total:not(.strike)")?.textContent?.trim(),
        }];
      }));
      return parseDeliveredOrder(delivery, receiptItemsFrom(rawItems));
    } finally {
      await receiptPage.close();
    }
  } catch (error) {
    if (error instanceof Error &&
        /^(Missing delivered order details|Incomplete delivered order line \d+|Could not match receipt line \d+|Could not match all charged receipt lines|Could not read delivered order receipt)$/.test(error.message)) throw error;
    throw new Error("Could not read delivered order details");
  }
}
