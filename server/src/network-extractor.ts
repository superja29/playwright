/**
 * Network Interception Module
 * 
 * Intercepts XHR/Fetch API calls made by Chilean store SPAs to extract
 * price data from internal APIs. This is far more stable than DOM selectors
 * because these API contracts rarely change (they power the frontend).
 * 
 * Supported stores:
 * - Falabella (VTEX + custom APIs)
 * - Paris (VTEX GraphQL)
 * - Ripley (custom REST API)
 * - Sodimac (VTEX)
 * - MercadoLibre (internal API)
 * - Lider/Walmart Chile
 * - Generic VTEX stores
 */

import { Page, Response } from 'playwright';

export interface NetworkPriceResult {
  price: number | null;
  originalPrice: number | null;
  currency: string;
  inStock: boolean | null;
  productName: string | null;
  source: string; // Which API endpoint provided the data
}

/**
 * Known API patterns for Chilean e-commerce stores.
 * Each pattern defines URL matching rules and how to extract price from the response.
 */
interface ApiPattern {
  name: string;
  domains: string[];
  urlPatterns: RegExp[];
  extract: (json: any) => NetworkPriceResult | null;
}

const API_PATTERNS: ApiPattern[] = [
  {
    name: 'Falabella REST API',
    domains: ['falabella.com'],
    urlPatterns: [
      /\/rest\/model\/atg\/commerce\/catalog\/ProductCatalogActor/i,
      /\/s\/browse\/v1\/listing/i,
      /\/fa-product-api/i,
      /\/graphql.*getProduct/i,
    ],
    extract: (json: any) => {
      try {
        // Try multiple response shapes
        const product = json?.data?.product || json?.product || json?.state?.product;
        if (product) {
          const prices = product.prices || product.merchantPrices?.[0] || {};
          const price = prices.offerPrice || prices.internetPrice || prices.normalPrice || prices.price;
          const originalPrice = prices.normalPrice || prices.listPrice;
          return {
            price: typeof price === 'number' ? price : parseFloat(String(price || '0')),
            originalPrice: typeof originalPrice === 'number' ? originalPrice : null,
            currency: 'CLP',
            inStock: product.availability !== 'OUT_OF_STOCK' && product.sellable !== false,
            productName: product.name || product.displayName || null,
            source: 'Falabella REST API'
          };
        }

        // VTEX-style response
        if (json?.productId || json?.items) {
          return extractVtexPrice(json, 'Falabella VTEX API');
        }

        return null;
      } catch { return null; }
    }
  },
  {
    name: 'Paris GraphQL/VTEX',
    domains: ['paris.cl'],
    urlPatterns: [
      /\/graphql/i,
      /\/api\/catalog_system\/pub\/products/i,
      /\/_v\/segment\/routing\/v1/i,
      /\/api\/checkout\/pub\/orderForms/i,
    ],
    extract: (json: any) => {
      try {
        // GraphQL response
        if (json?.data?.product) {
          return extractVtexPrice(json.data.product, 'Paris GraphQL');
        }
        // Direct VTEX catalog
        if (Array.isArray(json) && json[0]?.items) {
          return extractVtexPrice(json[0], 'Paris VTEX Catalog');
        }
        if (json?.items || json?.productId) {
          return extractVtexPrice(json, 'Paris VTEX');
        }
        return null;
      } catch { return null; }
    }
  },
  {
    name: 'Ripley Product API',
    domains: ['ripley.cl', 'simple.ripley.cl'],
    urlPatterns: [
      /\/api\/product\//i,
      /\/product\/marketplace/i,
      /\/catalog\/product/i,
      /\/api\/v2\/product/i,
    ],
    extract: (json: any) => {
      try {
        const product = json?.product || json?.data?.product || json;
        const prices = product?.prices || product?.price || {};
        
        const offerPrice = prices.offerPrice || prices.offer_price || prices.formattedOfferPrice;
        const listPrice = prices.listPrice || prices.list_price || prices.normalPrice;
        const price = typeof offerPrice === 'number' ? offerPrice :
                      typeof offerPrice === 'string' ? parseInt(offerPrice.replace(/\D/g, ''), 10) :
                      typeof listPrice === 'number' ? listPrice : null;

        return {
          price,
          originalPrice: typeof listPrice === 'number' ? listPrice : null,
          currency: 'CLP',
          inStock: product?.availability !== 'out_of_stock' && product?.isAvailable !== false,
          productName: product?.name || product?.title || null,
          source: 'Ripley Product API'
        };
      } catch { return null; }
    }
  },
  {
    name: 'Sodimac VTEX',
    domains: ['sodimac.cl', 'homecenter.cl'],
    urlPatterns: [
      /\/graphql/i,
      /\/api\/catalog_system/i,
      /\/arquetipo-product-api/i,
    ],
    extract: (json: any) => {
      try {
        if (json?.data?.product) {
          return extractVtexPrice(json.data.product, 'Sodimac GraphQL');
        }
        if (json?.items || json?.productId) {
          return extractVtexPrice(json, 'Sodimac VTEX');
        }
        return null;
      } catch { return null; }
    }
  },
  {
    name: 'MercadoLibre API',
    domains: ['mercadolibre.cl', 'mercadolibre.com'],
    urlPatterns: [
      /\/p\/[A-Z0-9]+\/action/i,
      /\/items\/[A-Z]{3}\d+/i,
      /\/highlights\/PRODUCT/i,
      /\/action\/selected_variations/i,
    ],
    extract: (json: any) => {
      try {
        const price = json?.price || json?.components?.price?.value?.amount ||
                      json?.short_description?.price?.amount;
        const originalPrice = json?.original_price || json?.components?.price?.original_value?.amount;
        
        if (typeof price === 'number' && price > 0) {
          return {
            price,
            originalPrice: typeof originalPrice === 'number' ? originalPrice : null,
            currency: json?.currency_id || 'CLP',
            inStock: json?.available_quantity > 0 || json?.status === 'active',
            productName: json?.title || null,
            source: 'MercadoLibre API'
          };
        }
        return null;
      } catch { return null; }
    }
  },
  {
    name: 'Lider/Walmart Chile',
    domains: ['lider.cl', 'walmart.cl'],
    urlPatterns: [
      /\/api\/catalog\/get-product/i,
      /\/api\/price/i,
      /\/orchestrator\/product/i,
    ],
    extract: (json: any) => {
      try {
        const product = json?.product || json?.data || json;
        const price = product?.price || product?.priceInfo?.currentPrice || product?.prices?.price;
        const listPrice = product?.originalPrice || product?.priceInfo?.listPrice;
        
        if (typeof price === 'number' && price > 0) {
          return {
            price,
            originalPrice: typeof listPrice === 'number' ? listPrice : null,
            currency: 'CLP',
            inStock: product?.available !== false && product?.stock !== 0,
            productName: product?.name || product?.title || null,
            source: 'Lider/Walmart API'
          };
        }
        return null;
      } catch { return null; }
    }
  },
  {
    name: 'Generic VTEX',
    domains: [], // Matches any domain with VTEX-like patterns
    urlPatterns: [
      /\/api\/catalog_system\/pub\/products\/search/i,
      /\/api\/checkout\/pub\/orderForms\/simulation/i,
      /\/_v\/segment/i,
      /\/graphql.*productQuery/i,
    ],
    extract: (json: any) => {
      try {
        if (json?.data?.product) {
          return extractVtexPrice(json.data.product, 'Generic VTEX GraphQL');
        }
        if (Array.isArray(json) && json[0]?.items) {
          return extractVtexPrice(json[0], 'Generic VTEX Catalog');
        }
        if (json?.items || json?.productId) {
          return extractVtexPrice(json, 'Generic VTEX');
        }
        return null;
      } catch { return null; }
    }
  }
];

