/**
 * Challenge Handler Module
 * 
 * Detects and handles anti-bot challenges from:
 * - Cloudflare (Under Attack Mode, Turnstile, JS Challenge)
 * - DataDome
 * - PerimeterX / HUMAN
 * - Generic JS challenges (reCAPTCHA-like interstitials)
 * 
 * Strategy: Wait for the challenge to auto-resolve (many JS challenges
 * complete automatically if the browser looks legitimate enough).
 */

import { Page, Response } from 'playwright';
import { postNavigationStealth } from './stealth';
import { simulateHumanMouse, simulateHumanScroll, randomDelay } from './browser-profiles';

export type ChallengeType = 
  | 'CLOUDFLARE_JS'
  | 'CLOUDFLARE_TURNSTILE'
  | 'CLOUDFLARE_MANAGED'
  | 'DATADOME'
  | 'PERIMETERX'
  | 'RECAPTCHA'
  | 'GENERIC_CHALLENGE'
  | 'NONE';

export interface ChallengeResult {
  detected: boolean;
  type: ChallengeType;
  resolved: boolean;
  waitedMs: number;
  finalUrl: string;
}

/**
 * Patterns that indicate a challenge/block page.
 */
const CHALLENGE_INDICATORS = {
  cloudflareJS: [
    'checking your browser',
    'checking if the site connection is secure',
    'just a moment',
    'please wait',
    'cf-browser-verification',
    'cf_chl_opt',
    '_cf_chl_',
  ],
  cloudflareTurnstile: [
    'challenges.cloudflare.com/turnstile',
    'cf-turnstile',
    'turnstile-wrapper',
  ],
  cloudflareManaged: [
    'cf-challenge-running',
    'managed_checking',
    'challenge-platform',
  ],
  dataDome: [
    'datadome',
    'dd.js',
    'geo.captcha-delivery.com',
  ],
  perimeterX: [
    'perimeterx',
    'px-captcha',
    'human-challenge',
    '_pxhd',
  ],
  recaptcha: [
    'recaptcha',
    'g-recaptcha',
    'grecaptcha',
  ],
  generic: [
    'bot detected',
    'access denied',
    'security check',
    'robot check',
    'please verify',
    'are you human',
    'not a robot',
  ]
};

/**
 * Detect what type of challenge is present on the page.
 */
export async function detectChallenge(page: Page, response: Response | null): Promise<ChallengeType> {
  // Check HTTP status first
  if (response) {
    const status = response.status();
    // Cloudflare typically returns 403 or 503 for challenges
    if (status === 503) {
      const serverHeader = response.headers()['server'] || '';
      if (serverHeader.toLowerCase().includes('cloudflare')) {
        return 'CLOUDFLARE_JS';
      }
    }
    if (status === 403) {
      const serverHeader = response.headers()['server'] || '';
      if (serverHeader.toLowerCase().includes('cloudflare')) {
        return 'CLOUDFLARE_MANAGED';
      }
    }
  }

  // Check page content
  try {
    const content = await page.content();
    const lowerContent = content.toLowerCase();

    // Check Cloudflare Turnstile first (specific widget)
    for (const indicator of CHALLENGE_INDICATORS.cloudflareTurnstile) {
      if (lowerContent.includes(indicator)) return 'CLOUDFLARE_TURNSTILE';
    }

    // Check Cloudflare Managed Challenge
    for (const indicator of CHALLENGE_INDICATORS.cloudflareManaged) {
      if (lowerContent.includes(indicator)) return 'CLOUDFLARE_MANAGED';
    }

    // Check Cloudflare JS Challenge  
    for (const indicator of CHALLENGE_INDICATORS.cloudflareJS) {
      if (lowerContent.includes(indicator)) return 'CLOUDFLARE_JS';
    }

    // Check DataDome
    for (const indicator of CHALLENGE_INDICATORS.dataDome) {
      if (lowerContent.includes(indicator)) return 'DATADOME';
    }

    // Check PerimeterX
    for (const indicator of CHALLENGE_INDICATORS.perimeterX) {
      if (lowerContent.includes(indicator)) return 'PERIMETERX';
    }

    // Check reCAPTCHA
    for (const indicator of CHALLENGE_INDICATORS.recaptcha) {
      if (lowerContent.includes(indicator)) {
        // Only flag if it's blocking (not just a login captcha)
        const title = await page.title();
        if (title.toLowerCase().includes('security') || title.toLowerCase().includes('check')) {
          return 'RECAPTCHA';
        }
      }
    }

    // Generic challenge check
    const title = (await page.title()).toLowerCase();
    const bodyText = await page.locator('body').innerText().catch(() => '');
    const combinedText = (title + ' ' + bodyText).toLowerCase();
    
    for (const indicator of CHALLENGE_INDICATORS.generic) {
      if (combinedText.includes(indicator)) return 'GENERIC_CHALLENGE';
    }

  } catch {
    // If we can't read the page, might be a very aggressive block
  }

  return 'NONE';
}

