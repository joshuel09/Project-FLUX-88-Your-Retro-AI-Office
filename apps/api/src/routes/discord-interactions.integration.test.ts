import { generateKeyPairSync, sign } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@flux88/config';
import { schema } from '@flux88/db';
import { connectTestDb, TEST_DATABASE_URL, truncateMutableTables } from '@flux88/db/testing';
import { createApp } from '../app.js';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const applicationPublicKey = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
const ownerId = '12345678901234567';
const guildId = '22345678901234567';
const channelId = '32345678901234567';
const config = loadConfig({ ...process.env, DATABASE_URL: TEST_DATABASE_URL,
  DISCORD_APPLICATION_PUBLIC_KEY: applicationPublicKey, DISCORD_OWNER_USER_ID: ownerId,
  DISCORD_GUILD_ID: guildId, DISCORD_CHANNEL_ID: channelId });
const connection = connectTestDb();
const app = createApp({ config, db: connection.db }).app;

async function send(body: unknown) {
  const rawBody = JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = sign(null, Buffer.from(timestamp + rawBody), privateKey).toString('hex');
  return app.request('/api/v1/discord/interactions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Signature-Ed25519': signature,
      'X-Signature-Timestamp': timestamp,
    },
    body: rawBody,
  });
}

function interaction(data: unknown, identity: { userId?: string; guildId?: string; channelId?: string } = {}) {
  return {
    id: `${Date.now()}${Math.floor(Math.random() * 1_000_000).toString().padStart(6, '0')}`,
    type: 2,
    guild_id: identity.guildId ?? guildId,
    channel_id: identity.channelId ?? channelId,
    member: { user: { id: identity.userId ?? ownerId } },
    token: 'must-never-be-stored',
    data,
  };
}

function taskCommand(subcommand: 'status' | 'pause', taskId: string) {
  return { name: 'task', options: [{ type: 1, name: subcommand,
    options: [{ type: 3, name: 'task_id', value: taskId }] }] };
}

beforeAll(async () => { await connection.db.execute(sql`SELECT 1`); });
beforeEach(async () => { await truncateMutableTables(connection.db); });
afterAll(async () => { await connection.client.end(); });

describe('T012 Discord interactions endpoint', () => {
  it('answers a correctly signed Discord PING without requiring an owner identity', async () => {
    const response = await send({ id: 'interaction-ping', type: 1, token: 'not-persisted' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ type: 1 });
    expect(await connection.db.select().from(schema.discordInteractions)).toHaveLength(0);
  });

  it('rejects tampered signatures before parsing or persisting interaction IDs', async () => {
    const body = interaction(taskCommand('status', '00000000-0000-0000-0000-000000000000'));
    const rawBody = JSON.stringify(body);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = sign(null, Buffer.from(timestamp + rawBody), privateKey).toString('hex');
    const response = await app.request('/api/v1/discord/interactions', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature-Ed25519': signature, 'X-Signature-Timestamp': timestamp },
      body: rawBody.replace('"type":2', '"type":3') });
    expect(response.status).toBe(401);
    expect(await connection.db.select().from(schema.discordInteractions)).toHaveLength(0);
    const [audit] = await connection.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'discord.interaction_rejected'));
    expect(audit?.payload).toMatchObject({ code: 'invalid_signature' });
  });

  it('rejects wrong owner, guild, or channel without changing task state', async () => {
    const [task] = await connection.db.insert(schema.tasks).values({ title: 'Keep this task ready', creator: 'owner', status: 'ready' }).returning();
    const interactionIds: string[] = [];
    for (const identity of [{ userId: '42345678901234567' }, { guildId: '52345678901234567' }, { channelId: '62345678901234567' }]) {
      const body = interaction(taskCommand('pause', task!.id), identity);
      interactionIds.push(body.id);
      const response = await send(body);
      expect(response.status).toBe(200);
      expect((await response.json() as { data: { flags: number } }).data.flags).toBe(64);
    }
    const [saved] = await connection.db.select().from(schema.tasks).where(eq(schema.tasks.id, task!.id));
    expect(saved?.status).toBe('ready');
    expect(await connection.db.select().from(schema.discordInteractions)).toHaveLength(0);
    expect(await connection.db.select().from(schema.auditEvents).where(and(
      eq(schema.auditEvents.action, 'discord.interaction_rejected'), inArray(schema.auditEvents.targetId, interactionIds),
    ))).toHaveLength(3);
  });

  it('runs an owner task command once and no-ops a repeated interaction ID', async () => {
    const [task] = await connection.db.insert(schema.tasks).values({ title: 'Pause from Discord', creator: 'owner', status: 'ready' }).returning();
    const body = interaction(taskCommand('pause', task!.id));
    const first = await send(body);
    const duplicate = await send(body);
    expect(first.status).toBe(200);
    expect(duplicate.status).toBe(200);
    expect(await first.json()).toMatchObject({ type: 4, data: { flags: 64 } });
    expect(await duplicate.json()).toMatchObject({ type: 4, data: { flags: 64 } });
    const [saved] = await connection.db.select().from(schema.tasks).where(eq(schema.tasks.id, task!.id));
    expect(saved?.status).toBe('blocked');
    const interactions = await connection.db.select().from(schema.discordInteractions);
    expect(interactions).toHaveLength(1);
    expect(interactions[0]).toMatchObject({ interactionId: body.id, state: 'completed' });
    expect(interactions[0]).not.toHaveProperty('token');
    const audits = await connection.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.targetId, body.id));
    expect(JSON.stringify(audits)).not.toContain('must-never-be-stored');
    expect(await connection.db.select().from(schema.auditEvents).where(and(
      eq(schema.auditEvents.targetId, '/api/v1/discord/interactions'), eq(schema.auditEvents.actorId, 'session'),
    ))).toHaveLength(0);
  });

  it('delegates approval status lookups to the existing approval service', async () => {
    const id = '00000000-0000-0000-0000-000000000000';
    const body = interaction({ name: 'approval', options: [{ type: 1, name: 'status',
      options: [{ type: 3, name: 'approval_id', value: id }] }] });
    const response = await send(body);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ type: 4, data: { flags: 64, content: 'Approval not found.' } });
    expect((await connection.db.select().from(schema.discordInteractions))[0]?.state).toBe('completed');
  });
});
