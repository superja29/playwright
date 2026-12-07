import 'dotenv/config';
import express, { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import path from 'path';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { ZodError } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from './db';
import { startScheduler, runDueChecksOnce, checkWatcherNow } from './scheduler';
import { runCheck, detectSelector } from './scraper';
import { detectSchema, testCheckSchema, watcherCreateSchema, watcherUpdateSchema } from './validation';

const app = express();
const PORT = Number(process.env.PORT || 3001);

app.use(cors(process.env.CORS_ORIGIN ? { origin: process.env.CORS_ORIGIN.split(',') } : undefined));
app.use(express.json({ limit: '100kb' }));

// ─── Optional HTTP Basic Auth ───────────────────────────────────────────────
// If BASIC_AUTH_USER and BASIC_AUTH_PASSWORD are set, the whole app (SPA + API)
// requires them. The browser shows its native login prompt, so the client needs
// no changes. /api/health stays public for platform health checks.
const AUTH_USER = process.env.BASIC_AUTH_USER;
const AUTH_PASS = process.env.BASIC_AUTH_PASSWORD;

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

if (AUTH_USER && AUTH_PASS) {
  app.use((req, res, next) => {
    if (req.path === '/api/health') return next();
    const header = req.headers.authorization || '';
    const [scheme, encoded] = header.split(' ');
    if (scheme === 'Basic' && encoded) {
      const [user, ...rest] = Buffer.from(encoded, 'base64').toString().split(':');
      if (safeEqual(user, AUTH_USER) && safeEqual(rest.join(':'), AUTH_PASS)) return next();
    }
    res.set('WWW-Authenticate', 'Basic realm="PriceWatch"').status(401).send('Autenticación requerida');
  });
}

// Express 4 does not catch rejected promises: wrap async handlers so a DB error
// returns a 500 instead of crashing the process.
type AsyncHandler = (req: Request, res: Response, next: NextFunction) => Promise<unknown>;
const h = (fn: AsyncHandler) => (req: Request, res: Response, next: NextFunction) => {
  fn(req, res, next).catch(next);
};

// ─── Health ─────────────────────────────────────────────────────────────────
app.get('/api/health', h(async (_req, res) => {
  await prisma.$queryRaw`SELECT 1`;
  res.json({ ok: true });
}));

// ─── Watchers CRUD ──────────────────────────────────────────────────────────
app.get('/api/watchers', h(async (_req, res) => {
  const watchers = await prisma.watcher.findMany({
    orderBy: { created_at: 'desc' },
    include: { checks: { take: 1, orderBy: { created_at: 'desc' } } },
  });
  res.json(watchers);
}));

app.get('/api/watchers/:id', h(async (req, res) => {
  const watcher = await prisma.watcher.findUnique({
    where: { id: req.params.id },
    include: {
      checks: { take: 100, orderBy: { created_at: 'desc' } },
      notifications: { take: 20, orderBy: { sent_at: 'desc' } },
    },
  });
  if (!watcher) return res.status(404).json({ error: 'Watcher no encontrado' });
  res.json(watcher);
}));

app.post('/api/watchers', h(async (req, res) => {
  const data = watcherCreateSchema.parse(req.body);
  const watcher = await prisma.watcher.create({
    data: {
      ...data,
      store_domain: new URL(data.url).hostname,
      out_of_stock_keywords: data.out_of_stock_keywords ?? undefined,
    },
  });
  res.status(201).json(watcher);
}));

app.put('/api/watchers/:id', h(async (req, res) => {
  const data = watcherUpdateSchema.parse(req.body);
  const existing = await prisma.watcher.findUnique({ where: { id: req.params.id } });
  if (!existing) return res.status(404).json({ error: 'Watcher no encontrado' });

  const update: Record<string, unknown> = { ...data };
  if (data.url) update.store_domain = new URL(data.url).hostname;
  if (data.out_of_stock_keywords === null) update.out_of_stock_keywords = Prisma.DbNull;
  // Re-enabling a watcher (e.g. after auto-disable) gives it a fresh start.
  if (data.enabled === true && !existing.enabled) {
    update.health_score = 100;
    update.consecutive_failures = 0;
  }

  const watcher = await prisma.watcher.update({ where: { id: req.params.id }, data: update });
  res.json(watcher);
}));

app.delete('/api/watchers/:id', h(async (req, res) => {
  const result = await prisma.watcher.deleteMany({ where: { id: req.params.id } });
  if (result.count === 0) return res.status(404).json({ error: 'Watcher no encontrado' });
  res.json({ success: true });
}));

// Run a check right now for one watcher (bypasses schedule and domain cooldown).
app.post('/api/watchers/:id/check', h(async (req, res) => {
  const watcher = await prisma.watcher.findUnique({ where: { id: req.params.id } });
  if (!watcher) return res.status(404).json({ error: 'Watcher no encontrado' });
  const result = await checkWatcherNow(watcher);
  res.json(result);
}));

// ─── Wizard endpoints ───────────────────────────────────────────────────────
app.post('/api/detect-selector', h(async (req, res) => {
  const { url } = detectSchema.parse(req.body);
  res.json(await detectSelector(url));
}));

app.post('/api/test-check', h(async (req, res) => {
  const input = testCheckSchema.parse(req.body);
  const result = await runCheck({
    ...input,
    name: '[test]',
    store_domain: new URL(input.url).hostname,
  });
  res.json(result);
}));

// ─── Stats ──────────────────────────────────────────────────────────────────
app.get('/api/stats', h(async (_req, res) => {
  const watchers = await prisma.watcher.findMany({
    select: {
      id: true,
      name: true,
      store_domain: true,
      health_score: true,
      consecutive_failures: true,
      last_strategy_used: true,
      last_challenge_type: true,
      total_checks: true,
      total_blocks: true,
      enabled: true,
    },
    orderBy: { health_score: 'asc' },
  });

  const recentChecks = await prisma.check.findMany({
    take: 100,
    orderBy: { created_at: 'desc' },
    select: {
      status: true,
      extraction_strategy: true,
      challenge_detected: true,
      challenge_type: true,
      challenge_resolved: true,
      response_time_ms: true,
      created_at: true,
    },
  });

  const totalChecks = recentChecks.length;
  const pct = (n: number) => (totalChecks > 0 ? ((n / totalChecks) * 100).toFixed(1) : '0');
  const strategyBreakdown: Record<string, number> = {};
  const challengeBreakdown: Record<string, { total: number; resolved: number }> = {};

  for (const c of recentChecks) {
    if (c.status === 'OK' && c.extraction_strategy) {
      strategyBreakdown[c.extraction_strategy] = (strategyBreakdown[c.extraction_strategy] || 0) + 1;
    }
    if (c.challenge_detected) {
      const type = c.challenge_type || 'UNKNOWN';
      challengeBreakdown[type] ??= { total: 0, resolved: 0 };
      challengeBreakdown[type].total++;
      if (c.challenge_resolved) challengeBreakdown[type].resolved++;
    }
  }

  res.json({
    watchers,
    summary: {
      totalWatchers: watchers.length,
      enabledWatchers: watchers.filter(w => w.enabled).length,
      avgHealthScore: watchers.length > 0
        ? (watchers.reduce((s, w) => s + (w.health_score || 0), 0) / watchers.length).toFixed(1)
        : '100',
      recentSuccessRate: `${pct(recentChecks.filter(c => c.status === 'OK').length)}%`,
      recentBlockRate: `${pct(recentChecks.filter(c => c.status === 'BLOCKED').length)}%`,
      avgResponseTimeMs: totalChecks > 0
        ? Math.round(recentChecks.reduce((s, c) => s + (c.response_time_ms || 0), 0) / totalChecks)
        : 0,
      strategyBreakdown,
      challengeBreakdown,
    },
  });
}));

// Admin: run due checks now (returns immediately; checks continue in background)
app.post('/api/jobs/run-checks', (_req, res) => {
  runDueChecksOnce().catch(e => console.error('[Jobs] run-checks failed:', e));
  res.status(202).json({ message: 'Checks iniciados' });
});

app.use('/api', (_req, res) => res.status(404).json({ error: 'Ruta no encontrada' }));

// ─── SPA static files ───────────────────────────────────────────────────────
const staticDir = path.resolve(__dirname, '../public');
app.use(express.static(staticDir));
app.get('*', (_req, res) => res.sendFile(path.join(staticDir, 'index.html')));

// ─── Error handler ──────────────────────────────────────────────────────────
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof ZodError) {
    return res.status(400).json({
      error: err.issues.map(i => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; '),
      issues: err.issues,
    });
  }
  console.error('[API] Unhandled error:', err);
  res.status(500).json({ error: 'Error interno del servidor' });
});

