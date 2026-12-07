/**
 * Scraper Module - Multi-Strategy Price Extraction Pipeline
 * 
 * Extraction priority (most stable → least stable):
 * 1. Network API Interception (internal store APIs - very stable)
 * 2. Embedded JS Data (__NEXT_DATA__, __NUXT__, __RUNTIME__)
 * 3. JSON-LD / Schema.org structured data
 * 4. Open Graph / Meta tags
 * 5. CSS Selector (user-configured, fragile)
 * 6. Heuristic price detection (regex-based fallback)
 * 
 * Anti-detection measures:
 * - Stealth browser with fingerprint evasion
 * - Randomized browser profiles
 * - Human-like behavior (mouse, scroll, timing)
 * - Cloudflare/bot challenge auto-resolution
 * - Cookie banner dismissal
 * - Rate limiting awareness
 */

import { Page, Browser, BrowserContext } from 'playwright';
import { createStealthBrowser, closeBrowser, simulateHumanMouse, simulateHumanScroll, dismissCookieBanners, randomDelay } from './browser-profiles';
import { interceptNetworkForPrice, extractFromEmbeddedData, NetworkPriceResult } from './network-extractor';
import { navigateWithChallengeHandling, detectChallenge, hasProductContent, ChallengeResult } from './challenge-handler';
import { postNavigationStealth } from './stealth';
import { browserSlots } from './limiter';

export type ExtractionStrategy =
  | 'NETWORK_API'
  | 'EMBEDDED_DATA'
  | 'JSON_LD'
  | 'META_TAGS'
  | 'CSS_SELECTOR'
  | 'HEURISTIC'
  | 'NONE';

export type CheckResult = {
  price_value: number | null;
  price_text: string | null;
  in_stock: boolean | null;
  status: 'OK' | 'FAILED' | 'BLOCKED';
  error_message: string | null;
  raw_excerpt: string | null;
  response_time_ms: number;
  extraction_strategy: ExtractionStrategy;
  challenge_detected: boolean;
  challenge_type: string | null;
  challenge_resolved: boolean;
};

// ─── MAIN CHECK FUNCTION ────────────────────────────────────────────────────

/**
 * Run a full price check for a watcher using the multi-strategy pipeline.
 */
export function runCheck(watcher: any): Promise<CheckResult> {
  return browserSlots.run(() => runCheckInner(watcher));
}

