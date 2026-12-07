const BASE = import.meta.env.VITE_API_URL || window.location.origin;

/** fetch JSON from the API; throws an Error with the server's message on non-2xx. */
export async function api<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${BASE}/api${path}`, {
    method: init.method || 'GET',
    headers: init.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `Error ${res.status}`);
  return data as T;
}

export const formatCLP = (n: number | null | undefined) =>
  n == null ? '---' : `$${n.toLocaleString('es-CL')}`;

export const STRATEGY_LABELS: Record<string, string> = {
  NETWORK_API: 'API de la tienda',
  EMBEDDED_DATA: 'Datos embebidos',
  JSON_LD: 'JSON-LD',
  META_TAGS: 'Meta tags',
  CSS_SELECTOR: 'Selector CSS',
  HEURISTIC: 'Heurística',
  NONE: '—',
};
