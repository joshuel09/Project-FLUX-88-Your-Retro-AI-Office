import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { loadConfig } from '@flux88/config';
import { createTask, schema } from '@flux88/db';
import { connectTestDb, TEST_DATABASE_URL, truncateMutableTables } from '@flux88/db/testing';

import { createApp } from '../app.js';

const config = loadConfig({ ...process.env, DATABASE_URL: TEST_DATABASE_URL });
const connection = connectTestDb();
const app = createApp({ config, db: connection.db }).app;
const origin = new URL(config.WEB_URL).origin;
let cookie = '';

beforeEach(async () => {
  await truncateMutableTables(connection.db);
  const setup = await app.request('/api/v1/auth/setup', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'owner@example.test', password: 't150-owner-test-password' }),
  });
  expect(setup.status).toBe(201);
  cookie = setup.headers.get('set-cookie')!.split(';')[0]!;
});
afterAll(async () => { await connection.client.end(); });

describe('operator task health API', () => {
  it('requires the owner and returns running, failed, retried tasks with each latest run', async () => {
    expect((await app.request('/api/v1/tasks/health')).status).toBe(401);

    const running = await createTask(connection.db, {
      title: 'Long running task', creator: 'owner', assigneeAgentId: 'marty', status: 'running',
    });
    const failed = await createTask(connection.db, {
      title: 'Repeatedly failing task', creator: 'owner', assigneeAgentId: 'egon', status: 'failed',
    });
    await connection.db.update(schema.tasks).set({ retryCount: 2 }).where(eq(schema.tasks.id, failed.id));
    await createTask(connection.db, { title: 'Ordinary ready task', creator: 'owner', status: 'ready' });

    const olderRunAt = new Date(Date.now() - 60 * 60_000);
    const latestRunAt = new Date(Date.now() - 30 * 60_000);
    await connection.db.insert(schema.agentRuns).values([
      {
        taskId: failed.id, agentId: 'egon', status: 'failed', error: 'old failure',
        idempotencyKey: `health-old-${randomUUID()}`, createdAt: olderRunAt,
      },
      {
        taskId: failed.id, agentId: 'egon', status: 'failed', error: 'latest provider timeout',
        idempotencyKey: `health-new-${randomUUID()}`, createdAt: latestRunAt,
      },
    ]);

    const response = await app.request('/api/v1/tasks/health', { headers: { Cookie: cookie } });
    expect(response.status).toBe(200);
    const body = await response.json() as { items: Array<Record<string, unknown>> };
    expect(body.items).toHaveLength(2);
    expect(body.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: running.id, status: 'running', retryCount: 0, assigneeAgentId: 'marty', lastRun: null }),
      expect.objectContaining({
        id: failed.id,
        status: 'failed',
        retryCount: 2,
        lastRun: expect.objectContaining({ error: 'latest provider timeout', createdAt: latestRunAt.toISOString() }),
      }),
    ]));
  });
});