async function runCheckInner(watcher: any): Promise<CheckResult> {
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  let page: Page | null = null;
  const start = Date.now();
  const domain = watcher.store_domain || new URL(watcher.url).hostname;

  try {
    // ── Step 1: Create stealth browser with randomized profile ──
    ({ browser, context, page } = await createStealthBrowser(watcher.url, domain));

    // ── Step 2: Try Network API Interception (most stable method) ──
    // This sets up listeners BEFORE navigating, to catch XHR/fetch calls
    const networkResult = await interceptNetworkForPrice(page, watcher.url, domain, 18000);
    
    if (networkResult && networkResult.price && networkResult.price > 0) {
      console.log(`[Scraper] ${watcher.name}: Price found via Network API (${networkResult.source}): $${networkResult.price}`);
      return buildResult({
        priceValue: networkResult.price,
        priceText: `$${networkResult.price.toLocaleString('es-CL')}`,
        inStock: networkResult.inStock,
        strategy: 'NETWORK_API',
        rawExcerpt: `${networkResult.source}: $${networkResult.price}`,
        startTime: start,
        challengeDetected: false,
        challengeType: null,
        challengeResolved: true
      });
    }

    // Network interception already navigated the page.
    // Now apply post-navigation stealth and simulate human behavior.
    await postNavigationStealth(page);
    await randomDelay(500, 1500);

    // ── Step 3: Check for challenge pages ──
    // If the network interception didn't catch a challenge, check explicitly
    // Many normal pages load Cloudflare/DataDome/reCAPTCHA scripts, so a keyword
    // match alone is not a block: only treat it as a challenge when the page also
    // lacks product content.
    let challengeResult: ChallengeResult | null = null;
    const suspectedChallenge = await detectChallenge(page, null);
    const isChallenged = suspectedChallenge !== 'NONE' && !(await hasProductContent(page));

    if (isChallenged) {
      console.log(`[Scraper] ${watcher.name}: Challenge detected, attempting resolution...`);
      
      // Close current browser and create a fresh one for the challenge attempt
      await closeBrowser(browser, context, page);
      ({ browser, context, page } = await createStealthBrowser(watcher.url, domain));

      // Navigate with full challenge handling
      const navResult = await navigateWithChallengeHandling(page, watcher.url, 35000);
      challengeResult = navResult.challenge;

      if (!challengeResult.resolved) {
        return buildResult({
          priceValue: null,
          priceText: null,
          inStock: null,
          strategy: 'NONE',
          rawExcerpt: null,
          startTime: start,
          status: 'BLOCKED',
          errorMessage: `Challenge not resolved: ${challengeResult.type}`,
          challengeDetected: true,
          challengeType: challengeResult.type,
          challengeResolved: false
        });
      }

      console.log(`[Scraper] ${watcher.name}: Challenge resolved after ${challengeResult.waitedMs}ms`);
    }

    // ── Step 4: Simulate human behavior ──
    await simulateHumanMouse(page);
    await dismissCookieBanners(page);
    await randomDelay(300, 800);
    await simulateHumanScroll(page);

    // ── Step 5: Try Embedded Data extraction ──
    const embeddedResult = await extractFromEmbeddedData(page, domain);
    if (embeddedResult && embeddedResult.price && embeddedResult.price > 0) {
      console.log(`[Scraper] ${watcher.name}: Price found via Embedded Data (${embeddedResult.source}): $${embeddedResult.price}`);
      return buildResult({
        priceValue: embeddedResult.price,
        priceText: `$${embeddedResult.price.toLocaleString('es-CL')}`,
        inStock: embeddedResult.inStock,
        strategy: 'EMBEDDED_DATA',
        rawExcerpt: `${embeddedResult.source}: $${embeddedResult.price}`,
        startTime: start,
        challengeDetected: !!challengeResult?.detected,
        challengeType: challengeResult?.type || null,
        challengeResolved: challengeResult?.resolved ?? true
      });
    }

    // ── Step 6: Try JSON-LD extraction ──
    const jsonLdResult = await extractFromJsonLd(page);
    if (jsonLdResult && jsonLdResult.price > 0) {
      console.log(`[Scraper] ${watcher.name}: Price found via JSON-LD: $${jsonLdResult.price}`);
      return buildResult({
        priceValue: jsonLdResult.price,
        priceText: `$${jsonLdResult.price.toLocaleString('es-CL')}`,
        inStock: jsonLdResult.inStock,
        strategy: 'JSON_LD',
        rawExcerpt: `JSON-LD: $${jsonLdResult.price}`,
        startTime: start,
        challengeDetected: !!challengeResult?.detected,
        challengeType: challengeResult?.type || null,
        challengeResolved: challengeResult?.resolved ?? true
      });
    }

    // ── Step 7: Try Meta Tags (Open Graph, Schema.org meta) ──
    const metaResult = await extractFromMetaTags(page);
    if (metaResult && metaResult > 0) {
      console.log(`[Scraper] ${watcher.name}: Price found via Meta Tags: $${metaResult}`);
      return buildResult({
        priceValue: metaResult,
        priceText: `$${metaResult.toLocaleString('es-CL')}`,
        inStock: null,
        strategy: 'META_TAGS',
        rawExcerpt: `Meta tag price: $${metaResult}`,
        startTime: start,
        challengeDetected: !!challengeResult?.detected,
        challengeType: challengeResult?.type || null,
        challengeResolved: challengeResult?.resolved ?? true
      });
    }

    // ── Step 8: Try CSS Selector (user-configured) ──
    if (watcher.price_selector) {
      const cssResult = await extractWithCssSelector(page, watcher.price_selector);
      if (cssResult && cssResult > 0) {
        console.log(`[Scraper] ${watcher.name}: Price found via CSS Selector: $${cssResult}`);

        // Check stock availability
        const inStock = await checkStockAvailability(page, watcher);

        return buildResult({
          priceValue: cssResult,
          priceText: `$${cssResult.toLocaleString('es-CL')}`,
          inStock,
          strategy: 'CSS_SELECTOR',
          rawExcerpt: `CSS(${watcher.price_selector}): $${cssResult}`,
          startTime: start,
          challengeDetected: !!challengeResult?.detected,
          challengeType: challengeResult?.type || null,
          challengeResolved: challengeResult?.resolved ?? true
        });
      }
    }

    // ── Step 9: Heuristic Price Detection (last resort) ──
    const heuristicResult = await extractWithHeuristic(page);
    if (heuristicResult && heuristicResult > 0) {
      console.log(`[Scraper] ${watcher.name}: Price found via Heuristic: $${heuristicResult}`);
      return buildResult({
        priceValue: heuristicResult,
        priceText: `$${heuristicResult.toLocaleString('es-CL')}`,
        inStock: null,
        strategy: 'HEURISTIC',
        rawExcerpt: `Heuristic detection: $${heuristicResult}`,
        startTime: start,
        challengeDetected: !!challengeResult?.detected,
        challengeType: challengeResult?.type || null,
        challengeResolved: challengeResult?.resolved ?? true
      });
    }

    // ── All strategies failed ──
    console.log(`[Scraper] ${watcher.name}: All extraction strategies failed`);
    return buildResult({
      priceValue: null,
      priceText: null,
      inStock: null,
      strategy: 'NONE',
      rawExcerpt: null,
      startTime: start,
      status: 'FAILED',
      errorMessage: 'All extraction strategies failed',
      challengeDetected: !!challengeResult?.detected,
      challengeType: challengeResult?.type || null,
      challengeResolved: challengeResult?.resolved ?? true
    });

  } catch (error: any) {
    console.error(`[Scraper] ${watcher.name}: Fatal error:`, error.message);
    return buildResult({
      priceValue: null,
      priceText: null,
      inStock: null,
      strategy: 'NONE',
      rawExcerpt: null,
      startTime: start,
      status: 'FAILED',
      errorMessage: error.message,
      challengeDetected: false,
      challengeType: null,
      challengeResolved: true
    });
  } finally {
    await closeBrowser(browser, context, page);
  }
}

