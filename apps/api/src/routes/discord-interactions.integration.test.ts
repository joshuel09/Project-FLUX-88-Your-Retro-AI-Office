import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@flux88/config';
import { schema } from '@flux88/db';
import { connectTestDb, TEST_DATABASE_URL, truncateMutableTables } from '@flux88/db/testing';
import { createApp } from '../app.js';
import { createApprovalRequest, getApproval, reauthenticateDiscordOwner } from '../policy/approvals.js';
import { prepareDiscordNotificationBatch } from '../policy/discord-notification-approvals.js';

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

function approvalCommand(decision: 'approve' | 'reject', approvalId: string, reason = 'Declined from Discord') {
  return { name: 'approval', options: [{ type: 1, name: decision,
    options: [{ type: 3, name: 'approval_id', value: approvalId },
      ...(decision === 'reject' ? [{ type: 3, name: 'reason', value: reason }] : [])] }] };
}

async function approval(expiresInMs = 5 * 60_000) {
  const result = await createApprovalRequest(connection.db, { kind: 'owner' }, {
    actionType: 'external_communication', actionPayload: { message: 'Prepared message only' },
    targetResource: `discord:${guildId}:${channelId}`, expectedImpact: 'Send this prepared message.',
    risks: 'External communication.', expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
  });
  if (!result.ok) throw new Error(`approval creation failed: ${result.code}`);
  return result.value;
}

beforeAll(async () => { await connection.db.execute(sql`SELECT 1`); });
beforeEach(async () => { await truncateMutableTables(connection.db); });
afterEach(() => { vi.useRealTimers(); });
afterAll(async () => { await connection.client.end(); });