// ─── Startup ────────────────────────────────────────────────────────────────
function syncSchema(): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['node_modules/prisma/build/index.js', 'db', 'push', '--skip-generate'],
      { cwd: path.resolve(__dirname, '../') },
      (error, stdout, stderr) => {
        if (error) return reject(new Error(stderr || error.message));
        console.log('[DB] Schema in sync');
        resolve();
      }
    );
  });
}

async function seedDemoData() {
  if (process.env.SEED_DEMO_DATA !== 'true') return;
  if ((await prisma.watcher.count()) > 0) return;
  console.log('[DB] Seeding demo watcher');
  await prisma.watcher.create({
    data: {
      name: 'Demo (pausado)',
      url: 'https://www.example.com/',
      store_domain: 'www.example.com',
      price_selector: '',
      enabled: false,
    },
  });
}

async function main() {
  if (process.env.SKIP_DB_PUSH !== 'true') {
    try {
      await syncSchema();
    } catch (e: any) {
      console.error('[DB] prisma db push failed:', e.message);
    }
  }
  await seedDemoData().catch(e => console.error('[DB] Seed failed:', e.message));

  const server = app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });

  if (process.env.DISABLE_SCHEDULER !== 'true') startScheduler();

  const shutdown = async (signal: string) => {
    console.log(`[Server] ${signal} received, shutting down`);
    server.close();
    await prisma.$disconnect().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

process.on('unhandledRejection', reason => {
  console.error('[Server] Unhandled rejection:', reason);
});

main();
