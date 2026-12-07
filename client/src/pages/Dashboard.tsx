import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, formatCLP } from '../api';

const STATUS_STYLE: Record<string, string> = {
  OK: 'text-green-600',
  FAILED: 'text-red-600',
  BLOCKED: 'text-orange-600',
};

export default function Dashboard() {
  const [watchers, setWatchers] = useState<any[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api('/watchers').then(setWatchers).catch(e => setError(e.message));
  }, []);

  if (error) return <div className="bg-red-50 border border-red-200 text-red-700 p-4 rounded">No se pudo cargar: {error}</div>;
  if (!watchers) return <div className="text-gray-500">Cargando...</div>;

  return (
    <div>
      <h2 className="text-2xl font-bold mb-6">Mis Productos Monitoreados</h2>
      {watchers.length === 0 && (
        <div className="bg-white p-8 rounded shadow text-center text-gray-600">
          Aún no tienes productos.{' '}
          <Link to="/new" className="text-blue-600 hover:underline">Agrega el primero</Link>.
        </div>
      )}
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
        {watchers.map(w => {
          const lastCheck = w.checks?.[0];
          const health = Math.round(w.health_score ?? 100);
          return (
            <Link key={w.id} to={`/watcher/${w.id}`} className="block bg-white p-4 rounded shadow hover:shadow-md transition">
              <div className="flex justify-between items-start mb-2 gap-2">
                <h3 className="font-semibold text-lg truncate">{w.name}</h3>
                <span className={`text-xs px-2 py-1 rounded shrink-0 ${w.enabled ? 'bg-green-100 text-green-800' : 'bg-gray-100 text-gray-800'}`}>
                  {w.enabled ? 'Activo' : 'Pausado'}
                </span>
              </div>
              <div className="text-sm text-gray-500 mb-2 flex justify-between">
                <span className="truncate">{w.store_domain}</span>
                <span className={health < 50 ? 'text-orange-600' : 'text-gray-400'} title="Salud del watcher">♥ {health}%</span>
              </div>

              <div className="flex justify-between items-end mt-4">
                <div>
                  <div className="text-2xl font-bold text-gray-800">{formatCLP(lastCheck?.price_value)}</div>
                  <div className="text-xs text-gray-400">
                    {lastCheck ? new Date(lastCheck.checked_at).toLocaleString('es-CL') : 'Sin revisar aún'}
                  </div>
                </div>
                <div className={`text-sm font-bold ${STATUS_STYLE[lastCheck?.status] || 'text-gray-400'}`}>
                  {lastCheck?.status || 'PENDIENTE'}
                </div>
              </div>
            </Link>
          );
        })}
      </div>
    </div>
  );
}
