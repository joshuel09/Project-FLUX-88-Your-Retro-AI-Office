import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';

import { discordNotificationBatchSchema } from '@flux88/agents';
import type { Db } from '@flux88/db';
import { schema } from '@flux88/db';
import { DEFAULT_APPROVAL_TTL_MS, createApprovalRequest, stateHash, type ApprovalRequest, type ApprovalResult } from './approvals.js';

const { notifications } = schema;

/** Builds an exact approval snapshot only from scheduler-created, dashboard-visible review reminders. */
export async function prepareDiscordNotificationBatch(
  db: Db,
  rawNotificationIds: string[],
  destination: { guildId: string; channelId: string },
): Promise<ApprovalResult<{ request: ApprovalRequest; notificationIds: string[] }>> {
  const ids = [...new Set(rawNotificationIds)];
  const destinationData = z.object({ guildId: z.string().regex(/^\d{17,20}$/), channelId: z.string().regex(/^\d{17,20}$/) })
    .strict().safeParse(destination);
  if (!destinationData.success || ids.length !== rawNotificationIds.length || ids.length < 1 || ids.length > 25 ||
      ids.some((id) => !z.string().uuid().safeParse(id).success)) return { ok: false, code: 'invalid_input' };

  return db.transaction(async (tx) => {
    const lockKey = stateHash(ids.slice().sort());
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
    const source = await tx.select().from(notifications).where(and(
      inArray(notifications.id, ids), eq(notifications.channel, 'dashboard'),
      eq(notifications.deliveryStatus, 'pending'), isNull(notifications.approvalRequestId),
      isNull(notifications.approvalBatchId),
    )).orderBy(asc(notifications.id)).for('update');
    if (source.length !== ids.length || source.some((row) => !row.taskId || !row.deliveryInterval || row.quietHoursDeferred ||
        !row.dedupeKey.startsWith('github-feedback:') || row.body.length > 2000)) {
      return { ok: false, code: 'permission_denied' };
    }

    const existingDiscordRows = await tx.select({ id: notifications.id, dedupeKey: notifications.dedupeKey,
      deliveryInterval: notifications.deliveryInterval }).from(notifications).where(and(
      eq(notifications.channel, 'discord'), inArray(notifications.dedupeKey, source.map((row) => row.dedupeKey)),
    ));
    if (existingDiscordRows.some((existing) => source.some((row) => row.dedupeKey === existing.dedupeKey &&
        row.deliveryInterval?.getTime() === existing.deliveryInterval?.getTime()))) return { ok: false, code: 'conflict' };

    const batchId = randomUUID();
    const expiresAt = new Date(Date.now() + DEFAULT_APPROVAL_TTL_MS);
    const orderedSource = ids.map((id) => source.find((row) => row.id === id)!);
    const messages = orderedSource.map((row) => ({ notificationId: randomUUID(), taskId: row.taskId!, body: row.body }));
    const actionPayload = {
      guildId: destinationData.data.guildId,
      channelId: destinationData.data.channelId,
      messages,
    };
    const parsed = discordNotificationBatchSchema.safeParse(actionPayload);
    if (!parsed.success) return { ok: false, code: 'invalid_input' };
    const exactMessages = parsed.data.messages;
    const request = await createApprovalRequest(tx, { kind: 'owner' }, {
      actionType: 'external_communication', actionPayload: parsed.data,
      targetResource: `discord:${parsed.data.guildId}:${parsed.data.channelId}`,
      expectedImpact: `Send ${messages.length} exact GitHub review reminder${messages.length === 1 ? '' : 's'} to the configured Discord channel.`,
      risks: 'Each message is an external communication. Only the listed messages are authorized until the batch expires.',
      expiresAt: expiresAt.toISOString(), batchId,
    });
    if (!request.ok) return request;
    const rows = await tx.insert(notifications).values(orderedSource.map((row, index) => ({
      id: exactMessages[index]!.notificationId,
      channel: 'discord' as const,
      taskId: row.taskId,
      approvalRequestId: request.value.id,
      approvalBatchId: batchId,
      approvalExpiresAt: expiresAt,
      body: exactMessages[index]!.body,
      dedupeKey: row.dedupeKey,
      quietHoursDeferred: row.quietHoursDeferred,
      deliveryInterval: row.deliveryInterval,
      deliveryStatus: 'pending' as const,
    }))).returning({ id: notifications.id });
    if (rows.length !== orderedSource.length) throw new Error('Discord notification batch insert was incomplete');
    return { ok: true, value: { request: request.value, notificationIds: rows.map((row) => row.id) } };
  });
}
