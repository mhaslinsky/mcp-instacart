import type { Locator, Page } from "patchright";
import type { CartSummary, ProductResult } from "./browser.js";

const ADD = 'button[aria-label^="Add 1 "]:visible, button[aria-label^="Add 1,"]:visible';
const CART = 'button[aria-label^="View Cart"]';

function storePath(slug: string) {
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(slug)) throw new Error("Invalid store slug");
  return `/store/${slug}`;
}

export async function openSearch(page: Page, base: string, query: string, slug?: string) {
  const path = slug ? `${storePath(slug)}/s?k=${encodeURIComponent(query)}` : `/store/search/${encodeURIComponent(query)}`;
  await page.goto(base + path, { waitUntil: "domcontentloaded" });
}

export async function searchCards(page: Page, max: number, slug?: string): Promise<ProductResult[]> {
  const buttons = page.locator(ADD);
  await buttons.first().or(page.getByText(/^(No results|No items found)/i).first()).first().waitFor({ timeout: 12000 });
  return buttons.evaluateAll((elements, { max, slug }) => {
    const products = new Map<string, ProductResult>();
    for (const button of elements) {
      if (products.size >= max) break;
      const label = button.getAttribute("aria-label") || "";
      const name = label.match(/^Add 1 [a-z]+ (.+)$/i)?.[1] || label.match(/^Add 1, (.+?)(?:, \$|$)/)?.[1];
      const card = button.closest("li, article, [aria-label*='product card']");
      if (!name || !(card instanceof HTMLElement)) continue;
      const link = card.querySelector<HTMLAnchorElement>('a[href*="/products/"]');
      const productId = link?.pathname.match(/\/products\/(\d+)/)?.[1];
      const storeSlug = (link && new URL(link.href).searchParams.get("retailerSlug")) || slug;
      const description = card.innerText;
      const key = `${storeSlug ?? ""}:${productId ?? name}`;
      products.set(key, {
        name,
        price: description.match(/Current price:\s*(\$[\d,.]+)/i)?.[1] ?? description.match(/\$\d+\.\d{2}/)?.[0] ?? "",
        pricePerUnit: description.match(/\$\d+\.\d{2}\s*\/\s*(?:lb|oz|ct|each|ea)\b/i)?.[0],
        quantity: description.match(/\b\d+(?:\.\d+)?\s*(?:fl oz|oz|lb|ct|gal|pt|qt)\b/i)?.[0],
        imageUrl: card.querySelector("img")?.src,
        productId,
        storeSlug,
        storeName: storeSlug?.replace(/(^|-)([a-z])/g, (_, prefix: string, letter: string) => (prefix ? " " : "") + letter.toUpperCase()),
        inStock: true,
      });
    }
    return [...products.values()];
  }, { max, slug });
}

