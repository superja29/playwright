/**
 * Scheduler Module - Intelligent Rate Limiting & Domain-Aware Backoff
 * 
 * Improvements over original:
 * - Adaptive backoff: blocked domains get exponentially longer cooldowns
 * - Health score tracking: watchers with failing extractions get degraded
 * - Jitter: randomized timing to avoid predictable request patterns
 * - Domain grouping: never hit the same domain too rapidly
 * - Priority queue: healthier watchers get checked first
 * - Strategy tracking: records which extraction method worked
 */

import cron from 'node-cron';
import { runCheck, CheckResult } from './scraper';
import { Resend } from 'resend';
import { prisma } from './db';

// RESEND_API_KEY is the documented name; RESEND_KEY kept for older deployments.
const resendKey = process.env.RESEND_API_KEY || process.env.RESEND_KEY;
const resend = resendKey ? new Resend(resendKey) : null;

// ─── Domain Rate Limiting State ─────────────────────────────────────────────

interface DomainState {
  lastRunAt: number;
  blockedUntil: number;
  consecutiveBlocks: number;
  lastBlockType: string | null;
}

const domainStates: Record<string, DomainState> = {};

// Configuration (overridable via env vars)
const config = {
  domainMinIntervalMs: Number(process.env.DOMAIN_MIN_INTERVAL_MS || 90000),        // 90s between checks to same domain
  baseBlockCooldownMs: Number(process.env.DOMAIN_BLOCK_COOLDOWN_MS || 3600000),     // 1hr base cooldown on block
  maxBlockCooldownMs: Number(process.env.DOMAIN_MAX_COOLDOWN_MS || 86400000),       // 24hr max cooldown
  healthScoreDecayOnFail: Number(process.env.HEALTH_DECAY_FAIL || 5),               // Points lost on failure
  healthScoreDecayOnBlock: Number(process.env.HEALTH_DECAY_BLOCK || 15),            // Points lost on block
  healthScoreRecoveryOnSuccess: Number(process.env.HEALTH_RECOVERY || 3),           // Points gained on success
  disableThreshold: Number(process.env.HEALTH_DISABLE_THRESHOLD || 10),             // Auto-disable below this score
  maxConcurrentChecks: Number(process.env.MAX_CONCURRENT_CHECKS || 3),              // Max parallel checks
  jitterMaxMs: Number(process.env.JITTER_MAX_MS || 30000),                          // Max random jitter (30s)
  priceDropMinPct: Number(process.env.PRICE_DROP_MIN_PCT || 0),                      // Ignore drops smaller than this %
};

let runInProgress = false;

/**
 * Get or create domain state
 */
function getDomainState(domain: string): DomainState {
  if (!domainStates[domain]) {
    domainStates[domain] = {
      lastRunAt: 0,
      blockedUntil: 0,
      consecutiveBlocks: 0,
      lastBlockType: null
    };
  }
  return domainStates[domain];
}

/**
 * Calculate backoff duration using exponential backoff with jitter.
 * Each consecutive block doubles the cooldown (capped at max).
 */
function calculateBackoff(consecutiveBlocks: number): number {
  const exponentialMs = config.baseBlockCooldownMs * Math.pow(2, Math.min(consecutiveBlocks - 1, 5));
  const cappedMs = Math.min(exponentialMs, config.maxBlockCooldownMs);
  // Add 10-30% jitter
  const jitter = cappedMs * (0.1 + Math.random() * 0.2);
  return Math.round(cappedMs + jitter);
}

/**
 * Add random jitter to avoid predictable patterns.
 */
function addJitter(): number {
  return Math.floor(Math.random() * config.jitterMaxMs);
}

/**
 * Delay utility
 */
function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ─── Main Check Logic ───────────────────────────────────────────────────────

/**
 * Process a single watcher check with full error handling and state updates.
 */
