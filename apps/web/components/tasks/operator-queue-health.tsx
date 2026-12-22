'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';

import { api, ApiRequestError } from '../../lib/api';
import type { OperatorTaskHealth } from '../../lib/types';
import { EmptyState } from '../empty-states/empty-state';

const STALE_RUNNING_AFTER_MS = 15 * 60 * 1000;
const REFRESH_INTERVAL_MS = 60 * 1000;

function durationLabel(milliseconds: number): string {
  const minutes = Math.max(0, Math.floor(milliseconds / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr ${minutes % 60} min`;
  const days = Math.floor(hours / 24);
  return `${days} day ${hours % 24} hr`;
}

function ageSince(isoDate: string, now: number): string {
  return durationLabel(now - new Date(isoDate).getTime());
}

export function OperatorQueueHealth() {
  const [items, setItems] = useState<OperatorTaskHealth[]>([]);
  const [now, setNow] = useState(Date.now());
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const response = await api.get<{ items: OperatorTaskHealth[] }>('/api/v1/tasks/health');
      setItems(response.items);
      setNow(Date.now());
      setError(null);
      setLoaded(true);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Failed to load queue health.');
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  const running = items.filter((item) => item.status === 'running');
  const needsAttention = items.filter((item) => item.status === 'failed' || item.retryCount > 0);

  function taskLink(task: OperatorTaskHealth) {
    return `/clock-tower/tasks?task=${encodeURIComponent(task.id)}`;
  }

  return (
    <div className="flex flex-col gap-5">
      <p className="border border-navy-700 p-3 text-sm text-cyan-soft">
        A running task is flagged as stale after 15 minutes without a task update. This is an operator warning only;
        it does not stop or change the task. Data refreshes every minute.
      </p>

      {error && <p role="alert" className="border border-magenta-neon p-3 text-sm text-magenta-soft">{error}</p>}
      {!loaded && !error && <p role="status" className="text-sm text-cyan-soft/70">Loading queue health…</p>}

      {loaded && !error && (
        <>
          <section aria-labelledby="running-tasks-title" className="border border-navy-700 p-3">
            <h2 id="running-tasks-title" className="mb-3 text-sm uppercase tracking-widest text-amber-warm">
              Running tasks ({running.length})
            </h2>
            {running.length === 0 ? (
              <EmptyState title="No running tasks" description="There is no active task run to monitor." />
            ) : (
              <ul className="flex flex-col gap-2">
                {running.map((task) => {
                  const stale = now - new Date(task.updatedAt).getTime() >= STALE_RUNNING_AFTER_MS;
                  return (
                    <li key={task.id} className="border border-navy-700 p-3 text-sm text-cyan-soft">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <Link className="text-cyan-neon underline" href={taskLink(task)}>{task.title}</Link>
                        {stale && <span className="border border-amber-deep px-2 py-0.5 text-xs text-amber-warm">Stale running</span>}
                      </div>
                      <p className="mt-2 text-xs text-cyan-soft/70">
                        Running for {ageSince(task.updatedAt, now)} · Last update <time dateTime={task.updatedAt}>{new Date(task.updatedAt).toLocaleString()}</time>
                        {' · '}Assignee: {task.assigneeAgentId ?? 'Unassigned'} · Retries: {task.retryCount}
                      </p>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section aria-labelledby="failed-retried-title" className="border border-navy-700 p-3">
            <h2 id="failed-retried-title" className="mb-3 text-sm uppercase tracking-widest text-amber-warm">
              Failed or retried tasks ({needsAttention.length})
            </h2>
            {needsAttention.length === 0 ? (
              <EmptyState title="No failed or retried tasks" description="No task currently has a failure or retry history." />
            ) : (
              <ul className="flex flex-col gap-2">
                {needsAttention.map((task) => (
                  <li key={task.id} className="border border-navy-700 p-3 text-sm text-cyan-soft">
                    <Link className="text-cyan-neon underline" href={taskLink(task)}>{task.title}</Link>
                    <p className="mt-1 text-xs text-cyan-soft/70">
                      Status: {task.status} · Assignee: {task.assigneeAgentId ?? 'Unassigned'} · Retries: {task.retryCount}
                      {task.lastRun && <> · Latest run: {task.lastRun.status} by {task.lastRun.agentId} at <time dateTime={task.lastRun.createdAt}>{new Date(task.lastRun.createdAt).toLocaleString()}</time></>}
                    </p>
                    {task.lastRun?.error && <p className="mt-2 text-xs text-amber-warm">Latest error: {task.lastRun.error}</p>}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  );
}