function literal(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function addSearchItem(page: Page, base: string, name: string, quantity: number, slug?: string) {
  const add = page.getByRole("button", { name: new RegExp(`^Add 1(?: [a-z]+ |, )${literal(name)}(?:, \\$.*)?$`, "i") }).first();
  const cart = page.locator(CART).first();
  const baseline = countFromLabel(await cart.getAttribute("aria-label"));
  if (baseline === undefined) throw new Error("Could not read cart count before adding");
  if (quantity > 1 && !slug) throw new Error("Could not resolve a store for multiple units");
  await add.click({ timeout: 12000 });
  await waitForCartCount(page, baseline + 1);
  if (quantity > 1 && slug) {
    const dialog = await openCart(page, base, slug);
    const increment = dialog.getByRole("button", { name: `Increment quantity of ${name}`, exact: true });
    for (let added = 2; added <= quantity; added++) {
      await increment.click({ timeout: 10000 });
      await waitForCartCount(page, baseline + added);
    }
  }
  return baseline + quantity;
}

function countFromLabel(label: string | null) {
  const count = label?.match(/Items in cart:\s*(\d+)/i)?.[1];
  return count === undefined ? undefined : Number(count);
}

async function waitForCartCount(page: Page, count: number) {
  await page.locator(`button[aria-label^="View Cart. Items in cart: ${count},"]`)
    .first().waitFor({ state: "attached", timeout: 10000 });
}

export function currentStoreSlug(page: Page, base: string) {
  const current = new URL(page.url());
  return current.origin === base ? current.pathname.match(/^\/store\/([a-z0-9-]+)\/(?:s|storefront)$/i)?.[1] : undefined;
}

export async function openCart(page: Page, base: string, slug: string) {
  if (currentStoreSlug(page, base) !== slug || !new URL(page.url()).pathname.endsWith("/s")) {
    await page.goto(`${base}${storePath(slug)}/s?k=`, { waitUntil: "domcontentloaded" });
  }
  const dialog = page.locator("#cart_dialog").and(page.getByRole("dialog"));
  if (!(await dialog.isVisible())) await page.locator(CART).first().click({ timeout: 15000 });
  await dialog.waitFor({ timeout: 15000 });
  return dialog;
}

export async function readCart(dialog: Locator): Promise<CartSummary> {
  const readiness = await dialog.page().waitForFunction(() => {
    const panel = document.getElementById("cart_dialog");
    if (!panel) return false;
    if (panel.querySelector('[data-testid="flat-item-list"] button[aria-label^="Increment quantity of "]')) return "items";
    return [...panel.querySelectorAll("h2")].some(heading =>
      heading.getClientRects().length > 0 && /cart\s+is\s+empty|nothing in your cart/i.test(heading.innerText)) ? "empty" : false;
  }, undefined, { timeout: 15000 });
  const state = await readiness.jsonValue();
  await readiness.dispose();
  if (state === "empty") return { items: [], itemCount: 0, subtotal: "$0.00", total: "$0.00" };
  const rows = await dialog.locator('[data-testid="flat-item-list"] button[aria-label^="Increment quantity of "]')
    .evaluateAll(buttons => buttons.map(button => {
      let row = button.parentElement;
      while (row && !row.querySelector("h3") && row.getAttribute("data-testid") !== "flat-item-list") row = row.parentElement;
      if (!row?.querySelector("h3") || row.querySelectorAll('button[aria-label^="Increment quantity of "]').length !== 1) {
        throw new Error("Could not identify cart item row");
      }
      return {
        label: button.getAttribute("aria-label") ?? "",
        text: row.innerText,
        href: row.querySelector("a[href*='/products/']")?.getAttribute("href"),
      };
    }));
  const items = rows.map(parseCartRow);
  if (items.length === 0) throw new Error("Could not read cart");
  const text = await dialog.innerText();
  const calculatedSubtotal = items.reduce((cents, item) => cents + Math.round(Number(item.price.slice(1).replaceAll(",", "")) * 100), 0);
  const subtotal = text.match(/(?:Estimated )?Subtotal\s*(\$[\d,]+\.\d{2})/i)?.[1] ?? `$${(calculatedSubtotal / 100).toFixed(2)}`;
  const total = text.match(/(?:^|\n)(?:Estimated )?Total\s*(\$[\d,]+\.\d{2})/i)?.[1];
  const itemCount = items.reduce((count, item) => count + item.quantity, 0);
  return { items, itemCount, subtotal, total: total ?? subtotal };
}

export function parseCartRow(row: { label: string; text: string; href?: string | null }) {
  const name = row.label.match(/^Increment quantity of (.+)$/)?.[1]?.trim();
  const lines = row.text.split("\n").map(line => line.trim());
  // The stepper's quantity follows any standalone package size line in the row.
  const quantityLine = lines.filter(line => /^\d+(?:\.\d+)?\s+(?:ct|lb|oz)$/i.test(line)).at(-1);
  const quantity = Number(quantityLine?.match(/^[\d.]+/)?.[0]);
  const price = lines.find(line => /^\$[\d,]+\.\d{2}$/.test(line));
  if (!name || !Number.isFinite(quantity) || quantity <= 0 || !price) throw new Error("Could not read cart item");
  const productId = row.href?.match(/\/products\/(\d+)/)?.[1];
  return { name, quantity, price, productId };
}

export async function removeCartItem(dialog: Locator, name: string) {
  const before = await readCart(dialog);
  const matches = before.items.filter(item => item.name === name);
  if (matches.length !== 1) throw new Error("Could not identify a single cart item to remove");
  const item = matches[0];
  const remove = dialog.getByRole("button", { name: `Remove ${name}`, exact: true });
  const decrement = dialog.getByRole("button", { name: `Decrement quantity of ${name}`, exact: true });
  const increment = dialog.getByRole("button", { name: `Increment quantity of ${name}`, exact: true });
  for (let remaining = Math.ceil(item.quantity); remaining > 0; remaining--) {
    if (await remove.isVisible()) {
      await remove.click({ timeout: 10000 });
      await increment.waitFor({ state: "hidden", timeout: 10000 });
      return;
    }
    const count = countFromLabel(await dialog.page().locator(CART).first().getAttribute("aria-label"));
    if (count === undefined || count < 1) throw new Error("Could not read cart count before removing");
    await decrement.click({ timeout: 10000 });
    await waitForCartCount(dialog.page(), count - 1);
  }
  await increment.waitFor({ state: "hidden", timeout: 10000 });
}
