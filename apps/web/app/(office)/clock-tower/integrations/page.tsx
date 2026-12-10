'use client';

import { useEffect, useState } from 'react';

import { api } from '../../../../lib/api';
import { EmptyState } from '../../../../components/empty-states/empty-state';

interface Integration {
  id: string;
  provider: string;
  mode: 'read_only' | 'write_enabled';
  adapterMode: 'mock' | 'live' | 'unavailable';
  availability: 'simulated' | 'live' | 'unavailable';
  status: 'mock' | 'ok' | 'error' | 'pending' | 'unknown' | 'unavailable';
  message: string;
  healthSimulated: boolean;
  error: { code: string; message: string; recovery: string } | null;
  recovery: string | null;
  capabilityNote: string | null;
  lastSyncAt: string | null;
  lastDeliveryAt: string | null;
  mock: boolean;
}

function timestamp(value: string) {
  return new Date(value).toLocaleString();
}

export default function IntegrationsPage() {
  const [integrations, setIntegrations] = useState<Integration[] | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    api.get<{ items: Integration[] }>('/api/v1/integrations')
      .then(({ items }) => setIntegrations(items))
      .catch(() => setError(true));
  }, []);

  return (
    <section aria-labelledby="integrations-title">
      <h1 id="integrations-title" className="neon-glow text-2xl font-bold text-amber-warm">
        Integrations Health
      </h1>
      <p className="mb-6 mt-1 text-sm text-cyan-soft">
        Connector status reflects recorded sync and delivery activity. Simulated status uses local fixtures; this page does not probe providers.
      </p>

      {error && <p role="alert" className="border border-magenta-neon p-3 text-sm text-magenta-soft">Could not load integrations.</p>}
      {!error && !integrations && <p role="status" className="text-sm text-amber-warm">Loading integrations…</p>}
      {integrations && integrations.length === 0 && (
        <EmptyState title="No integrations configured" description="Connector accounts will appear here when configured." />
      )}
      {integrations && integrations.length > 0 && (
        <ul className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {integrations.map((integration) => (
            <li key={integration.id} className="border border-navy-700 p-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="font-bold uppercase tracking-wider text-cyan-neon">{integration.provider}</h2>
                <span className={integration.status === 'ok' || integration.status === 'mock' ? 'text-xs text-cyan-neon' : 'text-xs text-amber-warm'}>
                  {integration.status === 'mock' ? 'Simulated' : integration.status === 'ok' ? 'Delivery succeeded' : integration.status === 'error' ? 'Needs attention' : integration.status === 'pending' ? 'Delivery in progress' : integration.status === 'unknown' ? 'No delivery recorded' : 'Unavailable'}
                </span>
              </div>
              <p className="mt-2 text-sm text-cyan-soft">{integration.message}</p>
              {integration.error && <p className="mt-2 text-xs text-amber-warm">Code: {integration.error.code}. {integration.recovery}</p>}
              {integration.capabilityNote && <p className="mt-2 text-xs text-cyan-soft/80">{integration.capabilityNote}</p>}
              <dl className="mt-3 grid gap-y-1 text-xs text-cyan-soft/80 sm:grid-cols-2">
                <div><dt className="inline text-amber-warm">Account mode: </dt><dd className="inline">{integration.mode.replace('_', ' ')}</dd></div>
                <div><dt className="inline text-amber-warm">Adapter mode: </dt><dd className="inline">{integration.adapterMode.replace('_', ' ')}</dd></div>
                <div><dt className="inline text-amber-warm">Availability: </dt><dd className="inline">{integration.availability}</dd></div>
                {integration.healthSimulated && <div><dt className="inline text-amber-warm">Health snapshot: </dt><dd className="inline">Simulated; no provider probe was made</dd></div>}
                <div><dt className="inline text-amber-warm">Last delivery: </dt><dd className="inline">{integration.lastDeliveryAt ? <time dateTime={integration.lastDeliveryAt}>{timestamp(integration.lastDeliveryAt)}</time> : 'None recorded'}</dd></div>
                <div><dt className="inline text-amber-warm">Last sync: </dt><dd className="inline">{integration.lastSyncAt ? <time dateTime={integration.lastSyncAt}>{timestamp(integration.lastSyncAt)}</time> : 'Never'}</dd></div>
              </dl>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