async function checkWatcher(watcher: any, opts: { manual?: boolean } = {}): Promise<CheckResult | null> {
  const domain = watcher.store_domain;
  const domainState = getDomainState(domain);
  
  console.log(`[Scheduler] Running check for "${watcher.name}" (health: ${watcher.health_score?.toFixed(1)})`);

  if (!opts.manual) {
    // Add human-like jitter before the check
    const jitter = Math.floor(Math.random() * 5000) + 1000;
    await delay(jitter);
  }

  let attempt = 0;
  let lastResult: CheckResult | null = null;
  const maxAttempts = opts.manual ? 1 : 2; // Reduced retries (stealth browser + challenge handler should handle most cases)

  while (attempt < maxAttempts) {
    attempt++;
    
    if (attempt > 1) {
      // Exponential backoff between retries
      const retryDelay = attempt * 8000 + Math.floor(Math.random() * 4000);
      console.log(`[Scheduler] Retry ${attempt}/${maxAttempts} for "${watcher.name}" after ${retryDelay}ms`);
      await delay(retryDelay);
    }

    const result = await runCheck(watcher);
    lastResult = result;
    domainState.lastRunAt = Date.now(); // count every hit against the domain, not only successes

    // Store the check in the database
    await prisma.check.create({
      data: {
        watcher_id: watcher.id,
        price_value: result.price_value,
        price_text: result.price_text,
        in_stock: result.in_stock,
        status: result.status,
        error_message: result.error_message,
        raw_excerpt: result.raw_excerpt,
        response_time_ms: result.response_time_ms,
        extraction_strategy: result.extraction_strategy,
        challenge_detected: result.challenge_detected,
        challenge_type: result.challenge_type,
        challenge_resolved: result.challenge_resolved
      }
    });

    if (result.status === 'OK') {
      // ✅ Success! Update health score and domain state
      domainState.consecutiveBlocks = 0;

      const newHealthScore = Math.min(100, (watcher.health_score || 100) + config.healthScoreRecoveryOnSuccess);
      
      await prisma.watcher.update({
        where: { id: watcher.id },
        data: {
          health_score: newHealthScore,
          consecutive_failures: 0,
          last_strategy_used: result.extraction_strategy,
          last_challenge_type: result.challenge_detected ? result.challenge_type : watcher.last_challenge_type,
          total_checks: { increment: 1 }
        }
      });

      // Check for notifications (price drop, target, back in stock)
      await checkNotifications(watcher, result);
      return result;
    }

    if (result.status === 'BLOCKED') {
      // 🚫 Blocked - apply domain cooldown
      domainState.consecutiveBlocks++;
      domainState.lastBlockType = result.challenge_type;
      const cooldown = calculateBackoff(domainState.consecutiveBlocks);
      domainState.blockedUntil = Date.now() + cooldown;

      const newHealthScore = Math.max(0, (watcher.health_score || 100) - config.healthScoreDecayOnBlock);

      await prisma.watcher.update({
        where: { id: watcher.id },
        data: {
          health_score: newHealthScore,
          consecutive_failures: { increment: 1 },
          last_challenge_type: result.challenge_type,
          total_checks: { increment: 1 },
          total_blocks: { increment: 1 }
        }
      });

      console.log(`[Scheduler] Domain "${domain}" BLOCKED (${result.challenge_type}). Cooldown: ${Math.round(cooldown / 60000)}min. Consecutive blocks: ${domainState.consecutiveBlocks}`);

      await maybeAutoDisable(watcher, newHealthScore, `bloqueos continuos (último: ${result.challenge_type})`);
      return result; // Don't retry on blocks
    }

    // FAILED - might be transient, retry if attempts remain
    if (attempt >= maxAttempts) {
      const newHealthScore = Math.max(0, (watcher.health_score || 100) - config.healthScoreDecayOnFail);
      
      await prisma.watcher.update({
        where: { id: watcher.id },
        data: {
          health_score: newHealthScore,
          consecutive_failures: { increment: 1 },
          total_checks: { increment: 1 }
        }
      });

      console.log(`[Scheduler] Check FAILED for "${watcher.name}" after ${maxAttempts} attempts: ${result.error_message}`);
      await maybeAutoDisable(watcher, newHealthScore, `fallos continuos (${result.error_message})`);
    }
  }
  return lastResult;
}

