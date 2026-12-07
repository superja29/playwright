import { z } from 'zod';
import net from 'net';

const PRIVATE_HOST_PATTERNS = [
  /^localhost$/i,
  /\.localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /^metadata\.google\.internal$/i,
];

function isPrivateIp(host: string): boolean {
  if (!net.isIP(host)) return false;
  if (net.isIPv6(host)) {
    const h = host.toLowerCase();
    return h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80') || h === '::';
  }
  const [a, b] = host.split('.').map(Number);
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/**
 * Only allow public http(s) product URLs. Prevents the scraper from being
 * pointed at the container's own network (localhost, cloud metadata, etc.).
 */
export const productUrl = z
  .string()
  .trim()
  .url('URL inválida')
  .refine(u => {
    const { protocol } = new URL(u);
    return protocol === 'http:' || protocol === 'https:';
  }, 'Solo se permiten URLs http(s)')
  .refine(u => {
    const host = new URL(u).hostname.replace(/^\[|\]$/g, '');
    if (process.env.ALLOW_PRIVATE_URLS === 'true') return true;
    return !isPrivateIp(host) && !PRIVATE_HOST_PATTERNS.some(p => p.test(host));
  }, 'No se permiten direcciones locales o privadas');

const keywords = z
  .union([z.array(z.string()), z.string()])
  .nullable()
  .optional()
  .transform(v => {
    if (v == null) return v;
    if (Array.isArray(v)) return v.map(s => s.trim()).filter(Boolean);
    // Accept JSON arrays or comma-separated strings
    try {
      const parsed = JSON.parse(v);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {}
    return v.split(',').map(s => s.trim()).filter(Boolean);
  });

const optionalInt = z
  .union([z.coerce.number().int().positive(), z.literal(''), z.null()])
  .optional()
  .transform(v => (v === '' ? null : v));

export const AVAILABILITY_STRATEGIES = [
  'PRICE_SELECTOR_ONLY',
  'OUT_OF_STOCK_TEXT_PRESENT',
  'STOCK_TEXT_SELECTOR',
] as const;

export const watcherCreateSchema = z.object({
  name: z.string().trim().min(1, 'El nombre es obligatorio').max(200),
  url: productUrl,
  currency: z.string().trim().min(1).max(10).default('CLP'),
  price_selector: z.string().trim().max(500).default(''),
  stock_selector: z.string().trim().max(500).nullable().optional(),
  availability_strategy: z.enum(AVAILABILITY_STRATEGIES).default('PRICE_SELECTOR_ONLY'),
  out_of_stock_keywords: keywords,
  target_price: optionalInt,
  alert_on_drop: z.boolean().default(true),
  alert_on_back_in_stock: z.boolean().default(true),
  check_frequency_minutes: z.coerce.number().int().min(5, 'Mínimo 5 minutos').max(10080).default(60),
  enabled: z.boolean().default(true),
});

export const watcherUpdateSchema = watcherCreateSchema.partial().strict();

export const testCheckSchema = z.object({
  url: productUrl,
  price_selector: z.string().trim().max(500).optional().default(''),
  stock_selector: z.string().trim().max(500).nullable().optional(),
  availability_strategy: z.enum(AVAILABILITY_STRATEGIES).optional().default('PRICE_SELECTOR_ONLY'),
  out_of_stock_keywords: keywords,
});

export const detectSchema = z.object({ url: productUrl });
