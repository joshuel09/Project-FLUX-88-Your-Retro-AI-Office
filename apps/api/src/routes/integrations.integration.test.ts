import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { loadConfig } from '@flux88/config';
import { MOCK_CONNECTOR_ADAPTERS } from '@flux88/connectors';
import { connectTestDb, TEST_DATABASE_URL, truncateMutableTables } from '@flux88/db/testing';
import { auditEvents } from '@flux88/db/schema';

import { createApp } from '../app.js';

const config = loadConfig({ ...process.env, DATABASE_URL: TEST_DATABASE_URL });
const connection = connectTestDb();
const app = createApp({ db: connection.db, config }).app;
const origin = new URL(config.WEB_URL).origin;
let cookie = '';

beforeEach(async () => {
  await truncateMutableTables(connection.db);
  const setup = await app.request('/api/v1/auth/setup', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'owner@example.test', password: 't052-owner-test-password' }),
  });
  expect(setup.status).toBe(201);
  cookie = setup.headers.get('set-cookie')!.split(';')[0]!;
});
afterAll(async () => { await connection.client.end(); });

describe('T017 connector health API', () => {
  it('protects account details and returns mock adapter health without config', async () => {
    expect((await app.request('/api/v1/integrations')).status).toBe(401);

    const response = await app.request('/api/v1/integrations', { headers: { Cookie: cookie } });
    expect(response.status).toBe(200);
    const body = await response.json() as { items: Array<Record<string, unknown>> };
    const configuredProviders = body.items.filter((item) => ['discord', 'github', 'trello'].includes(String(item.provider)));
    expect(configuredProviders).toHaveLength(3);
    expect(body.items).toHaveLength(3);
    expect(configuredProviders.map((item) => item.provider).sort()).toEqual(['discord', 'github', 'trello']);
    expect(configuredProviders).toEqual(expect.arrayContaining([
      expect.objectContaining({ mode: 'read_only', adapterMode: 'mock', availability: 'simulated', mock: true, status: 'mock', healthSimulated: true }),
    ]));
    expect(body.items.every((item) => !('config' in item))).toBe(true);
    expect(MOCK_CONNECTOR_ADAPTERS.map((adapter) => adapter.readOverview())).toEqual([
      { provider: 'github', label: 'Demo repository', itemCount: 1, simulated: true },
      { provider: 'discord', label: 'Demo channel', itemCount: 1, simulated: true },
      { provider: 'trello', label: 'Demo board', itemCount: 1, simulated: true },
    ]);
    expect(MOCK_CONNECTOR_ADAPTERS.every((adapter) => adapter.mode === 'read_only' && !('write' in adapter))).toBe(true);
  });

  it('reports simulated availability and only sanitized delivery health', async () => {
    const failureAt = new Date('2026-12-09T12:34:00.000Z');
    await connection.db.insert(auditEvents).values({
      actorType: 'system', actorId: 'github-outbox', action: 'outbox.github_comment_failed',
      targetType: 'outbox', targetId: 'delivery-1',
      payload: { code: 'authentication_failed', message: 'secret-token-should-never-leak' }, createdAt: failureAt,
    });
    await connection.db.insert(auditEvents).values({
      actorType: 'system', actorId: 'discord-outbox', action: 'discord.delivery_sent',
      targetType: 'notification', targetId: 'notification-1',
      payload: { messageId: 'private-provider-id' }, createdAt: new Date(failureAt.getTime() + 1000),
    });

    const response = await app.request('/api/v1/integrations', { headers: { Cookie: cookie } });
    expect(response.status).toBe(200);
    const json = await response.text();
    const body = JSON.parse(json) as { items: Array<Record<string, unknown>> };
    expect(body.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'github', adapterMode: 'mock', availability: 'simulated', healthSimulated: true,
        status: 'error', lastDeliveryAt: failureAt.toISOString(), error: expect.objectContaining({
          code: 'authentication_failed', message: expect.any(String),
        }) }),
      expect.objectContaining({ provider: 'discord', status: 'ok', availability: 'simulated', healthSimulated: true,
        lastDeliveryAt: new Date(failureAt.getTime() + 1000).toISOString() }),
      expect.objectContaining({ provider: 'trello', adapterMode: 'mock', availability: 'simulated' }),
    ]));
    expect(json).not.toContain('secret-token-should-never-leak');
    expect(json).not.toContain('private-provider-id');
  });

  it('marks live GitHub unavailable in read-only account mode without implying polling', async () => {
    const liveConfig = loadConfig({ ...process.env, DATABASE_URL: TEST_DATABASE_URL,
      GITHUB_CONNECTOR: 'live', GITHUB_TOKEN: 'test-token-never-return-this', GITHUB_REPOSITORIES: 'owner/repo',
      TRELLO_CONNECTOR: 'live' });
    const liveApp = createApp({ db: connection.db, config: liveConfig }).app;
    const response = await liveApp.request('/api/v1/integrations', { headers: { Cookie: cookie } });
    expect(response.status).toBe(200);
    const json = await response.text();
    const body = JSON.parse(json) as { items: Array<Record<string, unknown>> };
    expect(body.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'github', mode: 'read_only', adapterMode: 'unavailable',
        availability: 'unavailable', capabilityNote: expect.stringContaining('feedback polling is not wired') }),
      expect.objectContaining({ provider: 'trello', adapterMode: 'unavailable', availability: 'unavailable', status: 'unavailable' }),
    ]));
    expect(json).not.toContain('test-token-never-return-this');
  });
});