// ─── DETECT SELECTOR (for wizard/onboarding) ───────────────────────────────

/**
 * Auto-detect the best selector/strategy for a given URL.
 * Used by the wizard endpoint when creating a new watcher.
 */
type DetectResult = { selector: string | null; price: number | null; strategy: string | null };

export function detectSelector(url: string): Promise<DetectResult> {
  return browserSlots.run(() => detectSelectorInner(url));
}

async function detectSelectorInner(url: string): Promise<DetectResult> {
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  let page: Page | null = null;
  const domain = new URL(url).hostname;

  try {
    ({ browser, context, page } = await createStealthBrowser(url, domain));

    // Try Network API first
    const networkResult = await interceptNetworkForPrice(page, url, domain, 15000);
    if (networkResult && networkResult.price && networkResult.price > 0) {
      return { selector: `__network:${networkResult.source}`, price: networkResult.price, strategy: `Network API (${networkResult.source})` };
    }

    // Page already navigated by network interceptor, apply stealth
    await postNavigationStealth(page);
    await dismissCookieBanners(page);
    await randomDelay(500, 1000);

    // Try Embedded Data
    const embeddedResult = await extractFromEmbeddedData(page, domain);
    if (embeddedResult && embeddedResult.price && embeddedResult.price > 0) {
      return { selector: `__embedded:${embeddedResult.source}`, price: embeddedResult.price, strategy: `Embedded Data (${embeddedResult.source})` };
    }

    // Try JSON-LD
    const jsonLdResult = await extractFromJsonLd(page);
    if (jsonLdResult && jsonLdResult.price > 0) {
      return { selector: 'ld+json', price: jsonLdResult.price, strategy: 'JSON-LD Offers' };
    }

    // Try Meta Tags
    const metaPrice = await extractFromMetaTags(page);
    if (metaPrice && metaPrice > 0) {
      return { selector: 'meta[property="product:price:amount"]', price: metaPrice, strategy: 'Meta Tags' };
    }

    // Try known CSS selectors
    const cssStrategies = [
      { name: 'VTEX Standard', selector: '.vtex-product-price-1-x-sellingPriceValue' },
      { name: 'VTEX Container', selector: '.vtex-product-price-1-x-sellingPrice' },
      { name: 'Electrolux Custom', selector: '.electrolux-product-prices-4-x-sellingPriceValue' },
      { name: 'Electrolux Container', selector: '.electrolux-product-prices-4-x-sellingPrice' },
      { name: 'MercadoLibre', selector: '.ui-pdp-price__second-line .andes-money-amount__fraction' },
      { name: 'MercadoLibre Fraction', selector: '.andes-money-amount__fraction' },
      { name: 'Ripley', selector: '.product-price' },
      { name: 'Linio', selector: '.price-main-md' },
      { name: 'Schema.org', selector: '[itemprop="price"]' },
      { name: 'Generic ID', selector: '#price' },
      { name: 'Generic Class', selector: '.price' },
      { name: 'Generic Product Price', selector: '.product-price' }
    ];

    for (const strat of cssStrategies) {
      try {
        const count = await page.locator(strat.selector).count();
        if (count > 0) {
          for (let i = 0; i < Math.min(count, 3); i++) {
            const text = await page.locator(strat.selector).nth(i).innerText();
            const val = parsePriceText(text);
            if (val) {
              return { selector: strat.selector, price: val, strategy: strat.name };
            }
          }
        }
      } catch {}
    }

    // Heuristic
    const heuristicPrice = await extractWithHeuristic(page);
    if (heuristicPrice && heuristicPrice > 0) {
      return { selector: '__heuristic', price: heuristicPrice, strategy: 'Heuristic Detection' };
    }

    return { selector: null, price: null, strategy: null };
  } catch (e) {
    console.error('[Scraper] Detection failed:', e);
    return { selector: null, price: null, strategy: null };
  } finally {
    await closeBrowser(browser, context, page);
  }
}

