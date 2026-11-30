/**
 * Strider Labs - Instacart Browser Automation
 *
 * Playwright-based browser automation for Instacart operations.
 */

import * as fs from "fs";
import { chromium, BrowserContext, Page } from "patchright";
import {
  saveCookies,
  saveSessionInfo,
  loadSessionInfo,
  loadEnvVarAuth,
  BROWSER_PROFILE_DIR,
  type SessionInfo,
} from "./auth.js";

import { readDeliveredOrder } from "./delivered.js";
import { addSearchItem, currentStoreSlug, openCart, openSearch, readCart, removeCartItem, searchCards } from "./storefront.js";

const INSTACART_BASE_URL = "https://www.instacart.com";
const DEFAULT_TIMEOUT = 60000;

// Singleton persistent-context instance
let context: BrowserContext | null = null;
let page: Page | null = null;

export interface ProductResult {
  name: string;
  price: string;
  pricePerUnit?: string;
  quantity?: string;
  imageUrl?: string;
  productId?: string;
  storeName?: string;
  storeSlug?: string;
  inStock: boolean;
}

export interface StoreResult {
  name: string;
  slug?: string;
  deliveryFee?: string;
  eta?: string;
}

export interface PriceComparisonResult {
  stores: StoreResult[];
  products: ProductResult[];
  note?: string;
}

export interface CartItem {
  name: string;
  quantity: number;
  price: string;
  productId?: string;
}

export interface CartSummary {
  items: CartItem[];
  subtotal: string;
  deliveryFee?: string;
  serviceFee?: string;
  tax?: string;
  total: string;
  itemCount: number;
}

export interface OrderConfirmation {
  orderId: string;
  estimatedDelivery: string;
  total: string;
  storeName: string;
}

/**
 * Initialize browser using a persistent profile so login state survives across
 * MCP server restarts.  Set INSTACART_HEADLESS=false to show the browser window
 * (required on first run so the user can complete the login flow manually).
 */
async function initBrowser(): Promise<{ context: BrowserContext; page: Page }> {
  if (context && page) {
    return { context, page };
  }

  const headless = process.env.INSTACART_HEADLESS !== "false";

  // Ensure the profile directory exists before launching
  fs.mkdirSync(BROWSER_PROFILE_DIR, { recursive: true });

  context = await chromium.launchPersistentContext(BROWSER_PROFILE_DIR, {
    headless,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-web-security",
      "--disable-features=IsolateOrigins,site-per-process",
      "--disable-site-isolation-trials",
    ],
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    viewport: { width: 1280, height: 720 },
    locale: "en-US",
    timezoneId: "America/Los_Angeles",
  });

  // Inject env var auth cookies if present
  const envVarCookies = loadEnvVarAuth();
  if (envVarCookies) {
    await context.addCookies(envVarCookies);
    console.error(`[mcp-instacart] Loaded ${envVarCookies.length} auth cookie(s) from environment variables`);
  }

  page = await context.newPage();

  // Mask webdriver detection
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => false });
  });

  return { context, page };
}

/**
 * Close browser context (profile data is persisted automatically)
 */
export async function closeBrowser(): Promise<void> {
  if (context) {
    await context.close();
    context = null;
    page = null;
  }
}

/**
 * Check authentication status using positive detection: visit /account and
 * confirm the page resolves without being redirected to the login flow.
 * Falls back to trying the internal user API to retrieve the email address.
 */
