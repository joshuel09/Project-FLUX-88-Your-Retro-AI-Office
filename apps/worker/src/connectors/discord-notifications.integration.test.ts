import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { schema } from '@flux88/db';
import { connectTestDb, truncateMutableTables } from '@flux88/db/testing';
import {
  dispatchNextDiscordNotification, recoverUncertainDiscordNotifications,
} from './discord-notifications.js';

const { db, client: pg } = connectTestDb();
const guildId = '12345678901234567';
const channelId = '22345678901234567';
const destination = { guildId, channelId };
const now = new Date();

async function approvedNotification(options: {
  requestStatus?: 'pending' | 'approved';
  body?: string;
  notificationStatus?: 'pending' | 'attempting';
  outboxStatus?: 'pending' | 'dispatched';
  expiresAt?: Date;
} = {}) {
  const taskId = randomUUID();
  const notificationId = randomUUID();
  const requestId = randomUUID();
  const batchId = randomUUID();
  const expiresAt = options.expiresAt ?? new Date(Date.now() + 600_000);
  const body = 'Exact approved reminder';
  const message = { notificationId, taskId, body };
  const actionPayload = { guildId, channelId, messages: [message] };
  await db.insert(schema.tasks).values({ id: taskId, title: 'Discord reminder task', creator: 'owner' });
  await db.insert(schema.approvalRequests).values({
    id: requestId, requestingActorType: 'owner', actionType: 'external_communication', actionPayload,
    targetResource: `discord:${guildId}:${channelId}`, targetStateHash: 'a'.repeat(64),
    expectedImpact: 'Send one reminder.', risks: 'External communication.', expiresAt,
    status: options.requestStatus ?? 'approved', decidedBy: options.requestStatus === 'pending' ? null : 'owner',
    decidedAt: options.requestStatus === 'pending' ? null : new Date(), batchId, dedupeKey: randomUUID(),
  });
  await db.insert(schema.notifications).values({
    id: notificationId, channel: 'discord', taskId, approvalRequestId: requestId, approvalBatchId: batchId,
    approvalExpiresAt: expiresAt, body: options.body ?? body, dedupeKey: randomUUID(),
    deliveryStatus: options.notificationStatus ?? 'pending',
    lastAttemptAt: options.notificationStatus === 'attempting' ? new Date(Date.now() - 120_000) : null,
  });
  let outboxId: string | null = null;
  if (options.requestStatus !== 'pending') {
    const [grant] = await db.insert(schema.approvalGrants).values({ approvalRequestId: requestId, batchMessageId: notificationId }).returning();
    await db.update(schema.approvalGrants).set({ consumedAt: new Date() }).where(eq(schema.approvalGrants.id, grant!.id));
    const [delivery] = await db.insert(schema.outbox).values({
      connector: 'discord', operation: 'external_communication', grantId: grant!.id,
      idempotencyKey: `approval:${requestId}:message:${notificationId}`,
      status: options.outboxStatus ?? 'pending',
      payload: { approvalRequestId: requestId, requester: { kind: 'owner' }, actionType: 'external_communication',
        targetResource: `discord:${guildId}:${channelId}`, actionPayload, expiresAt: expiresAt.toISOString(),
        requesterPolicyHash: null, targetStateHash: 'a'.repeat(64), batchMessageId: notificationId, message },
    }).returning();
    outboxId = delivery!.id;
  }
  return { notificationId, outboxId };
}

const success = { messageId: '32345678901234567', sentAt: new Date().toISOString() };
const mockDiscord = () => ({ send: vi.fn(async () => success) });

beforeAll(async () => {
  await db.execute(sql`SELECT 1`);
  await truncateMutableTables(db);
});
afterAll(async () => { await pg.end(); });

describe('T010 grant-bound Discord notification outbox', () => {
  it('leaves unapproved messages unsent because they have no outbox grant', async () => {
    await approvedNotification({ requestStatus: 'pending' });
    const client = mockDiscord();
    expect(await dispatchNextDiscordNotification(db, client, destination)).toBe('idle');
    expect(client.send).not.toHaveBeenCalled();
  });

  it('halts expired or modified messages before calling Discord', async () => {
    const expired = await approvedNotification({ expiresAt: new Date(Date.now() + 60_000) });
    const expiredClient = mockDiscord();
    expect(await dispatchNextDiscordNotification(db, expiredClient, destination, new Date(Date.now() + 120_000)))
      .toBe('halted_revalidation');
    expect(expiredClient.send).not.toHaveBeenCalled();

    const modified = await approvedNotification({ body: 'Changed after approval' });
    const modifiedClient = mockDiscord();
    expect(await dispatchNextDiscordNotification(db, modifiedClient, destination)).toBe('halted_revalidation');
    expect(modifiedClient.send).not.toHaveBeenCalled();
    expect(expired.outboxId).not.toBe(modified.outboxId);
  });

  it('records the provider result and never sends the same outbox row after restart', async () => {
    const fixture = await approvedNotification();
    const client = mockDiscord();
    expect(await dispatchNextDiscordNotification(db, client, destination)).toBe('dispatched');
    expect(client.send).toHaveBeenCalledTimes(1);
    expect(await dispatchNextDiscordNotification(db, client, destination)).toBe('idle');
    expect(client.send).toHaveBeenCalledTimes(1);
    const [notification] = await db.select().from(schema.notifications).where(eq(schema.notifications.id, fixture.notificationId));
    expect(notification).toMatchObject({ deliveryStatus: 'sent', deliveryAttempts: 1, deliveryProviderId: success.messageId });
  });

  it('lets only one competing dispatcher claim a message', async () => {
    await approvedNotification();
    let releaseSend!: (value: typeof success) => void;
    const client = { send: vi.fn(() => new Promise<typeof success>((resolve) => { releaseSend = resolve; })) };
    const first = dispatchNextDiscordNotification(db, client, destination);
    await vi.waitFor(() => expect(client.send).toHaveBeenCalledTimes(1));
    expect(await dispatchNextDiscordNotification(db, client, destination)).toBe('idle');
    releaseSend(success);
    expect(await first).toBe('dispatched');
    expect(client.send).toHaveBeenCalledTimes(1);
  });

  it('marks an interrupted attempt uncertain on restart without replaying it', async () => {
    const fixture = await approvedNotification({ notificationStatus: 'attempting', outboxStatus: 'dispatched' });
    const client = mockDiscord();
    expect(await recoverUncertainDiscordNotifications(db, new Date(), 60_000)).toBe(1);
    expect(await dispatchNextDiscordNotification(db, client, destination)).toBe('idle');
    expect(client.send).not.toHaveBeenCalled();
    const [notification] = await db.select().from(schema.notifications).where(eq(schema.notifications.id, fixture.notificationId));
    expect(notification?.deliveryStatus).toBe('failed');
  });
});
