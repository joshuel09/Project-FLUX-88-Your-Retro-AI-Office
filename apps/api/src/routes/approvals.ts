import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';

import { AGENT_IDS } from '@flux88/core';
import type { Db } from '@flux88/db';
import {
  approvalBinding, consumeApprovalGrant, createApprovalRequest, decideApproval, getApproval, listApprovals, proposalSchema, queueApprovedDiscordNotificationBatch, reauthenticateOwner,
} from '../policy/approvals.js';
import { prepareDiscordNotificationBatch } from '../policy/discord-notification-approvals.js';
import { emitEvent } from '../events.js';

const createSchema = proposalSchema.extend({ requestingAgentId: z.enum(AGENT_IDS).optional() }).strict();
const decisionSchema = z.object({ password: z.string().min(1).max(256), reason: z.string().max(1000).optional() }).strict();
const statusSchema = z.enum(['pending', 'approved', 'rejected', 'expired']);

/** Mounted only under the authenticated-owner API; consumption is never an HTTP endpoint. */
export function approvalRoutes(db: Db, discordDestination?: { guildId?: string; channelId?: string }, githubConnector: 'mock' | 'github' = 'mock') {
  const app = new Hono<{ Variables: { sessionId: string } }>();
  app.use(bodyLimit({ maxSize: 131_072 }));
  app.get('/', async (c) => {
    const raw = c.req.query('status');
    const status = statusSchema.safeParse(raw);
    if (raw !== undefined && !status.success) return c.json({ error: { code: 'invalid_input', message: 'Invalid approval status' } }, 400);
    return c.json({ items: await listApprovals(db, status.success ? status.data : undefined) });
  });
  app.post('/', async (c) => {
    const input = createSchema.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: { code: 'invalid_input', message: 'Invalid approval proposal' } }, 400);
    const { requestingAgentId, ...proposal } = input.data;
    const result = await createApprovalRequest(db, requestingAgentId ? { kind: 'agent', agentId: requestingAgentId } : { kind: 'owner' }, proposal);
    if (!result.ok) return c.json({ error: { code: result.code, message: 'Approval proposal refused' } }, result.code === 'permission_denied' ? 403 : result.code === 'secret_rejected' ? 422 : 400);
    emitEvent({ channel: 'approval', data: { id: result.value.id, status: result.value.status } });
    return c.json(result.value, 201);
  });
  app.post('/discord-batches', async (c) => {
    const input = z.object({ notificationIds: z.array(z.string().uuid()).min(1).max(25) }).strict()
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: { code: 'invalid_input', message: 'Invalid notification batch' } }, 400);
    if (!discordDestination?.guildId || !discordDestination.channelId) {
      return c.json({ error: { code: 'connector_unavailable', message: 'Discord destination is not configured' } }, 409);
    }
    const result = await prepareDiscordNotificationBatch(db, input.data.notificationIds, {
      guildId: discordDestination.guildId, channelId: discordDestination.channelId,
    });
    if (!result.ok) return c.json({ error: { code: result.code, message: 'Discord notification batch refused' } },
      result.code === 'permission_denied' ? 403 : result.code === 'conflict' ? 409 : 400);
    emitEvent({ channel: 'approval', data: { id: result.value.request.id, status: result.value.request.status } });
    return c.json(result.value.request, 201);
  });
  app.get('/:id', async (c) => {
    const request = await getApproval(db, c.req.param('id'));
    return request ? c.json(request) : c.json({ error: { code: 'not_found', message: 'Unknown approval' } }, 404);
  });
  for (const decision of ['approve', 'reject'] as const) {
    app.post(`/:id/${decision}`, async (c) => {
      const body = decisionSchema.safeParse(await c.req.json().catch(() => null));
      if (!body.success || (decision === 'reject' && !body.data.reason?.trim()) || !z.string().uuid().safeParse(c.req.param('id')).success) {
        return c.json({ error: { code: 'invalid_input', message: 'Invalid approval decision' } }, 400);
      }
      const proof = await reauthenticateOwner(db, c.get('sessionId') as string, body.data.password);
      if (!proof.ok) return c.json({ error: { code: 'auth_failed', message: 'Authentication failed' } }, 401);
      const result = await decideApproval(db, proof.value, c.req.param('id'), decision, body.data.reason ?? '');
      if (!result.ok) return c.json({ error: { code: result.code, message: 'Approval decision refused' } }, result.code === 'auth_failed' ? 401 : result.code === 'not_found' ? 404 : 409);
      let outboxIds: string[] | null = null;
      if (decision === 'approve' && result.value.request.actionType === 'external_communication' && result.value.request.batchId) {
        const queued = await queueApprovedDiscordNotificationBatch(db, result.value.request.id);
        if (!queued.ok) return c.json({ error: { code: queued.code, message: 'Approved Discord batch could not be queued' } }, 409);
        outboxIds = queued.value.outboxIds;
      } else if (decision === 'approve' && result.value.request.actionType === 'github_write') {
        if (!result.value.grant) return c.json({ error: { code: 'invalid_grant', message: 'Approved GitHub action has no grant' } }, 409);
        const queued = await consumeApprovalGrant(db, result.value.grant, approvalBinding(result.value.request), undefined,
          { githubConnector });
        if (!queued.ok) return c.json({ error: { code: queued.code, message: 'Approved GitHub action could not be queued' } }, 409);
        outboxIds = [queued.value.outboxId];
      }
      emitEvent({ channel: 'approval', data: { id: result.value.request.id, status: result.value.request.status } });
      return c.json({ request: result.value.request, grantId: outboxIds === null ? result.value.grant?.id ?? null : null, outboxIds });
    });
  }
  return app;
}