export async function checkLoginStatus(): Promise<SessionInfo> {
  const usingEnvVarAuth = !!(process.env.INSTACART_AUTH_TOKEN || process.env.INSTACART_SESSION_ID);
  const { page } = await initBrowser();

  try {
    await page.goto(`${INSTACART_BASE_URL}/account`, {
      waitUntil: "domcontentloaded",
      timeout: DEFAULT_TIMEOUT,
    });
    await page.waitForTimeout(2000);

    const finalUrl = page.url();
    // Positive check: authenticated users land on /account; unauthenticated
    // users are redirected to /login or /authentication.
    const isLoggedIn =
      !finalUrl.includes("/login") && !finalUrl.includes("/authentication");

    let userEmail: string | undefined;
    if (isLoggedIn) {
      // Try the internal user API available to authenticated sessions
      try {
        const userData = await page.evaluate(async () => {
          const r = await fetch("/v3/user", { credentials: "include" });
          if (!r.ok) return null;
          return r.json();
        });
        userEmail =
          userData?.user?.email ||
          userData?.email ||
          undefined;
      } catch {
        // Non-critical — email is optional
      }

      // Fallback: look for email text in the account page
      if (!userEmail) {
        const emailEl = await page.$('[class*="email"], [data-testid*="email"]');
        if (emailEl) {
          userEmail = (await emailEl.textContent())?.trim() || undefined;
        }
      }
    }

    // Get current zip from the address selector if present
    const addressButton = await page.$('button[aria-label*="address"]');
    let zipCode: string | undefined;
    if (addressButton) {
      const addressText = await addressButton.textContent();
      const zipMatch = addressText?.match(/\d{5}/);
      zipCode = zipMatch ? zipMatch[0] : undefined;
    }

    const sessionInfo: SessionInfo = {
      isLoggedIn: isLoggedIn || usingEnvVarAuth,
      userEmail,
      lastUpdated: new Date().toISOString(),
      zipCode,
      storeName: undefined,
    };

    saveSessionInfo(sessionInfo);
    return sessionInfo;
  } catch (error) {
    throw new Error(`Failed to check login status: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Initiate login flow.
 *
 * With INSTACART_HEADLESS=false the persistent browser will be visible so the
 * user can log in directly inside it.  Subsequent runs (with headless=true)
 * will reuse the saved profile and remain authenticated.
 */
export async function initiateLogin(): Promise<{ loginUrl: string; instructions: string }> {
  const { page } = await initBrowser();
  const headless = process.env.INSTACART_HEADLESS !== "false";

  try {
    await page.goto(`${INSTACART_BASE_URL}/login`, {
      waitUntil: "domcontentloaded",
      timeout: DEFAULT_TIMEOUT,
    });

    const instructions = headless
      ? "The MCP server is running in headless mode.\n\n" +
        "To log in:\n" +
        "1. Stop the MCP server\n" +
        "2. Set INSTACART_HEADLESS=false in your MCP server config\n" +
        "3. Restart the server — a visible browser window will open\n" +
        "4. Complete the Instacart login in that window\n" +
        "5. Once logged in, revert INSTACART_HEADLESS (or remove it) and restart\n" +
        "   The login session is stored in the browser profile and will persist."
      : "A browser window has opened.\n\n" +
        "1. Complete the Instacart login in the browser window\n" +
        "2. Once logged in, run instacart_status to verify the session\n\n" +
        "Your login will be saved to the persistent browser profile so future\n" +
        "headless runs stay authenticated automatically.";

    return {
      loginUrl: `${INSTACART_BASE_URL}/login`,
      instructions,
    };
  } catch (error) {
    throw new Error(`Failed to initiate login: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function searchProducts(query: string, maxResults = 10, storeSlug?: string): Promise<ProductResult[]> {
  const { page } = await initBrowser();
  await openSearch(page, INSTACART_BASE_URL, query, storeSlug);
  if (storeSlug) return searchCards(page, maxResults, storeSlug);

  const generic = await searchCards(page, maxResults).catch(() => []);
  if (generic.length > 0) return generic;
  const stores = await getAvailableStores();
  const store = stores.find(candidate => candidate.slug);
  if (!store?.slug) throw new Error("Could not resolve a store for search");
  return searchProductsInStore(query, store.slug, maxResults);
}

export async function addToCart(productQuery: string, quantity = 1, storeSlug?: string): Promise<{ success: boolean; message: string; cartCount?: number }> {
  if (!Number.isSafeInteger(quantity) || quantity < 1) throw new Error("Quantity must be a positive integer");
  const [product] = await searchProducts(productQuery, 1, storeSlug);
  if (!product) throw new Error("No matching product to add");
  const { page } = await initBrowser();
  const cartCount = await addSearchItem(page, INSTACART_BASE_URL, product.name, quantity, storeSlug ?? product.storeSlug);
  return { success: true, message: `Added ${quantity}x "${product.name}" to cart`, cartCount };
}

export async function removeFromCart(product: string, storeSlug: string) {
  const { page } = await initBrowser();
  await removeCartItem(await openCart(page, INSTACART_BASE_URL, storeSlug), product);
  return { success: true, message: `Removed "${product}" from cart` };
}

export async function viewCart(storeSlug?: string): Promise<CartSummary> {
  const { page } = await initBrowser();
  const slug = storeSlug ?? currentStoreSlug(page, INSTACART_BASE_URL)
    ?? (await getAvailableStores()).find(store => store.slug)?.slug;
  if (!slug) throw new Error("Could not resolve a store for the cart");
  return readCart(await openCart(page, INSTACART_BASE_URL, slug));
}

export async function getDeliveredOrder(offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Order offset must be a nonnegative integer");
  const { page } = await initBrowser();
  return readDeliveredOrder(page, INSTACART_BASE_URL, offset);
}

/**
 * Clear cart (remove all items)
 */
export async function clearCart(): Promise<{ success: boolean; message: string }> {
  const { page } = await initBrowser();

  try {
    await page.goto(`${INSTACART_BASE_URL}/store/checkout`, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT });
    await page.waitForTimeout(2000);

    let itemsRemoved = 0;
    while (true) {
      const removeButton = await page.$('[data-testid="remove-item"], button:has-text("Remove"), [aria-label*="remove"]');
      if (!removeButton) break;

      await removeButton.click();
      await page.waitForTimeout(500);
      itemsRemoved++;

      if (itemsRemoved > 100) break;
    }

    return {
      success: true,
      message: itemsRemoved > 0 ? `Removed ${itemsRemoved} items from cart` : "Cart was already empty",
    };
  } catch (error) {
    throw new Error(`Failed to clear cart: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Preview order (get order summary without placing)
 */
export async function previewOrder(storeSlug?: string): Promise<{
  canPlace: boolean;
  summary: CartSummary;
  deliveryWindow?: string;
  address?: string;
  issues?: string[];
}> {
  const { page } = await initBrowser();

  try {
    const cart = await viewCart(storeSlug);
    await page.goto(`${INSTACART_BASE_URL}/store/checkout`, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT });
    await page.waitForTimeout(2000);
    const issues: string[] = [];

    const loginRequired = await page.$('[data-testid="login-prompt"], button:has-text("Log in to checkout")');
    if (loginRequired) {
      issues.push("Login required to place order");
    }

    const paymentRequired = await page.$('[data-testid="add-payment"], :text("Add payment method")');
    if (paymentRequired) {
      issues.push("Payment method required");
    }

    const addressRequired = await page.$('[data-testid="add-address"], :text("Add delivery address")');
    if (addressRequired) {
      issues.push("Delivery address required");
    }

    const deliveryEl = await page.$('[data-testid="delivery-window"], [class*="DeliveryWindow"]');
    const deliveryWindow = deliveryEl ? await deliveryEl.textContent() : undefined;

    const addressEl = await page.$('[data-testid="delivery-address"], [class*="DeliveryAddress"]');
    const address = addressEl ? await addressEl.textContent() : undefined;

    const canPlace = issues.length === 0 && cart.itemCount > 0;

    return {
      canPlace,
      summary: cart,
      deliveryWindow: deliveryWindow?.trim(),
      address: address?.trim(),
      issues: issues.length > 0 ? issues : undefined,
    };
  } catch (error) {
    throw new Error(`Failed to preview order: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Place order (requires explicit confirmation)
 */
export async function placeOrder(confirmPlacement: boolean, storeSlug?: string): Promise<OrderConfirmation | { requiresConfirmation: true; preview: Awaited<ReturnType<typeof previewOrder>> }> {
  if (confirmPlacement !== true) {
    const preview = await previewOrder(storeSlug);
    return {
      requiresConfirmation: true,
      preview,
    };
  }

  // Without a store, the confirm check could read a different store's cart than checkout places.
  if (!storeSlug?.trim()) throw new Error("A store slug is required to place an order");
  const { page } = await initBrowser();

  try {
    await page.goto(`${INSTACART_BASE_URL}/store/checkout`, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT });
    await page.waitForTimeout(2000);

    const preview = await previewOrder(storeSlug);
    if (!preview.canPlace) {
      throw new Error(`Cannot place order: ${preview.issues?.join(", ") || "Unknown issue"}`);
    }

    const placeOrderButton = await page.$(
      '[data-testid="place-order"], button:has-text("Place order"), button:has-text("Submit order")'
    );

    if (!placeOrderButton) {
      throw new Error("Could not find place order button");
    }

    await placeOrderButton.click();

    await page.waitForURL(/\/orders\/|\/confirmation/, { timeout: 30000 });
    await page.waitForTimeout(2000);

    const confirmation = await page.evaluate(() => {
      const orderIdEl = document.querySelector('[data-testid="order-id"], [class*="OrderId"]');
      const deliveryEl = document.querySelector('[data-testid="estimated-delivery"], [class*="EstimatedDelivery"]');
      const totalEl = document.querySelector('[data-testid="order-total"], [class*="OrderTotal"]');
      const storeEl = document.querySelector('[data-testid="store-name"], [class*="StoreName"]');

      return {
        orderId: orderIdEl?.textContent?.trim() || "Unknown",
        estimatedDelivery: deliveryEl?.textContent?.trim() || "Unknown",
        total: totalEl?.textContent?.trim() || "Unknown",
        storeName: storeEl?.textContent?.trim() || "Unknown",
      };
    });

    return confirmation;
  } catch (error) {
    throw new Error(`Failed to place order: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Set delivery address/zip code
 */
export async function setDeliveryAddress(address: string): Promise<{ success: boolean; message: string }> {
  const { page } = await initBrowser();

  try {
    await page.goto(INSTACART_BASE_URL, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT });
    await page.waitForTimeout(2000);

    // Click the address/location picker to open the modal
    const triggerEl = await page.$(
      '[data-testid="address-selector"], [aria-label*="delivery address"], [aria-label*="location" i], button[aria-label*="zip" i], [class*="AddressSelector"], button:has-text("Enter zip code"), button:has-text("zip")'
    );
    if (triggerEl) {
      await triggerEl.click({ force: true });
      await page.waitForTimeout(800);
    }

    // Wait for address input to become visible (may be inside a modal)
    const inputSelector =
      'input[placeholder*="address" i], input[placeholder*="zip" i], input[data-testid="address-input"], input[id*="address" i], input[autocomplete*="postal" i]';

    let addressInput = await page.waitForSelector(inputSelector, { timeout: 8000, state: 'visible' }).catch(() => null);

    if (!addressInput) {
      // Last resort: any visible text input in an open dialog
      addressInput = await page.$('dialog input[type="text"], [role="dialog"] input[type="text"]');
    }

    if (!addressInput) {
      throw new Error("Could not find address input field — the address picker may not have opened");
    }

    await addressInput.click({ force: true });
    await addressInput.fill(address);
    await page.waitForTimeout(800);

    // Click suggestion if it appears, otherwise press Enter
    const suggestionSelector =
      '[data-testid="address-suggestion"], [class*="AddressSuggestion"], [data-testid*="suggestion"], li[role="option"]';
    const suggestion = await page.waitForSelector(suggestionSelector, { timeout: 3000 }).catch(() => null);

    if (suggestion) {
      await suggestion.click();
    } else {
      await addressInput.press("Enter");
    }

    await page.waitForTimeout(1500);

    return {
      success: true,
      message: `Delivery address set to: ${address}`,
    };
  } catch (error) {
    throw new Error(`Failed to set delivery address: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Get available stores for current location, including store slugs for per-store search.
 */
export async function getAvailableStores(): Promise<StoreResult[]> {
  const { page } = await initBrowser();

  try {
    await page.goto(`${INSTACART_BASE_URL}/store`, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT });
    await page.waitForTimeout(3000);

    const stores = await page.evaluate(() => {
      const results: { name: string; slug?: string; deliveryFee?: string; eta?: string }[] = [];
      const JUNK_NAMES = new Set(['retailer', 'store', 'unknown store', 'shop']);

      let retailerElements = document.querySelectorAll('[data-testid*="store"], [data-testid*="retailer"]');
      if (retailerElements.length === 0) retailerElements = document.querySelectorAll('[role="group"][aria-label="retailer"]');
      if (retailerElements.length === 0) retailerElements = document.querySelectorAll('a[href*="/store/"]');
      if (retailerElements.length === 0) retailerElements = document.querySelectorAll('a[href*="/store/"][aria-label]');

      retailerElements.forEach((el) => {
        let name = '';

        const headingEl = el.querySelector('h2, h3, h4, [data-testid*="name"]');
        if (headingEl) name = headingEl.textContent?.trim() || '';
        if (!name) name = el.getAttribute('aria-label') || el.getAttribute('title') || '';
        if (!name && el.textContent) {
          name = el.textContent.trim().split('\n')[0].trim().substring(0, 50);
        }

        // Replace junk names with placeholder — will be filled from slug below
        if (!name || JUNK_NAMES.has(name.toLowerCase())) name = '_from_slug';

        // Extract store slug from the href of this element or its nearest anchor
        let slug: string | undefined;
        const anchor = el.tagName === 'A' ? el as HTMLAnchorElement : el.querySelector('a[href*="/store/"]') as HTMLAnchorElement | null;
        if (anchor) {
          const slugMatch = anchor.getAttribute('href')?.match(/\/store\/([^\/\?#]+)/);
          const EXCLUDED_SEGMENTS = new Set(['search', 'checkout', 'account', 'settings', 'help', 'browse']);
          if (slugMatch && !EXCLUDED_SEGMENTS.has(slugMatch[1])) slug = slugMatch[1];
        }

        if (name === '_from_slug') {
          name = slug ? slug.replace(/-/g, ' ').replace(/\b\w/g, (c: string) => c.toUpperCase()) : '';
        }

        if (!name) return;

        const allText = el.textContent || '';

        const etaMatch = allText.match(/Delivery by (\d{1,2}:\d{2}\s*[ap]m)/i) ||
          allText.match(/(\d{1,2}:\d{2}\s*[ap]m)/i) ||
          allText.match(/(in \d+ min)/i);
        const eta = etaMatch ? etaMatch[1] : undefined;

        const distanceMatch = allText.match(/([\d.]+\s*mi)/i);
        const distance = distanceMatch ? distanceMatch[1] : undefined;

        const feeMatch = allText.match(/(\$[\d.]+)\s*delivery/i) ||
          allText.match(/delivery[:\s]*(\$[\d.]+)/i) ||
          allText.match(/Free delivery/i);
        const deliveryFee = feeMatch
          ? (feeMatch[0].toLowerCase().includes('free') ? 'Free' : feeMatch[1])
          : undefined;

        results.push({ name, slug, deliveryFee, eta: eta ? `${eta}${distance ? ` • ${distance}` : ''}` : (distance || undefined) });
      });

      // Deduplicate by slug (more stable than name)
      const seen = new Set<string>();
      return results.filter((store) => {
        const key = store.slug || store.name;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    });

    return stores;
  } catch (error) {
    throw new Error(`Failed to get available stores: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function searchProductsInStore(query: string, storeSlug: string, maxResults = 10): Promise<ProductResult[]> {
  return searchProducts(query, maxResults, storeSlug);
}

/**
 * Compare prices for a product across all available stores.
 * Returns results sorted cheapest-first with store name and slug on each result.
 */
export async function compareProductPrices(query: string, maxResultsPerStore: number = 3): Promise<PriceComparisonResult> {
  const stores = await getAvailableStores();
  const storesWithSlug = stores.filter((s) => s.slug);

  if (storesWithSlug.length === 0) {
    const products = await searchProducts(query, maxResultsPerStore * 5);
    return { stores: [], products, note: "Could not resolve individual store slugs — showing generic results" };
  }

  const allResults: ProductResult[] = [];
  // Sequential — all store searches share a single browser page; do not parallelise.
  for (const store of storesWithSlug) {
    try {
      const products = await searchProductsInStore(query, store.slug!, maxResultsPerStore);
      allResults.push(...products);
    } catch {
      // Skip stores that error or don't carry the product
    }
  }

  // Sort by numeric price ascending; items with no parseable price go to the end
  allResults.sort((a, b) => {
    const priceA = parseFloat((a.price || '').replace('$', ''));
    const priceB = parseFloat((b.price || '').replace('$', ''));
    return (isNaN(priceA) ? Infinity : priceA) - (isNaN(priceB) ? Infinity : priceB);
  });

  return { stores: storesWithSlug, products: allResults };
}

// Ensure browser cleanup on process exit
process.on("exit", () => {
  if (context) {
    context.close().catch(() => {});
  }
});

process.on("SIGINT", async () => {
  await closeBrowser();
  process.exit(0);
});

process.on("SIGTERM", async () => {
  await closeBrowser();
  process.exit(0);
});