describe('Discord interactions endpoint', () => {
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

  it('decides the exact pending approval through the shared service without exposing a grant', async () => {
    const request = await approval();
    const body = interaction(approvalCommand('approve', request.id));
    const response = await send(body);
    const responseBody = await response.json();
    expect(response.status).toBe(200);
    expect(responseBody).toMatchObject({ type: 4, data: { flags: 64, content: 'Approval approved.' } });
    expect(await getApproval(connection.db, request.id)).toMatchObject({ id: request.id, status: 'approved' });
    expect(await connection.db.select().from(schema.approvalGrants).where(eq(schema.approvalGrants.approvalRequestId, request.id))).toHaveLength(1);
    expect(JSON.stringify(responseBody)).not.toContain('grant');
    expect(await connection.db.select().from(schema.auditEvents).where(and(
      eq(schema.auditEvents.targetId, request.id), eq(schema.auditEvents.action, 'approval.approved'),
    ))).toMatchObject([{ actorType: 'owner', payload: { method: 'discord' } }]);
  });

  it('does not change an approval when the supplied target request ID does not exist', async () => {
    const request = await approval();
    const response = await send(interaction(approvalCommand('approve', '00000000-0000-0000-0000-000000000000')));
    expect(await response.json()).toMatchObject({ type: 4, data: { content: 'Approval not found.' } });
    expect(response.status).toBe(200);
    const [stored] = await connection.db.select().from(schema.approvalRequests).where(eq(schema.approvalRequests.id, request.id));
    expect(stored).toMatchObject({ id: request.id, status: 'pending' });
    expect(await connection.db.select().from(schema.approvalGrants).where(eq(schema.approvalGrants.approvalRequestId, request.id))).toHaveLength(0);
  });

  it('refuses a batch whose immutable target does not match its payload', async () => {
    const requestResult = await createApprovalRequest(connection.db, { kind: 'owner' }, {
      actionType: 'external_communication', batchId: randomUUID(),
      actionPayload: { guildId, channelId, messages: [{ notificationId: randomUUID(), taskId: randomUUID(), body: 'Prepared message' }] },
      targetResource: `discord:${guildId}:42345678901234567`, expectedImpact: 'Send the exact prepared message.',
      risks: 'External communication.', expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    });
    if (!requestResult.ok) throw new Error(`approval creation failed: ${requestResult.code}`);
    const request = requestResult.value;
    const response = await send(interaction(approvalCommand('approve', request.id)));
    expect(await response.json()).toMatchObject({ type: 4, data: { content: 'This approval could not be decided.' } });
    const [stored] = await connection.db.select().from(schema.approvalRequests).where(eq(schema.approvalRequests.id, request.id));
    expect(stored).toMatchObject({ id: request.id, status: 'pending' });
    expect(await connection.db.select().from(schema.approvalGrants).where(eq(schema.approvalGrants.approvalRequestId, request.id))).toHaveLength(0);
    expect(await connection.db.select().from(schema.outbox)).toHaveLength(0);
    expect(await connection.db.select().from(schema.auditEvents).where(and(
      eq(schema.auditEvents.targetId, request.id), eq(schema.auditEvents.action, 'approval.denied'),
    ))).toMatchObject([{ payload: { code: 'invalid_input' } }]);
  });

  it('rejects the exact pending approval through the shared service without creating a grant', async () => {
    const request = await approval();
    const response = await send(interaction(approvalCommand('reject', request.id)));
    expect(await response.json()).toMatchObject({ type: 4, data: { content: 'Approval rejected.' } });
    expect(await getApproval(connection.db, request.id)).toMatchObject({ id: request.id, status: 'rejected' });
    expect(await connection.db.select().from(schema.approvalGrants).where(eq(schema.approvalGrants.approvalRequestId, request.id))).toHaveLength(0);
  });

  it('queues only the approved Discord batch through the existing policy service', async () => {
    const [task] = await connection.db.insert(schema.tasks).values({ title: 'Discord approval reminder', creator: 'owner' }).returning();
    const [notification] = await connection.db.insert(schema.notifications).values({
      taskId: task!.id, body: 'Review the linked GitHub change.', channel: 'dashboard',
      dedupeKey: `github-feedback:${randomUUID()}:review-reminder`, deliveryStatus: 'pending', deliveryInterval: new Date(),
    }).returning();
    const prepared = await prepareDiscordNotificationBatch(connection.db, [notification!.id], { guildId, channelId });
    if (!prepared.ok) throw new Error(`batch preparation failed: ${prepared.code}`);
    const response = await send(interaction(approvalCommand('approve', prepared.value.request.id)));
    expect(await response.json()).toMatchObject({ type: 4, data: { content: 'Approval approved.' } });
    const grants = await connection.db.select().from(schema.approvalGrants)
      .where(eq(schema.approvalGrants.approvalRequestId, prepared.value.request.id));
    expect(grants).toHaveLength(1);
    expect(grants[0]?.consumedAt).toBeTruthy();
    expect(await connection.db.select().from(schema.outbox)
      .where(eq(schema.outbox.grantId, grants[0]!.id))).toHaveLength(1);
  });

  it('refuses expired approval decisions without minting grants', async () => {
    const request = await approval(2 * 60_000);
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now() + 3 * 60_000);
    const response = await send(interaction(approvalCommand('approve', request.id)));
    expect(await response.json()).toMatchObject({ type: 4, data: { content: 'This approval has expired.' } });
    expect(response.status).toBe(200);
    const [stored] = await connection.db.select().from(schema.approvalRequests).where(eq(schema.approvalRequests.id, request.id));
    expect(stored).toMatchObject({ id: request.id, status: 'expired' });
    expect(await connection.db.select().from(schema.approvalGrants).where(eq(schema.approvalGrants.approvalRequestId, request.id))).toHaveLength(0);
    expect(await connection.db.select().from(schema.auditEvents).where(and(
      eq(schema.auditEvents.targetId, request.id), eq(schema.auditEvents.action, 'approval.expired'),
    ))).toHaveLength(1);
    vi.useRealTimers();
  });

  it('rejects duplicate interaction IDs without creating a second decision or grant', async () => {
    const request = await approval();
    const body = interaction(approvalCommand('approve', request.id));
    await send(body);
    const repeated = await send(body);
    expect(await repeated.json()).toMatchObject({ type: 4, data: { content: 'This interaction was already handled.' } });
    const retried = await send(interaction(approvalCommand('approve', request.id)));
    expect(await retried.json()).toMatchObject({ type: 4, data: { content: 'Approval approved.' } });
    expect(await connection.db.select().from(schema.approvalGrants).where(eq(schema.approvalGrants.approvalRequestId, request.id))).toHaveLength(1);
  });

  it('does not decide an approval for an unauthorized Discord user', async () => {
    const request = await approval();
    const response = await send(interaction(approvalCommand('approve', request.id), { userId: '42345678901234567' }));
    expect(await getApproval(connection.db, request.id)).toMatchObject({ id: request.id, status: 'pending' });
    expect(await connection.db.select().from(schema.approvalGrants).where(eq(schema.approvalGrants.approvalRequestId, request.id))).toHaveLength(0);
    expect(await response.json()).toMatchObject({ type: 4, data: { content: 'This interaction is not authorized.' } });
  });

  it('creates no Discord authorization when the verified identity is not the configured owner', async () => {
    const request = await approval();
    const result = await reauthenticateDiscordOwner(connection.db, '42345678901234567', ownerId, '92345678901234567', request.id, 'approve');
    expect(result).toMatchObject({ ok: false, code: 'auth_failed' });
    expect(await getApproval(connection.db, request.id)).toMatchObject({ id: request.id, status: 'pending' });
  });
});