// ─── EXTRACTION STRATEGIES ──────────────────────────────────────────────────

/**
 * Extract price from JSON-LD structured data (schema.org Product/Offer).
 */
async function extractFromJsonLd(page: Page): Promise<{ price: number; inStock: boolean | null } | null> {
  try {
    const result = await page.evaluate(() => {
      const scripts = document.querySelectorAll('script[type="application/ld+json"]');
      for (const script of scripts) {
        try {
          const data = JSON.parse(script.textContent || '');
          const items = Array.isArray(data) ? data : data['@graph'] ? data['@graph'] : [data];
          
          for (const item of items) {
            if (item['@type'] === 'Product' || item['@type']?.includes('Product')) {
              const offers = item.offers;
              if (!offers) continue;
              
              const offerObj = Array.isArray(offers) ? offers[0] : offers;
              const price = offerObj?.price || offerObj?.lowPrice;
              const availability = offerObj?.availability || '';
              
              if (price) {
                const numPrice = typeof price === 'number' ? price : parseFloat(String(price).replace(/[^\d.]/g, ''));
                if (numPrice > 0) {
                  const inStock = availability ? !availability.toLowerCase().includes('outofstock') : null;
                  return { price: Math.round(numPrice), inStock };
                }
              }
            }
          }
        } catch {}
      }
      return null;
    });
    return result;
  } catch {
    return null;
  }
}

/**
 * Extract price from meta tags (Open Graph, schema.org meta).
 */
async function extractFromMetaTags(page: Page): Promise<number | null> {
  try {
    const price = await page.evaluate(() => {
      const selectors = [
        'meta[property="product:price:amount"]',
        'meta[property="og:price:amount"]',
        'meta[itemprop="price"]',
        'meta[name="twitter:data1"]',
        'meta[property="product:sale_price:amount"]',
      ];
      
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el) {
          const content = el.getAttribute('content') || el.getAttribute('value') || '';
          const num = parseFloat(content.replace(/[^\d.]/g, ''));
          if (!isNaN(num) && num > 0) return Math.round(num);
        }
      }
      return null;
    });
    return price;
  } catch {
    return null;
  }
}