async function maybeAutoDisable(watcher: any, healthScore: number, reason: string): Promise<void> {
  if (healthScore > config.disableThreshold || !watcher.enabled) return;
  await prisma.watcher.update({ where: { id: watcher.id }, data: { enabled: false } });
  console.log(`[Scheduler] Watcher "${watcher.name}" AUTO-DISABLED (health: ${healthScore})`);
  await sendNotification(watcher, 'WATCHER_DISABLED',
    `Watcher "${watcher.name}" fue desactivado automáticamente por ${reason} (health: ${healthScore.toFixed(0)}%).`);
}

/**
 * Run a check immediately (from the UI "check now" button).
 * Skips jitter, retries and domain cooldowns, but records the result and
 * updates health/notifications exactly like a scheduled check.
 */
export async function checkWatcherNow(watcher: any): Promise<CheckResult | null> {
  return checkWatcher(watcher, { manual: true });
}

/**
 * Check if notifications should be sent based on price changes/stock changes.
 */
async function checkNotifications(watcher: any, result: CheckResult): Promise<void> {
  // Previous successful check (the one just stored is the newest, so skip it)
  const previous = await prisma.check.findFirst({
    where: { watcher_id: watcher.id, status: 'OK' },
    orderBy: { created_at: 'desc' },
    skip: 1
  });

  if (!previous) return;
  const fmt = (n: number) => `$${n.toLocaleString('es-CL')}`;

  // Price drop alert
  if (watcher.alert_on_drop && result.price_value && previous.price_value && result.price_value < previous.price_value) {
    const dropPct = (previous.price_value - result.price_value) / previous.price_value * 100;
    if (dropPct >= config.priceDropMinPct) {
      await sendNotification(watcher, 'PRICE_DROP',
        `¡Precio bajó ${dropPct.toFixed(1)}%! De ${fmt(previous.price_value)} a ${fmt(result.price_value)}`);
    }
  }

  // Target price alert: only when crossing the threshold, not on every check below it
  if (watcher.target_price && result.price_value && result.price_value <= watcher.target_price &&
      (previous.price_value == null || previous.price_value > watcher.target_price)) {
    await sendNotification(watcher, 'TARGET_REACHED',
      `¡Precio objetivo alcanzado! Precio actual: ${fmt(result.price_value)} (Objetivo: ${fmt(watcher.target_price)})`);
  }

  // Back in stock alert
  if (watcher.alert_on_back_in_stock && result.in_stock === true && previous.in_stock === false) {
    await sendNotification(watcher, 'BACK_IN_STOCK', `¡El producto volvió al stock!`);
  }
}

