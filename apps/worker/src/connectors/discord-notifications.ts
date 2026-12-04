export interface DiscordDeliveryValidationInput {
  delivery: {
    connector: string;
    operation: string;
    status: string;
    approvalRequestId: string;
    grantConsumed: boolean;
    grantBatchMessageId: string | null;
    payload: { actionPayload: unknown; batchMessageId: string; message: unknown };
  };
  request: {
    id: string;
    status: string;
    requester: string;
    actionType: string;
    expiresAt: Date;
    batchId: string | null;
    targetResource: string;
    message: { notificationId: string; taskId: string | null; body: string };
    actionPayload: unknown;
  };
  notification: {
    id: string;
    approvalRequestId: string | null;
    approvalBatchId: string | null;
    approvalExpiresAt: Date | null;
    taskId: string | null;
    body: string;
    deliveryStatus: string | null;
  };
  destination: { guildId: string; channelId: string };
  now: Date;
}

export type DiscordDeliveryValidation = { ok: true } | { ok: false; code:
  'invalid_approval' | 'invalid_grant' | 'approval_expired' | 'message_changed' | 'destination_changed' };

export function validateDiscordDelivery(input: DiscordDeliveryValidationInput): DiscordDeliveryValidation {
  const { delivery, request, notification, destination, now } = input;
  if (request.status !== 'approved' || request.requester !== 'owner' || request.actionType !== 'external_communication' ||
      request.batchId === null || delivery.approvalRequestId !== request.id || delivery.operation !== request.actionType ||
      delivery.connector !== 'discord' || delivery.status !== 'pending') {
    return { ok: false, code: 'invalid_approval' };
  }
  if (!delivery.grantConsumed || delivery.grantBatchMessageId !== notification.id) {
    return { ok: false, code: 'invalid_grant' };
  }
  if (request.expiresAt.getTime() <= now.getTime() || notification.approvalExpiresAt?.getTime() !== request.expiresAt.getTime()) {
    return { ok: false, code: 'approval_expired' };
  }
  const expectedTarget = `discord:${destination.guildId}:${destination.channelId}`;
  const approvedMessage = request.message;
  if (request.targetResource !== expectedTarget) return { ok: false, code: 'destination_changed' };
  if (notification.id !== approvedMessage.notificationId || notification.approvalRequestId !== request.id ||
      notification.approvalBatchId !== request.batchId || notification.taskId !== approvedMessage.taskId ||
      notification.body !== approvedMessage.body || notification.deliveryStatus !== 'pending' ||
      delivery.payload.batchMessageId !== approvedMessage.notificationId || delivery.payload.message === undefined ||
      canonical(delivery.payload.message) !== canonical(approvedMessage) ||
      canonical(delivery.payload.actionPayload) !== canonical(request.actionPayload)) {
    return { ok: false, code: 'message_changed' };
  }
  return { ok: true };
}
import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm';
import { discordNotificationBatchSchema } from '@flux88/agents';
import type { DiscordClient } from '@flux88/connectors';
import { schema, type Db } from '@flux88/db';


type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
const { outbox, approvalRequests, approvalGrants, notifications, auditEvents } = schema;
export type DiscordDispatchResult = 'idle' | 'dispatched' | 'failed' | 'halted_revalidation';
const WORKER_ROLE = sql`SET LOCAL ROLE flux88_worker`;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

async function audit(tx: Tx, action: string, id: string, payload: Record<string, unknown>) {
  await tx.insert(auditEvents).values({ actorType: 'system', actorId: 'discord-outbox', action,
    targetType: 'notification', targetId: id, payload });
}

function safeErrorCode(error: unknown): string {
  if (!(error instanceof Error)) return 'provider_failure';
  if (error.name === 'DiscordAuthenticationError') return 'authentication_failed';
  if (error.name === 'DiscordPermissionError') return 'permission_denied';
  if (error.name === 'DiscordRateLimitError') return 'rate_limited';
  if (error.name === 'DiscordTimeoutError') return 'delivery_uncertain';
  if (error.name === 'DiscordTransientError') return 'provider_unavailable';
  return 'provider_failure';
}