/**
 * Attempt to wait for a challenge to auto-resolve.
 * Many Cloudflare JS challenges resolve within 5-10 seconds if the browser
 * passes fingerprint checks (which our stealth module helps with).
 * 
 * Strategy:
 * 1. Apply post-navigation stealth patches
 * 2. Simulate human presence (mouse movement, scroll)
 * 3. Wait for navigation/redirect that indicates challenge passed
 * 4. If Turnstile checkbox visible, attempt to click it
 */
export async function waitForChallengeResolution(
  page: Page,
  challengeType: ChallengeType,
  maxWaitMs: number = 30000
): Promise<ChallengeResult> {
  const startTime = Date.now();
  
  // Apply post-navigation stealth
  await postNavigationStealth(page);

  // Simulate human presence
  await simulateHumanMouse(page);
  await randomDelay(500, 1500);

  switch (challengeType) {
    case 'CLOUDFLARE_JS':
      return await handleCloudflareJS(page, maxWaitMs, startTime);
    
    case 'CLOUDFLARE_TURNSTILE':
      return await handleCloudflareTurnstile(page, maxWaitMs, startTime);
    
    case 'CLOUDFLARE_MANAGED':
      return await handleCloudflareManaged(page, maxWaitMs, startTime);
    
    case 'DATADOME':
      return await handleGenericWait(page, maxWaitMs, startTime, 'DATADOME');
    
    case 'PERIMETERX':
      return await handleGenericWait(page, maxWaitMs, startTime, 'PERIMETERX');
    
    default:
      return await handleGenericWait(page, maxWaitMs, startTime, challengeType);
  }
}

/**
 * Handle Cloudflare JS Challenge (the "Please wait..." page).
 * These typically auto-resolve in 5 seconds if the browser isn't detected as a bot.
 */
async function handleCloudflareJS(page: Page, maxWaitMs: number, startTime: number): Promise<ChallengeResult> {
  const checkInterval = 2000;
  let elapsed = 0;

  while (elapsed < maxWaitMs) {
    await randomDelay(checkInterval - 500, checkInterval + 500);
    elapsed = Date.now() - startTime;

    // Check if we've been redirected away from the challenge
    const currentType = await detectChallenge(page, null);
    if (currentType === 'NONE') {
      return {
        detected: true,
        type: 'CLOUDFLARE_JS',
        resolved: true,
        waitedMs: elapsed,
        finalUrl: page.url()
      };
    }

    // Check if the page has actual product content now
    const hasContent = await hasProductContent(page);
    if (hasContent) {
      return {
        detected: true,
        type: 'CLOUDFLARE_JS',
        resolved: true,
        waitedMs: elapsed,
        finalUrl: page.url()
      };
    }

    // Simulate some mouse movement to appear human
    await simulateHumanMouse(page);
  }

  return {
    detected: true,
    type: 'CLOUDFLARE_JS',
    resolved: false,
    waitedMs: Date.now() - startTime,
    finalUrl: page.url()
  };
}

/**
 * Handle Cloudflare Turnstile widget.
 * Try to find and click the checkbox/iframe if it appears.
 */
async function handleCloudflareTurnstile(page: Page, maxWaitMs: number, startTime: number): Promise<ChallengeResult> {
  // Wait for the turnstile iframe to appear
  await randomDelay(2000, 4000);
  
  try {
    // Try to find the Turnstile iframe and interact with it
    const turnstileFrame = page.frameLocator('iframe[src*="challenges.cloudflare.com"]');
    const checkbox = turnstileFrame.locator('input[type="checkbox"], .cb-lb');
    
    if (await checkbox.isVisible({ timeout: 5000 })) {
      await randomDelay(500, 1500);
      await checkbox.click();
      await randomDelay(2000, 4000);
    }
  } catch {
    // Turnstile might auto-resolve without clicking
  }

  // Wait for resolution
  let elapsed = Date.now() - startTime;
  while (elapsed < maxWaitMs) {
    await randomDelay(2000, 3000);
    elapsed = Date.now() - startTime;

    const currentType = await detectChallenge(page, null);
    if (currentType === 'NONE') {
      return {
        detected: true,
        type: 'CLOUDFLARE_TURNSTILE',
        resolved: true,
        waitedMs: elapsed,
        finalUrl: page.url()
      };
    }

    if (await hasProductContent(page)) {
      return {
        detected: true,
        type: 'CLOUDFLARE_TURNSTILE',
        resolved: true,
        waitedMs: elapsed,
        finalUrl: page.url()
      };
    }
  }

  return {
    detected: true,
    type: 'CLOUDFLARE_TURNSTILE',
    resolved: false,
    waitedMs: Date.now() - startTime,
    finalUrl: page.url()
  };
}

/**
 * Handle Cloudflare Managed Challenge (interactive challenge).
 * These are harder - they sometimes require checkbox click, sometimes auto-resolve.
 */