function escapeHtml(s: string): string {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

/**
 * Send notification via email and record in database.
 */
async function sendNotification(watcher: any, type: string, message: string): Promise<void> {
  console.log(`[Notification] ${type} for "${watcher.name}": ${message}`);

  let status = 'LOGGED';
  const toEmail = process.env.NOTIFICATION_EMAIL;

  if (resend && toEmail) {
    try {
      const { error } = await resend.emails.send({
        from: process.env.NOTIFICATION_FROM || 'PriceWatch CL <onboarding@resend.dev>',
        to: toEmail.split(',').map(e => e.trim()),
        subject: `PriceWatch: ${watcher.name} - ${type.replace(/_/g, ' ')}`,
        html: `
          <div style="font-family: sans-serif; max-width: 600px;">
            <h2 style="color: #1a56db;">PriceWatch CL</h2>
            <p style="font-size: 16px;">${escapeHtml(message)}</p>
            <p><a href="${escapeHtml(watcher.url)}" style="background: #1a56db; color: white; padding: 10px 20px; border-radius: 4px; text-decoration: none;">Ver Producto</a></p>
            <hr style="margin-top: 20px; border-color: #e5e7eb;"/>
            <p style="font-size: 12px; color: #6b7280;">Watcher: ${escapeHtml(watcher.name)}</p>
          </div>
        `
      });
      status = error ? 'FAILED' : 'SENT';
      if (error) console.error('[Notification] Resend error:', error);
    } catch (e) {
      status = 'FAILED';
      console.error('[Notification] Failed to send email:', e);
    }
  } else if (resend && !toEmail) {
    console.warn('[Notification] RESEND_API_KEY set but NOTIFICATION_EMAIL is missing; only logging.');
  }

  await prisma.notification.create({
    data: {
      watcher_id: watcher.id,
      type,
      channel: 'EMAIL',
      status,
      payload: { message, url: watcher.url }
    }
  });
}

// ─── Scheduler Entry Points ─────────────────────────────────────────────────

/**
 * Run due checks with intelligent scheduling.
 * Respects domain rate limits, block cooldowns, and health scores.
 */
export async function runDueChecksOnce(): Promise<void> {
  if (runInProgress) {
    console.log('[Scheduler] Previous run still in progress, skipping this tick');
    return;
  }
  runInProgress = true;
  try {
    await runDueChecksInner();
  } finally {
    runInProgress = false;
  }
}

async function runDueChecksInner(): Promise<void> {
  const watchers = await prisma.watcher.findMany({ 
    where: { enabled: true },
    orderBy: { health_score: 'desc' }, // Healthier watchers first
    include: { checks: { take: 1, orderBy: { created_at: 'desc' }, select: { created_at: true } } }
  });
  
  const now = Date.now();
  const checksToRun: any[] = [];

  for (const watcher of watchers) {
    const domain = watcher.store_domain;
    const domainState = getDomainState(domain);

    // Skip if domain is in block cooldown
    if (now < domainState.blockedUntil) {
      continue;
    }

    // Skip if domain was checked too recently
    if (now - domainState.lastRunAt < config.domainMinIntervalMs) {
      continue;
    }

    // Check if this watcher is due for a check
    const lastCheck = watcher.checks[0];

    const frequencyMs = watcher.check_frequency_minutes * 60000;
    const jitter = addJitter(); // Add jitter to avoid predictable patterns
    const nextRunTime = lastCheck
      ? lastCheck.created_at.getTime() + frequencyMs + jitter
      : now; // Run immediately if never checked

    if (now < nextRunTime) {
      continue;
    }

    checksToRun.push(watcher);
  }

  if (checksToRun.length === 0) return;

  console.log(`[Scheduler] ${checksToRun.length} checks due. Running up to ${config.maxConcurrentChecks} in parallel.`);

  // Group by domain to ensure we don't hit same domain simultaneously
  const byDomain: Record<string, any[]> = {};
  for (const w of checksToRun) {
    const d = w.store_domain;
    if (!byDomain[d]) byDomain[d] = [];
    byDomain[d].push(w);
  }

  // Process one watcher per domain at a time, in batches
  const domainQueues = Object.values(byDomain).map(watchers => watchers[0]); // One per domain
  
  // Run in batches of maxConcurrentChecks
  for (let i = 0; i < domainQueues.length; i += config.maxConcurrentChecks) {
    const batch = domainQueues.slice(i, i + config.maxConcurrentChecks);
    
    await Promise.allSettled(
      batch.map(watcher => checkWatcher(watcher))
    );

    // Small delay between batches
    if (i + config.maxConcurrentChecks < domainQueues.length) {
      await delay(2000 + Math.floor(Math.random() * 3000));
    }
  }
}

/**
 * Start the cron scheduler.
 * Runs every 2 minutes (instead of every minute) to reduce detection risk.
 */
export function startScheduler(): void {
  const cronExpression = process.env.SCHEDULER_CRON || '*/2 * * * *';
  
  cron.schedule(cronExpression, async () => {
    try {
      await runDueChecksOnce();
    } catch (error) {
      console.error('[Scheduler] Error in scheduled run:', error);
    }
  });

  console.log(`[Scheduler] Started with cron: "${cronExpression}"`);
  console.log(`[Scheduler] Config: minInterval=${config.domainMinIntervalMs}ms, baseCooldown=${config.baseBlockCooldownMs}ms, maxConcurrent=${config.maxConcurrentChecks}`);
}