/**
 * Extract price from a VTEX-style product object (used by Falabella, Paris, Sodimac, etc.)
 */
function extractVtexPrice(product: any, source: string): NetworkPriceResult | null {
  try {
    // VTEX products have items[] with sellers[]
    const items = product.items || [];
    const firstItem = items[0] || product;
    const sellers = firstItem?.sellers || [];
    const firstSeller = sellers[0] || {};
    const commertialOffer = firstSeller.commertialOffer || {};
    
    const price = commertialOffer.Price || commertialOffer.spotPrice ||
                  product.priceRange?.sellingPrice?.lowPrice ||
                  firstItem?.price;
    const listPrice = commertialOffer.ListPrice || 
                      product.priceRange?.listPrice?.lowPrice;
    const available = commertialOffer.AvailableQuantity > 0 ||
                      commertialOffer.IsAvailable !== false;

    if (typeof price === 'number' && price > 0) {
      return {
        price: Math.round(price),
        originalPrice: typeof listPrice === 'number' ? Math.round(listPrice) : null,
        currency: 'CLP',
        inStock: available,
        productName: product.productName || product.name || null,
        source
      };
    }
    return null;
  } catch { return null; }
}

/**
 * Main function: Intercept network responses while a page loads to extract price data.
 * Sets up listeners BEFORE navigation, then waits for relevant API responses.
 * 
 * @param page - Playwright page (already created, NOT yet navigated)
 * @param url - Target URL to navigate to
 * @param domain - Store domain for pattern matching
 * @param timeoutMs - Max time to wait for API responses (default 15s)
 */