async function handleCloudflareManaged(page: Page, maxWaitMs: number, startTime: number): Promise<ChallengeResult> {
  // Simulate human behavior
  await simulateHumanScroll(page);
  await randomDelay(1000, 3000);
  await simulateHumanMouse(page);

  // Try to click any visible "Verify" or checkbox buttons
  const verifySelectors = [
    'input[type="checkbox"]',
    '#challenge-stage input',
    '.challenge-solver button',
    'button:has-text("Verify")',
    'button:has-text("Verificar")',
  ];

  for (const selector of verifySelectors) {
    try {
      const el = page.locator(selector).first();
      if (await el.isVisible({ timeout: 2000 })) {
        await randomDelay(800, 2000);
        await el.click();
        await randomDelay(3000, 5000);
        break;
      }
    } catch {}
  }

  // Wait for resolution
  let elapsed = Date.now() - startTime;
  while (elapsed < maxWaitMs) {
    await randomDelay(2000, 4000);
    elapsed = Date.now() - startTime;

    const currentType = await detectChallenge(page, null);
    if (currentType === 'NONE' || await hasProductContent(page)) {
      return {
        detected: true,
        type: 'CLOUDFLARE_MANAGED',
        resolved: true,
        waitedMs: elapsed,
        finalUrl: page.url()
      };
    }
  }

  return {
    detected: true,
    type: 'CLOUDFLARE_MANAGED',
    resolved: false,
    waitedMs: Date.now() - startTime,
    finalUrl: page.url()
  };
}

/**
 * Generic wait handler for unknown or unsupported challenges.
 * Simply waits and checks periodically if the page resolves.
 */
async function handleGenericWait(
  page: Page, 
  maxWaitMs: number, 
  startTime: number, 
  type: ChallengeType
): Promise<ChallengeResult> {
  await simulateHumanMouse(page);
  await simulateHumanScroll(page);

  let elapsed = Date.now() - startTime;
  while (elapsed < maxWaitMs) {
    await randomDelay(3000, 5000);
    elapsed = Date.now() - startTime;

    const currentType = await detectChallenge(page, null);
    if (currentType === 'NONE' || await hasProductContent(page)) {
      return {
        detected: true,
        type,
        resolved: true,
        waitedMs: elapsed,
        finalUrl: page.url()
      };
    }
  }

  return {
    detected: true,
    type,
    resolved: false,
    waitedMs: Date.now() - startTime,
    finalUrl: page.url()
  };
}

/**
 * Check if the page has actual product content (not a challenge page).
 * If we can find structured data or typical product elements, the challenge is resolved.
 */
async function hasProductContent(page: Page): Promise<boolean> {
  try {
    const indicators = await page.evaluate(() => {
      // Check for JSON-LD product data
      const ldScripts = document.querySelectorAll('script[type="application/ld+json"]');
      for (const script of ldScripts) {
        try {
          const data = JSON.parse(script.textContent || '');
          if (data['@type'] === 'Product' || data?.['@graph']?.some((i: any) => i['@type'] === 'Product')) {
            return true;
          }
        } catch {}
      }

      // Check for price-related meta tags
      if (document.querySelector('meta[property="product:price:amount"]')) return true;
      if (document.querySelector('[itemprop="price"]')) return true;

      // Check for common product page elements
      if (document.querySelector('[data-product-id]')) return true;
      if (document.querySelector('.product-detail, .product-page, .pdp-main')) return true;

      // Check page title doesn't look like a challenge page
      const title = document.title.toLowerCase();
      if (title.includes('security') || title.includes('check') || title.includes('moment')) {
        return false;
      }

      // If body has significant text content (>500 chars), probably not a challenge page
      const bodyText = document.body?.innerText || '';
      if (bodyText.length > 500) return true;

      return false;
    });

    return indicators;
  } catch {
    return false;
  }
}

/**
 * Full navigation with challenge handling.
 * Navigates to URL, detects challenges, and attempts to resolve them.
 * 
 * @returns The challenge result including whether it was resolved.
 */
export async function navigateWithChallengeHandling(
  page: Page, 
  url: string,
  maxChallengeWaitMs: number = 30000
): Promise<{ response: Response | null; challenge: ChallengeResult }> {
  let response: Response | null = null;

  try {
    response = await page.goto(url, { 
      waitUntil: 'domcontentloaded', 
      timeout: 20000 
    });
  } catch (error: any) {
    // Navigation timeout - might still be on a challenge page
    if (!error.message?.includes('timeout')) {
      throw error;
    }
  }

  // Give page a moment to settle
  await randomDelay(1000, 2000);

  // Detect if we're on a challenge page
  const challengeType = await detectChallenge(page, response);

  if (challengeType === 'NONE') {
    return {
      response,
      challenge: {
        detected: false,
        type: 'NONE',
        resolved: true,
        waitedMs: 0,
        finalUrl: page.url()
      }
    };
  }

  console.log(`[ChallengeHandler] Detected ${challengeType} challenge for ${url}`);
  
  // Attempt to resolve the challenge
  const result = await waitForChallengeResolution(page, challengeType, maxChallengeWaitMs);
  
  if (result.resolved) {
    console.log(`[ChallengeHandler] ${challengeType} resolved after ${result.waitedMs}ms`);
  } else {
    console.log(`[ChallengeHandler] ${challengeType} NOT resolved after ${result.waitedMs}ms`);
  }

  return { response, challenge: result };
}