/** Claims and commits one exact message before network I/O; ambiguous attempts are never replayed. */
export async function dispatchNextDiscordNotification(
  db: Db,
  client: DiscordClient,
  destination: { guildId: string; channelId: string },
  now = new Date(),
): Promise<DiscordDispatchResult> {
  const work = await db.transaction(async (tx) => {
    await tx.execute(WORKER_ROLE);
    const [delivery] = await tx.select().from(outbox).where(and(
      eq(outbox.connector, 'discord'), eq(outbox.operation, 'external_communication'), eq(outbox.status, 'pending'),
    )).orderBy(asc(outbox.createdAt), asc(outbox.id)).limit(1).for('update', { skipLocked: true });
    if (!delivery) return null;
    const payload = delivery.payload as Record<string, unknown>;
    const [grant] = await tx.select().from(approvalGrants).where(eq(approvalGrants.id, delivery.grantId));
    const [request] = grant ? await tx.select().from(approvalRequests).where(eq(approvalRequests.id, grant.approvalRequestId)) : [];
    const parsedBatch = request ? discordNotificationBatchSchema.safeParse(request.actionPayload) : null;
    const batch = parsedBatch?.success ? parsedBatch.data : null;
    const messageId = typeof payload.batchMessageId === 'string' ? payload.batchMessageId : '';
    const message = batch?.messages.find((item) => item.notificationId === messageId);
    const [notification] = message ? await tx.select().from(notifications).where(eq(notifications.id, messageId)) : [];
    const requester = request?.requestingActorType === 'owner' ? 'owner' : 'agent';
    const validation = request && grant && notification && message ? validateDiscordDelivery({
      delivery: {
        connector: delivery.connector, operation: delivery.operation, status: delivery.status,
        approvalRequestId: typeof payload.approvalRequestId === 'string' ? payload.approvalRequestId : '',
        grantConsumed: grant.consumedAt !== null, grantBatchMessageId: grant.batchMessageId,
        payload: { actionPayload: payload.actionPayload, batchMessageId: messageId, message: payload.message },
      },
      request: {
        id: request.id, status: request.status, requester, actionType: request.actionType,
        expiresAt: request.expiresAt, batchId: request.batchId, targetResource: request.targetResource,
        actionPayload: request.actionPayload,
        message: { notificationId: message.notificationId!, taskId: message.taskId!, body: message.body! },
      },
      notification: {
        id: notification.id, approvalRequestId: notification.approvalRequestId,
        approvalBatchId: notification.approvalBatchId, approvalExpiresAt: notification.approvalExpiresAt,
        taskId: notification.taskId, body: notification.body, deliveryStatus: notification.deliveryStatus,
      },
      destination, now,
    }) : { ok: false as const, code: 'invalid_approval' as const };
    const payloadBindingIsExact = request && canonical(payload) === canonical({
      approvalRequestId: request.id, requester: { kind: 'owner' }, actionType: request.actionType,
      targetResource: request.targetResource, actionPayload: request.actionPayload,
      expiresAt: request.expiresAt.toISOString(), requesterPolicyHash: null,
      targetStateHash: request.targetStateHash, batchMessageId: messageId, message,
    });
    if (!validation.ok || !payloadBindingIsExact || !message || !notification?.taskId) {
      await tx.update(outbox).set({ status: 'halted_revalidation', updatedAt: now }).where(eq(outbox.id, delivery.id));
      if (notification && notification.deliveryStatus === 'pending') {
        await tx.update(notifications).set({ deliveryStatus: 'failed', lastAttemptAt: now }).where(eq(notifications.id, notification.id));
      }
      await audit(tx, 'discord.delivery_halted', notification?.id ?? delivery.id, {
        code: validation.ok ? 'outbox_binding_changed' : validation.code,
      });
      return { halted: true as const };
    }
    const attempts = delivery.attempts + 1;
    const [claimed] = await tx.update(notifications).set({
      deliveryStatus: 'attempting', deliveryAttempts: notification.deliveryAttempts + 1, lastAttemptAt: now,
    }).where(and(eq(notifications.id, notification.id), eq(notifications.deliveryStatus, 'pending'))).returning({ id: notifications.id });
    if (!claimed) return null;
    await tx.update(outbox).set({ status: 'dispatched', attempts, updatedAt: now }).where(eq(outbox.id, delivery.id));
    await audit(tx, 'discord.delivery_attempted', notification.id, { attempts, outboxId: delivery.id });
    return { id: notification.id, taskId: notification.taskId, body: notification.body,
      idempotencyKey: delivery.idempotencyKey, deadline: request!.expiresAt };
  });

  if (!work) return 'idle';
  if ('halted' in work) return 'halted_revalidation';
  let result: Awaited<ReturnType<DiscordClient['send']>>;
  try {
    result = await client.send({ ...destination, template: 'approved_message', taskId: work.taskId,
      content: work.body, idempotencyKey: work.idempotencyKey,
      deadline: new Date(Math.min(work.deadline.getTime(), Date.now() + 30_000)) });
  } catch (error) {
    const code = safeErrorCode(error);
    await db.transaction(async (tx) => {
      await tx.execute(WORKER_ROLE);
      await tx.update(notifications).set({ deliveryStatus: 'failed' })
        .where(and(eq(notifications.id, work.id), eq(notifications.deliveryStatus, 'attempting')));
      await audit(tx, 'discord.delivery_failed', work.id, { code });
    });
    return 'failed';
  }
  await db.transaction(async (tx) => {
    await tx.execute(WORKER_ROLE);
    await tx.update(notifications).set({ deliveryStatus: 'sent', sentAt: new Date(result.sentAt),
      deliveryProviderId: result.messageId }).where(and(eq(notifications.id, work.id), eq(notifications.deliveryStatus, 'attempting')));
    await audit(tx, 'discord.delivery_sent', work.id, { messageId: result.messageId, sentAt: result.sentAt });
  });
  return 'dispatched';
}

/** Crashed/ambiguous attempts become visible failures and are never resent automatically. */
export async function recoverUncertainDiscordNotifications(db: Db, now = new Date(), staleAfterMs = 60_000): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.execute(WORKER_ROLE);
    const stale = await tx.select({ id: notifications.id }).from(notifications).where(and(
      eq(notifications.channel, 'discord'), eq(notifications.deliveryStatus, 'attempting'),
      lte(notifications.lastAttemptAt, new Date(now.getTime() - staleAfterMs)),
    )).for('update', { skipLocked: true });
    for (const row of stale) {
      await tx.update(notifications).set({ deliveryStatus: 'failed' }).where(eq(notifications.id, row.id));
      await audit(tx, 'discord.delivery_uncertain', row.id, { code: 'worker_restarted_during_delivery' });
    }
    return stale.length;
  });
}

export function startDiscordNotificationDispatcher(
  db: Db,
  client: DiscordClient,
  destination: { guildId: string; channelId: string },
  onError: () => void,
  intervalMs = 1000,
) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void>;
  const tick = async () => {
    try {
      await recoverUncertainDiscordNotifications(db);
      for (let i = 0; i < 25 && !stopped; i += 1) {
        if (await dispatchNextDiscordNotification(db, client, destination) === 'idle') break;
      }
    } catch { onError(); }
    finally { if (!stopped) timer = setTimeout(() => { active = tick(); }, intervalMs); }
  };
  active = tick();
  return {
    async close() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await active;
    },
  };
}
