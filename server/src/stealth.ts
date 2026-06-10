/**
 * Stealth Browser Module
 * Applies anti-detection patches to make Playwright undetectable by anti-bot systems.
 * Covers: WebDriver flag, CDP detection, Chrome runtime, plugins, permissions,
 * WebGL vendor, Canvas fingerprint noise, WebRTC leak prevention.
 */

import { Page, BrowserContext } from 'playwright';

/**
 * Collection of init scripts that patch navigator/window properties
 * to evade common bot-detection fingerprinting techniques.
 */
const STEALTH_SCRIPTS: string[] = [
  // 1. Remove webdriver flag
  `Object.defineProperty(navigator, 'webdriver', { get: () => undefined });`,

  // 2. Fake Chrome runtime (many detectors check for window.chrome)
  `window.chrome = {
    runtime: {
      onMessage: { addListener: function() {}, removeListener: function() {} },
      sendMessage: function() {}
    },
    loadTimes: function() { return {}; },
    csi: function() { return {}; }
  };`,

  // 3. Fake plugins array (headless has empty plugins)
  `Object.defineProperty(navigator, 'plugins', {
    get: () => {
      const plugins = [
        { name: 'Chrome PDF Plugin', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
        { name: 'Chrome PDF Viewer', filename: 'mhjfbmdgcfjbbpaeojofohoefgiehjai', description: '' },
        { name: 'Native Client', filename: 'internal-nacl-plugin', description: '' }
      ];
      plugins.item = (i) => plugins[i] || null;
      plugins.namedItem = (name) => plugins.find(p => p.name === name) || null;
      plugins.refresh = () => {};
      return plugins;
    }
  });`,

  // 4. Fake languages (headless sometimes has empty)
  `Object.defineProperty(navigator, 'languages', { get: () => ['es-CL', 'es', 'en-US', 'en'] });`,

  // 5. Spoof permissions query (notification permission detection)
  `const originalQuery = window.navigator.permissions.query.bind(window.navigator.permissions);
  window.navigator.permissions.query = (parameters) => {
    if (parameters.name === 'notifications') {
      return Promise.resolve({ state: Notification.permission });
    }
    return originalQuery(parameters);
  };`,

  // 6. Prevent WebRTC IP leak
  `const originalRTCPeerConnection = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends originalRTCPeerConnection {
    constructor(config) {
      if (config && config.iceServers) {
        config.iceServers = [];
      }
      super(config);
    }
  };`,

  // 7. Canvas fingerprint noise (add tiny pixel variation)
  `const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;
  HTMLCanvasElement.prototype.toDataURL = function(type) {
    if (this.width > 16 && this.height > 16) {
      const ctx = this.getContext('2d');
      if (ctx) {
        const style = ctx.fillStyle;
        ctx.fillStyle = 'rgba(0,0,1,0.003)';
        ctx.fillRect(0, 0, 1, 1);
        ctx.fillStyle = style;
      }
    }
    return originalToDataURL.apply(this, arguments);
  };`,

  // 8. WebGL vendor/renderer spoofing
  `const getParameter = WebGLRenderingContext.prototype.getParameter;
  WebGLRenderingContext.prototype.getParameter = function(parameter) {
    if (parameter === 37445) return 'Intel Inc.';
    if (parameter === 37446) return 'Intel Iris OpenGL Engine';
    return getParameter.call(this, parameter);
  };
  if (typeof WebGL2RenderingContext !== 'undefined') {
    const getParameter2 = WebGL2RenderingContext.prototype.getParameter;
    WebGL2RenderingContext.prototype.getParameter = function(parameter) {
      if (parameter === 37445) return 'Intel Inc.';
      if (parameter === 37446) return 'Intel Iris OpenGL Engine';
      return getParameter2.call(this, parameter);
    };
  }`,

  // 9. Fake connection info (headless often has missing/different connection)
  `Object.defineProperty(navigator, 'connection', {
    get: () => ({
      effectiveType: '4g',
      rtt: 50,
      downlink: 10,
      saveData: false
    })
  });`,

  // 10. Override CDP detection via stacktrace analysis
  `Error.stackTraceLimit = 50;
  const originalError = Error;
  const handler = {
    construct(target, args) {
      const obj = new target(...args);
      if (obj.stack) {
        obj.stack = obj.stack.replace(/\\n.*?pptr.*?\\n/g, '\\n')
                            .replace(/\\n.*?puppeteer.*?\\n/g, '\\n')
                            .replace(/\\n.*?playwright.*?\\n/g, '\\n');
      }
      return obj;
    }
  };`,

  // 11. Fake hardware concurrency (headless often reports 1-2)
  `Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 });`,

  // 12. Fake device memory
  `Object.defineProperty(navigator, 'deviceMemory', { get: () => 8 });`,

  // 13. Fake platform (ensure consistency)
  `Object.defineProperty(navigator, 'platform', { get: () => 'Win32' });`,
];

/**
 * Apply all stealth patches to a browser context before pages are created.
 */
export async function applyStealthToContext(context: BrowserContext): Promise<void> {
  for (const script of STEALTH_SCRIPTS) {
    await context.addInitScript(script);
  }
}

/**
 * Apply stealth patches to an already-created page (less ideal, use context-level when possible).
 */
export async function applyStealthToPage(page: Page): Promise<void> {
  for (const script of STEALTH_SCRIPTS) {
    await page.addInitScript(script);
  }
}

/**
 * Extra page-level evasions that need to run after navigation (for some detectors)
 */
export async function postNavigationStealth(page: Page): Promise<void> {
  try {
    await page.evaluate(() => {
      // Remove automation-related properties that some detectors check post-load
      try { delete (window as any).cdc_adoQpoasnfa76pfcZLmcfl_Array; } catch {}
      try { delete (window as any).cdc_adoQpoasnfa76pfcZLmcfl_Promise; } catch {}
      try { delete (window as any).cdc_adoQpoasnfa76pfcZLmcfl_Symbol; } catch {}
      try { delete (window as any).__nightmare; } catch {}
      try { delete (window as any).__selenium_evaluate; } catch {}
      try { delete (window as any).__webdriver_script_fn; } catch {}
    });
  } catch {
    // Page might be in a weird state, ignore
  }
}
