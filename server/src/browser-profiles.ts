/**
 * Browser Profile Rotation & Human-Like Behavior Module
 * 
 * Provides randomized browser profiles (user agents, viewports, locales)
 * and human-like interaction patterns (mouse movement, scrolling, timing delays).
 */

import { Page, BrowserContext, chromium, Browser } from 'playwright';
import { applyStealthToContext } from './stealth';

export interface BrowserProfile {
  name: string;
  userAgent: string;
  viewport: { width: number; height: number };
  platform: string;
  locale: string;
  timezoneId: string;
  isMobile: boolean;
}

/**
 * Realistic browser profiles representing common Chilean user configurations.
 */
const PROFILES: BrowserProfile[] = [
  {
    name: 'Windows Chrome Desktop',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    viewport: { width: 1920, height: 1080 },
    platform: 'Win32',
    locale: 'es-CL',
    timezoneId: 'America/Santiago',
    isMobile: false
  },
  {
    name: 'Windows Chrome Laptop',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    viewport: { width: 1366, height: 768 },
    platform: 'Win32',
    locale: 'es-CL',
    timezoneId: 'America/Santiago',
    isMobile: false
  },
  {
    name: 'macOS Safari',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
    viewport: { width: 1440, height: 900 },
    platform: 'MacIntel',
    locale: 'es-CL',
    timezoneId: 'America/Santiago',
    isMobile: false
  },
  {
    name: 'macOS Chrome',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    viewport: { width: 1680, height: 1050 },
    platform: 'MacIntel',
    locale: 'es-CL',
    timezoneId: 'America/Santiago',
    isMobile: false
  },
  {
    name: 'Windows Edge',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36 Edg/125.0.0.0',
    viewport: { width: 1536, height: 864 },
    platform: 'Win32',
    locale: 'es-CL',
    timezoneId: 'America/Santiago',
    isMobile: false
  },
  {
    name: 'Android Chrome Mobile',
    userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.6422.52 Mobile Safari/537.36',
    viewport: { width: 412, height: 915 },
    platform: 'Linux armv81',
    locale: 'es-CL',
    timezoneId: 'America/Santiago',
    isMobile: true
  },
  {
    name: 'iPhone Safari',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    viewport: { width: 390, height: 844 },
    platform: 'iPhone',
    locale: 'es-CL',
    timezoneId: 'America/Santiago',
    isMobile: true
  }
];

// Track last used profile index per domain to avoid repetition
const lastProfileIndex: Record<string, number> = {};

/**
 * Get a random browser profile, avoiding the same one used last time for a given domain.
 */
export function getRandomProfile(domain?: string): BrowserProfile {
  // Filter to desktop only for price checking (mobile layouts can be different)
  const desktopProfiles = PROFILES.filter(p => !p.isMobile);
  
  let index: number;
  if (domain && lastProfileIndex[domain] !== undefined) {
    // Avoid same profile as last time
    do {
      index = Math.floor(Math.random() * desktopProfiles.length);
    } while (index === lastProfileIndex[domain] && desktopProfiles.length > 1);
  } else {
    index = Math.floor(Math.random() * desktopProfiles.length);
  }

  if (domain) lastProfileIndex[domain] = index;
  return desktopProfiles[index];
}

/**
 * Utility: random number between min and max (inclusive)
 */
export function randomBetween(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

/**
 * Utility: random delay to simulate human timing
 */
export function randomDelay(minMs: number = 500, maxMs: number = 2500): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, randomBetween(minMs, maxMs)));
}

/**
 * Create a stealthy browser + context + page with a randomized profile.
 */
