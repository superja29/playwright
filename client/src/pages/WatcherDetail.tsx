import { useCallback, useEffect, useState } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, ReferenceLine } from 'recharts';
import { api, formatCLP, STRATEGY_LABELS } from '../api';

const STATUS_STYLE: Record<string, string> = {
  OK: 'text-green-600',
  FAILED: 'text-red-600',
  BLOCKED: 'text-orange-600',
};

export default function WatcherDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [watcher, setWatcher] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'check' | 'toggle' | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(() => {
    api(`/watchers/${id}`).then(setWatcher).catch(e => setError(e.message));
  }, [id]);

  useEffect(load, [load]);

  const handleDelete = async () => {
    if (!confirm('¿Eliminar este watcher y todo su historial?')) return;
    try {
      await api(`/watchers/${id}`, { method: 'DELETE' });
      navigate('/');
    } catch (e: any) {
      alert(e.message);
    }
  };

  const toggleEnabled = async () => {
    setBusy('toggle');
    try {
      await api(`/watchers/${id}`, { method: 'PUT', body: { enabled: !watcher.enabled } });
      load();
    } catch (e: any) {
      alert(e.message);
    }
    setBusy(null);
  };

  const checkNow = async () => {
    setBusy('check');
    setMessage(null);
    try {
      const r = await api(`/watchers/${id}/check`, { method: 'POST' });
      setMessage(r.status === 'OK'
        ? `Precio actual: ${formatCLP(r.price_value)} (${STRATEGY_LABELS[r.extraction_strategy] || r.extraction_strategy})`
        : `${r.status}: ${r.error_message || 'sin detalle'}`);
      load();
    } catch (e: any) {
      setMessage(e.message);
    }
    setBusy(null);
  };

  if (error) {
    return (
      <div className="bg-red-50 border border-red-200 text-red-700 p-4 rounded">
        {error}. <Link to="/" className="underline">Volver</Link>
      </div>
    );
  }
  if (!watcher) return <div className="text-gray-500">Cargando...</div>;

  const okChecks = (watcher.checks || []).filter((c: any) => c.status === 'OK' && c.price_value != null);
  const chartData = okChecks
    .map((c: any) => ({
      date: new Date(c.checked_at).toLocaleDateString('es-CL'),
      fullDate: new Date(c.checked_at).toLocaleString('es-CL'),
      price: c.price_value,
    }))
    .reverse();
  const prices = okChecks.map((c: any) => c.price_value as number);
  const current = prices[0];
  const min = prices.length ? Math.min(...prices) : null;
  const max = prices.length ? Math.max(...prices) : null;

  return (
    <div className="space-y-6">
      <div className="bg-white p-6 rounded shadow flex flex-col md:flex-row md:justify-between md:items-start gap-4">
        <div className="min-w-0">
          <h1 className="text-3xl font-bold">{watcher.name}</h1>
          <a href={watcher.url} target="_blank" rel="noreferrer" className="text-blue-600 hover:underline break-all text-sm">
            {watcher.url}
          </a>
          <div className="text-sm text-gray-500 mt-2 space-x-4">
            <span>Cada {watcher.check_frequency_minutes} min</span>
            <span>Salud: {Math.round(watcher.health_score)}%</span>
            {watcher.last_strategy_used && <span>Método: {STRATEGY_LABELS[watcher.last_strategy_used] || watcher.last_strategy_used}</span>}
            {watcher.target_price && <span>Objetivo: {formatCLP(watcher.target_price)}</span>}
          </div>
        </div>
        <div className="flex gap-2 shrink-0">
          <button onClick={checkNow} disabled={!!busy} className="bg-blue-600 text-white px-3 py-1 rounded hover:bg-blue-700 disabled:opacity-50">
            {busy === 'check' ? 'Revisando...' : 'Revisar ahora'}
          </button>
          <button onClick={toggleEnabled} disabled={!!busy} className="border border-gray-400 px-3 py-1 rounded hover:bg-gray-50 disabled:opacity-50">
            {watcher.enabled ? 'Pausar' : 'Reanudar'}
          </button>
          <button onClick={handleDelete} className="text-red-600 border border-red-600 px-3 py-1 rounded hover:bg-red-50">
            Eliminar
          </button>
        </div>
      </div>

      {message && <div className="bg-blue-50 border border-blue-200 text-blue-800 p-3 rounded text-sm">{message}</div>}

      <div className="grid grid-cols-3 gap-4">
        {[['Actual', current], ['Mínimo', min], ['Máximo', max]].map(([label, value]) => (
          <div key={label as string} className="bg-white p-4 rounded shadow">
            <div className="text-xs text-gray-500">{label}</div>
            <div className="text-xl font-bold">{formatCLP(value as number | null)}</div>
          </div>
        ))}
      </div>

      <div className="grid md:grid-cols-3 gap-6">
        <div className="md:col-span-2 bg-white p-6 rounded shadow">
          <h3 className="font-bold mb-4">Historial de Precios</h3>
          {chartData.length === 0 ? (
            <div className="h-64 flex items-center justify-center text-gray-400">Sin datos todavía</div>
          ) : (
            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={chartData}>
                  <XAxis dataKey="date" />
                  <YAxis domain={['auto', 'auto']} tickFormatter={v => formatCLP(Math.round(v))} width={90} />
                  <Tooltip
                    formatter={(v: number) => formatCLP(v)}
                    labelFormatter={(_, p) => p?.[0]?.payload?.fullDate || ''}
                  />
                  {watcher.target_price && (
                    <ReferenceLine y={watcher.target_price} stroke="#16a34a" strokeDasharray="4 4" />
                  )}
                  <Line type="monotone" dataKey="price" stroke="#2563eb" strokeWidth={2} dot={chartData.length < 30} />
                </LineChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        <div className="bg-white p-6 rounded shadow">
          <h3 className="font-bold mb-4">Últimos Checks</h3>
          <div className="space-y-3 max-h-96 overflow-y-auto">
            {watcher.checks?.length === 0 && <div className="text-gray-400 text-sm">Sin checks todavía</div>}
            {watcher.checks?.map((check: any) => (
              <div key={check.id} className="text-sm border-b pb-2">
                <div className="flex justify-between">
                  <span className="font-medium">{formatCLP(check.price_value)}</span>
                  <span className={STATUS_STYLE[check.status] || ''}>{check.status}</span>
                </div>
                <div className="text-gray-500 text-xs flex justify-between gap-2">
                  <span>{new Date(check.checked_at).toLocaleString('es-CL')}</span>
                  {check.extraction_strategy && check.extraction_strategy !== 'NONE' && (
                    <span>{STRATEGY_LABELS[check.extraction_strategy] || check.extraction_strategy}</span>
                  )}
                </div>
                {check.error_message && <div className="text-xs text-red-500 truncate" title={check.error_message}>{check.error_message}</div>}
              </div>
            ))}
          </div>
        </div>
      </div>

      {watcher.notifications?.length > 0 && (
        <div className="bg-white p-6 rounded shadow">
          <h3 className="font-bold mb-4">Alertas</h3>
          <ul className="space-y-2 text-sm">
            {watcher.notifications.map((n: any) => (
              <li key={n.id} className="flex justify-between gap-4 border-b pb-2">
                <span>{n.payload?.message || n.type}</span>
                <span className="text-gray-400 shrink-0">{new Date(n.sent_at).toLocaleString('es-CL')} · {n.status}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
