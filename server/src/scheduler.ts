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
import { PrismaClient } from '@prisma/client';
import { runCheck, CheckResult } from './scraper';
import { Resend } from 'resend';

const prisma = new PrismaClient();
const resend = process.env.RESEND_KEY ? new Resend(process.env.RESEND_KEY) : null;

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
};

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
async function checkWatcher(watcher: any): Promise<void> {
  const domain = watcher.store_domain;
  const domainState = getDomainState(domain);
  
  console.log(`[Scheduler] Running check for "${watcher.name}" (health: ${watcher.health_score?.toFixed(1)})`);

  // Add human-like jitter before the check
  const jitter = Math.floor(Math.random() * 5000) + 1000;
  await delay(jitter);

  let attempt = 0;
  let lastResult: CheckResult | null = null;
  const maxAttempts = 2; // Reduced retries (stealth browser + challenge handler should handle most cases)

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
      domainState.lastRunAt = Date.now();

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
      return;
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

      // Auto-disable if health is too low
      if (newHealthScore <= config.disableThreshold) {
        await prisma.watcher.update({
          where: { id: watcher.id },
          data: { enabled: false }
        });
        console.log(`[Scheduler] Watcher "${watcher.name}" AUTO-DISABLED (health: ${newHealthScore})`);
        await sendNotification(watcher, 'WATCHER_DISABLED', 
          `Watcher "${watcher.name}" fue desactivado automáticamente por bloqueos continuos (health: ${newHealthScore.toFixed(0)}%). Último bloqueo: ${result.challenge_type}`);
      }

      return; // Don't retry on blocks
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
    }
  }
}

/**
 * Check if notifications should be sent based on price changes/stock changes.
 */
async function checkNotifications(watcher: any, result: CheckResult): Promise<void> {
  const lastSuccessfulCheck = await prisma.check.findFirst({
    where: { 
      watcher_id: watcher.id, 
      status: 'OK',
      id: { not: undefined } // Exclude the one we just created
    },
    orderBy: { created_at: 'desc' },
    skip: 1 // Skip the one we just created
  });

  if (!lastSuccessfulCheck) return;

  // Price drop alert
  if (watcher.alert_on_drop && result.price_value && lastSuccessfulCheck.price_value) {
    if (result.price_value < lastSuccessfulCheck.price_value) {
      const dropPct = ((lastSuccessfulCheck.price_value - result.price_value) / lastSuccessfulCheck.price_value * 100).toFixed(1);
      await sendNotification(watcher, 'PRICE_DROP', 
        `¡Precio bajó ${dropPct}%! De $${lastSuccessfulCheck.price_value.toLocaleString('es-CL')} a $${result.price_value.toLocaleString('es-CL')}`);
    }
  }

  // Target price alert
  if (watcher.target_price && result.price_value && result.price_value <= watcher.target_price) {
    await sendNotification(watcher, 'TARGET_REACHED', 
      `¡Precio objetivo alcanzado! Precio actual: $${result.price_value.toLocaleString('es-CL')} (Objetivo: $${watcher.target_price.toLocaleString('es-CL')})`);
  }

  // Back in stock alert
  if (watcher.alert_on_back_in_stock && result.in_stock === true && lastSuccessfulCheck.in_stock === false) {
    await sendNotification(watcher, 'BACK_IN_STOCK', `¡El producto volvió al stock!`);
  }
}

/**
 * Send notification via email and record in database.
 */
async function sendNotification(watcher: any, type: string, message: string): Promise<void> {
  console.log(`[Notification] ${type} for "${watcher.name}": ${message}`);

  const notifStatus = resend ? 'SENT' : 'LOGGED';
  
  await prisma.notification.create({
    data: {
      watcher_id: watcher.id,
      type,
      channel: 'EMAIL',
      status: notifStatus,
      payload: { message, url: watcher.url }
    }
  });

  if (resend) {
    try {
      const toEmail = process.env.NOTIFICATION_EMAIL || 'user@example.com';
      await resend.emails.send({
        from: 'PriceWatch CL <onboarding@resend.dev>',
        to: [toEmail],
        subject: `🏷️ PriceWatch: ${watcher.name} - ${type.replace(/_/g, ' ')}`,
        html: `
          <div style="font-family: sans-serif; max-width: 600px;">
            <h2 style="color: #1a56db;">PriceWatch CL</h2>
            <p style="font-size: 16px;">${message}</p>
            <p><a href="${watcher.url}" style="background: #1a56db; color: white; padding: 10px 20px; border-radius: 4px; text-decoration: none;">Ver Producto</a></p>
            <hr style="margin-top: 20px; border-color: #e5e7eb;"/>
            <p style="font-size: 12px; color: #6b7280;">Watcher: ${watcher.name} | Estrategia: ${watcher.last_strategy_used || 'N/A'}</p>
          </div>
        `
      });
    } catch (e) {
      console.error('[Notification] Failed to send email:', e);
    }
  }
}

// ─── Scheduler Entry Points ─────────────────────────────────────────────────

/**
 * Run due checks with intelligent scheduling.
 * Respects domain rate limits, block cooldowns, and health scores.
 */
export async function runDueChecksOnce(): Promise<void> {
  const watchers = await prisma.watcher.findMany({ 
    where: { enabled: true },
    orderBy: { health_score: 'desc' } // Healthier watchers first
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
    const lastCheck = await prisma.check.findFirst({
      where: { watcher_id: watcher.id },
      orderBy: { created_at: 'desc' }
    });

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