export async function createStealthBrowser(targetUrl: string, domain?: string): Promise<{
  browser: Browser;
  context: BrowserContext;
  page: Page;
  profile: BrowserProfile;
}> {
  const profile = getRandomProfile(domain);
  
  // Proxy configuration
  const proxyServer = process.env.PLAYWRIGHT_PROXY_SERVER;
  const proxy = proxyServer ? {
    server: proxyServer,
    username: process.env.PLAYWRIGHT_PROXY_USERNAME,
    password: process.env.PLAYWRIGHT_PROXY_PASSWORD
  } : undefined;

  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
      '--disable-features=IsolateOrigins,site-per-process',
      '--disable-infobars',
      '--window-size=1920,1080',
      '--disable-extensions',
    ],
    // Optional: point to a specific Chromium build (e.g. when the installed
    // browser does not match the pinned Playwright version)
    ...(process.env.PLAYWRIGHT_CHROMIUM_PATH && { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH }),
    ...(proxy && { proxy: proxy as any })
  });

  const context = await browser.newContext({
    userAgent: profile.userAgent,
    locale: profile.locale,
    timezoneId: profile.timezoneId,
    viewport: profile.viewport,
    ignoreHTTPSErrors: true,
    hasTouch: profile.isMobile,
    isMobile: profile.isMobile,
    javaScriptEnabled: true,
    extraHTTPHeaders: {
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
      'Accept-Language': 'es-CL,es;q=0.9,en-US;q=0.8,en;q=0.7',
      'Accept-Encoding': 'gzip, deflate, br',
      'Upgrade-Insecure-Requests': '1',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-User': '?1',
      'sec-ch-ua': '"Chromium";v="125", "Google Chrome";v="125", "Not.A/Brand";v="24"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': `"${profile.platform === 'Win32' ? 'Windows' : 'macOS'}"`,
      'Cache-Control': 'max-age=0',
    }
  });

  // Apply all stealth patches
  await applyStealthToContext(context);

  const page = await context.newPage();

  return { browser, context, page, profile };
}

/**
 * Simulate human-like mouse movements on the page.
 * Moves the cursor in natural bezier-like paths.
 */
export async function simulateHumanMouse(page: Page): Promise<void> {
  try {
    const viewport = page.viewportSize();
    if (!viewport) return;

    // Generate 2-4 random mouse movements
    const movements = randomBetween(2, 4);
    for (let i = 0; i < movements; i++) {
      const x = randomBetween(100, viewport.width - 100);
      const y = randomBetween(100, viewport.height - 200);
      
      await page.mouse.move(x, y, { steps: randomBetween(5, 15) });
      await randomDelay(100, 400);
    }
  } catch {
    // Non-critical, ignore failures
  }
}

/**
 * Simulate human-like scrolling behavior.
 */
export async function simulateHumanScroll(page: Page): Promise<void> {
  try {
    // Scroll down a bit (like looking for the price)
    const scrolls = randomBetween(1, 3);
    for (let i = 0; i < scrolls; i++) {
      const scrollAmount = randomBetween(100, 400);
      await page.mouse.wheel(0, scrollAmount);
      await randomDelay(300, 800);
    }
  } catch {
    // Non-critical
  }
}

/**
 * Accept cookie banners that commonly appear on Chilean store sites.
 * These can block interaction and trigger bot-detection on some sites.
 */
export async function dismissCookieBanners(page: Page): Promise<void> {
  const cookieSelectors = [
    // Common cookie consent buttons
    'button[id*="cookie" i][class*="accept" i]',
    'button[class*="cookie" i][class*="accept" i]',
    'button[data-testid*="cookie" i]',
    '#onetrust-accept-btn-handler',
    '.onetrust-close-btn-handler',
    '#accept-cookies',
    '.accept-cookies',
    '[data-action="accept-cookies"]',
    'button:has-text("Aceptar")',
    'button:has-text("Acepto")',
    'button:has-text("Aceptar cookies")',
    'button:has-text("Aceptar todo")',
    'button:has-text("Accept")',
    'button:has-text("Accept All")',
    'a:has-text("Aceptar")',
    '.cc-btn.cc-dismiss',
    '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll',
  ];

  for (const selector of cookieSelectors) {
    try {
      const el = page.locator(selector).first();
      if (await el.isVisible({ timeout: 500 })) {
        await el.click({ timeout: 1000 });
        await randomDelay(300, 600);
        return; // Only need to dismiss once
      }
    } catch {
      // Try next selector
    }
  }
}

/**
 * Clean up browser resources safely.
 */
export async function closeBrowser(browser: Browser | null, context: BrowserContext | null, page: Page | null): Promise<void> {
  try { if (page) await page.close(); } catch {}
  try { if (context) await context.close(); } catch {}
  try { if (browser) await browser.close(); } catch {}
}