export async function interceptNetworkForPrice(
  page: Page,
  url: string,
  domain: string,
  timeoutMs: number = 15000
): Promise<NetworkPriceResult | null> {
  
  const results: NetworkPriceResult[] = [];
  let resolved = false;

  // Find matching patterns for this domain
  const relevantPatterns = API_PATTERNS.filter(
    p => p.domains.length === 0 || p.domains.some(d => domain.includes(d))
  );

  if (relevantPatterns.length === 0) {
    return null; // No known patterns for this domain
  }

  return new Promise<NetworkPriceResult | null>(async (resolve) => {
    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        // Return best result found so far, or null
        resolve(results[0] || null);
      }
    }, timeoutMs);

    // Set up response interception
    const responseHandler = async (response: Response) => {
      if (resolved) return;
      
      try {
        const reqUrl = response.url();
        const status = response.status();
        
        // Only process successful JSON responses
        if (status < 200 || status >= 400) return;
        const contentType = response.headers()['content-type'] || '';
        if (!contentType.includes('json') && !contentType.includes('graphql')) return;

        // Check if URL matches any known pattern
        for (const pattern of relevantPatterns) {
          const matches = pattern.urlPatterns.some(regex => regex.test(reqUrl));
          if (!matches) continue;

          try {
            const json = await response.json();
            const result = pattern.extract(json);
            
            if (result && result.price && result.price > 0) {
              results.push(result);
              
              // We found a valid price - resolve immediately
              if (!resolved) {
                resolved = true;
                clearTimeout(timeout);
                resolve(result);
              }
              return;
            }
          } catch {
            // JSON parse failed or extraction failed, continue
          }
        }
      } catch {
        // Response might be unavailable (e.g., aborted request)
      }
    };

    page.on('response', responseHandler);

    try {
      // Navigate to the URL
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
      
      // Wait a bit for XHR/Fetch calls to fire
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
      
      // If no result yet, wait a bit more for late API calls
      if (!resolved) {
        await new Promise(r => setTimeout(r, 3000));
      }

      if (!resolved) {
        resolved = true;
        clearTimeout(timeout);
        resolve(results[0] || null);
      }
    } catch (navError) {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeout);
        resolve(results[0] || null);
      }
    } finally {
      page.removeListener('response', responseHandler);
    }
  });
}

/**
 * Try to extract price from any JSON responses already captured during page load.
 * This is a fallback that works with page content (script tags, embedded data).
 */
export async function extractFromEmbeddedData(page: Page, domain: string): Promise<NetworkPriceResult | null> {
  try {
    const data = await page.evaluate(() => {
      const results: any[] = [];
      
      // Check __NEXT_DATA__ (Next.js apps)
      const nextData = (window as any).__NEXT_DATA__;
      if (nextData) results.push({ source: '__NEXT_DATA__', data: nextData });
      
      // Check __NUXT__ (Nuxt.js apps)
      const nuxtData = (window as any).__NUXT__;
      if (nuxtData) results.push({ source: '__NUXT__', data: nuxtData });
      
      // Check __INITIAL_STATE__ (common SSR pattern)
      const initialState = (window as any).__INITIAL_STATE__ || (window as any).__STATE__;
      if (initialState) results.push({ source: '__INITIAL_STATE__', data: initialState });
      
      // Check VTEX runtime
      const vtexRuntime = (window as any).__RUNTIME__;
      if (vtexRuntime) results.push({ source: '__RUNTIME__', data: vtexRuntime });

      // Check window.__PRELOADED_STATE__
      const preloaded = (window as any).__PRELOADED_STATE__;
      if (preloaded) results.push({ source: '__PRELOADED_STATE__', data: preloaded });

      return results;
    });

    for (const entry of data) {
      const price = deepSearchPrice(entry.data);
      if (price && price > 0) {
        return {
          price,
          originalPrice: null,
          currency: 'CLP',
          inStock: null,
          productName: null,
          source: `Embedded Data (${entry.source})`
        };
      }
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Deep search for price-related keys in a JSON object.
 * Looks for common price field names in nested structures.
 */
function deepSearchPrice(obj: any, depth: number = 0): number | null {
  if (depth > 8 || !obj) return null;
  
  if (typeof obj === 'object' && !Array.isArray(obj)) {
    // Priority price keys
    const priceKeys = ['offerPrice', 'sellingPrice', 'spotPrice', 'Price', 'price', 'amount', 'currentPrice'];
    
    for (const key of priceKeys) {
      if (obj[key] !== undefined) {
        const val = typeof obj[key] === 'number' ? obj[key] :
                    typeof obj[key] === 'string' ? parseFloat(obj[key].replace(/[^\d.]/g, '')) : null;
        // Sanity check: Chilean prices are typically > 1000 CLP
        if (val && val > 500 && val < 100000000) {
          return Math.round(val);
        }
      }
    }

    // Recurse into child objects
    for (const key of Object.keys(obj)) {
      const result = deepSearchPrice(obj[key], depth + 1);
      if (result) return result;
    }
  }
  
  if (Array.isArray(obj)) {
    for (const item of obj.slice(0, 5)) { // Limit array traversal
      const result = deepSearchPrice(item, depth + 1);
      if (result) return result;
    }
  }

  return null;
}