/**
 * Extract price using a CSS selector (the traditional approach).
 */
async function extractWithCssSelector(page: Page, selector: string): Promise<number | null> {
  try {
    // Handle special selectors from auto-detection
    if (selector.startsWith('__network:') || selector.startsWith('__embedded:') || selector === '__heuristic') {
      return null; // These are handled by other strategies
    }

    const locator = page.locator(selector).first();
    await locator.waitFor({ state: 'attached', timeout: 8000 });
    
    const text = await locator.innerText();
    return parsePriceText(text);
  } catch {
    return null;
  }
}

/**
 * Heuristic price extraction: Find price-like patterns in visible text.
 * Looks for Chilean peso formatting patterns and scores candidates.
 */
async function extractWithHeuristic(page: Page): Promise<number | null> {
  try {
    const price = await page.evaluate(() => {
      // Chilean price patterns: $599.990, $1.299.990, 599990, $ 49.990
      const priceRegex = /\$\s*[\d]{1,3}(?:\.[\d]{3})*(?:\s|$|[^\d])/g;
      const candidates: { value: number; score: number }[] = [];

      // Get all visible text elements with their computed styles
      const walker = document.createTreeWalker(
        document.body,
        NodeFilter.SHOW_ELEMENT,
        null
      );

      let node: Element | null;
      while ((node = walker.nextNode() as Element | null)) {
        if (!node || !node.textContent) continue;
        
        // Skip hidden elements, scripts, styles
        const tag = node.tagName?.toLowerCase();
        if (['script', 'style', 'noscript', 'meta', 'link'].includes(tag)) continue;
        
        const style = window.getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        
        const text = node.textContent.trim();
        // Skip large containers: the same price would be counted for every ancestor
        if (!text || text.length > 200) continue;

        // Find price patterns
        const matches = text.match(priceRegex);
        if (!matches) continue;

        for (const match of matches) {
          const cleaned = match.replace(/[^\d]/g, '');
          const value = parseInt(cleaned, 10);
          
          // Sanity: Chilean products typically between $1.000 and $50.000.000
          if (value < 500 || value > 50000000) continue;

          // Score based on context
          let score = 0;
          const fontSize = parseFloat(style.fontSize) || 12;
          score += Math.min(fontSize / 4, 10); // Bigger font = higher score
          
          // Check if near price-related keywords
          const parentText = (node.parentElement?.textContent || '').toLowerCase();
          if (parentText.includes('precio') || parentText.includes('price')) score += 5;
          if (parentText.includes('oferta') || parentText.includes('descuento')) score += 4;
          if (parentText.includes('internet') || parentText.includes('online')) score += 3;
          if (parentText.includes('normal')) score -= 2; // "Precio normal" is usually higher
          if (parentText.includes('antes')) score -= 3; // "Antes" = original price
          
          // Elements with specific classes get higher scores
          // getAttribute works for SVG elements too (their className is not a string)
          const classes = (node.getAttribute('class') || '').toLowerCase();
          if (classes.includes('price') || classes.includes('precio')) score += 5;
          if (classes.includes('offer') || classes.includes('sale') || classes.includes('selling')) score += 4;
          if (classes.includes('old') || classes.includes('original') || classes.includes('list')) score -= 3;

          // Check position (prices in main content area score higher)
          const rect = node.getBoundingClientRect();
          if (rect.top > 0 && rect.top < 800 && rect.left > 100 && rect.left < 1200) score += 3;
          
          candidates.push({ value, score });
        }
      }

      if (candidates.length === 0) return null;

      // Sort by score (highest first) and return the best candidate
      candidates.sort((a, b) => b.score - a.score);
      
      // If top 2 candidates have similar scores but different prices, prefer the lower one
      // (likely the sale/offer price)
      if (candidates.length >= 2 && candidates[0].score - candidates[1].score < 2) {
        return Math.min(candidates[0].value, candidates[1].value);
      }

      return candidates[0].value;
    });

    return price;
  } catch {
    return null;
  }
}

// ─── STOCK AVAILABILITY CHECK ───────────────────────────────────────────────

/**
 * Check stock availability based on watcher configuration.
 */
async function checkStockAvailability(page: Page, watcher: any): Promise<boolean | null> {
  try {
    let keywords: string[] = ['agotado', 'sin stock', 'out of stock', 'unavailable', 'no disponible'];

    if (watcher.out_of_stock_keywords) {
      if (typeof watcher.out_of_stock_keywords === 'string') {
        try { keywords = JSON.parse(watcher.out_of_stock_keywords); } catch {
          keywords = [watcher.out_of_stock_keywords];
        }
      } else if (Array.isArray(watcher.out_of_stock_keywords)) {
        keywords = watcher.out_of_stock_keywords;
      }
    }

    if (watcher.availability_strategy === 'OUT_OF_STOCK_TEXT_PRESENT') {
      const bodyText = (await page.locator('body').innerText()).toLowerCase();
      for (const kw of keywords) {
        if (bodyText.includes(kw.toLowerCase())) {
          return false;
        }
      }
      return true;
    }
    
    if (watcher.availability_strategy === 'STOCK_TEXT_SELECTOR' && watcher.stock_selector) {
      try {
        const stockText = (await page.locator(watcher.stock_selector).first().innerText({ timeout: 3000 })).toLowerCase();
        for (const kw of keywords) {
          if (stockText.includes(kw.toLowerCase())) {
            return false;
          }
        }
        return true;
      } catch {
        return null; // Can't determine
      }
    }

    // Default: try to detect from JSON-LD
    const ldStock = await page.evaluate(() => {
      const scripts = document.querySelectorAll('script[type="application/ld+json"]');
      for (const script of scripts) {
        try {
          const data = JSON.parse(script.textContent || '');
          const items = Array.isArray(data) ? data : data['@graph'] ? data['@graph'] : [data];
          for (const item of items) {
            if (item['@type'] === 'Product') {
              const offers = Array.isArray(item.offers) ? item.offers[0] : item.offers;
              if (offers?.availability) {
                return !offers.availability.toLowerCase().includes('outofstock');
              }
            }
          }
        } catch {}
      }
      return null;
    });

    if (ldStock !== null) return ldStock;
    return true; // Default to in stock if we can't determine
  } catch {
    return null;
  }
}

// ─── HELPERS ────────────────────────────────────────────────────────────────

/**
 * Parse the first price in a text like "$1.299.990", "$ 49.990", "19.990,50"
 * or "Antes $699.990 Ahora $599.990" (takes the first one). Returns whole
 * pesos, or null if the value is outside a sane range.
 */
export function parsePriceText(text: string | null | undefined): number | null {
  if (!text) return null;
  const matches = text.match(/\d{1,3}(?:[.\s\u00a0]\d{3})+(?:,\d{1,2})?|\d+(?:,\d{1,2})?/g);
  if (!matches) return null;
  const values = matches
    .map(m => parseInt(m.replace(/,\d{1,2}$/, '').replace(/\D/g, ''), 10))
    .filter(v => Number.isFinite(v) && v > 500 && v < 100000000);
  // When several prices appear ("Antes $699.990 Ahora $599.990") the lowest is
  // almost always the current offer price.
  return values.length ? Math.min(...values) : null;
}

interface BuildResultParams {
  priceValue: number | null;
  priceText: string | null;
  inStock: boolean | null;
  strategy: ExtractionStrategy;
  rawExcerpt: string | null;
  startTime: number;
  status?: 'OK' | 'FAILED' | 'BLOCKED';
  errorMessage?: string | null;
  challengeDetected: boolean;
  challengeType: string | null;
  challengeResolved: boolean;
}

function buildResult(params: BuildResultParams): CheckResult {
  return {
    price_value: params.priceValue,
    price_text: params.priceText,
    in_stock: params.inStock,
    status: params.status || (params.priceValue ? 'OK' : 'FAILED'),
    error_message: params.errorMessage || null,
    raw_excerpt: params.rawExcerpt,
    response_time_ms: Date.now() - params.startTime,
    extraction_strategy: params.strategy,
    challenge_detected: params.challengeDetected,
    challenge_type: params.challengeType,
    challenge_resolved: params.challengeResolved
  };
}
