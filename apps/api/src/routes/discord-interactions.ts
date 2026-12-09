import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { eq } from 'drizzle-orm';

import { getTask, schema, transitionTask, writeAudit, type Db } from '@flux88/db';
import type { AppConfig } from '@flux88/config';
import { emitEvent } from '../events.js';
import { approvalBinding, consumeApprovalGrant, decideApproval, getApproval, queueApprovedDiscordNotificationBatch, reauthenticateDiscordOwner } from '../policy/approvals.js';
import { verifyDiscordSignature } from '../integrations/discord-signature.js';

const snowflake = z.string().regex(/^\d{17,20}$/);
const primitiveOption = z.object({
  type: z.number().int(),
  name: z.string().min(1).max(32),
  value: z.unknown().optional(),
}).strip();
const subcommandOption = z.object({
  type: z.literal(1),
  name: z.string().min(1).max(32),
  options: z.array(primitiveOption).max(25).optional(),
}).strip();
const dataSchema = z.object({
  name: z.string().min(1).max(32),
  options: z.array(subcommandOption).max(25).optional(),
}).strip();
const commandSchema = z.object({
  id: snowflake,
  type: z.literal(2),
  guild_id: snowflake,
  channel_id: snowflake,
  member: z.object({ user: z.object({ id: snowflake }).strip() }).strip().optional(),
  user: z.object({ id: snowflake }).strip().optional(),
  data: dataSchema,
}).strip();
const taskIdSchema = z.string().uuid();

type DiscordConfig = Pick<AppConfig,
  'DISCORD_APPLICATION_PUBLIC_KEY' | 'DISCORD_OWNER_USER_ID' | 'DISCORD_GUILD_ID' | 'DISCORD_CHANNEL_ID' | 'GITHUB_CONNECTOR'>;

function respond(c: Context, content: string) {
  return c.json({ type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } });
}

async function audit(db: Db, action: string, id: string, code: string, actorId = 'discord') {
  await writeAudit(db, {
    actorType: actorId === 'discord' ? 'connector' : 'owner', actorId,
    action, targetType: 'discord_interaction', targetId: id, payload: { code },
  });
}

function interactionIdFrom(parsed: unknown) {
  if (parsed === null || typeof parsed !== 'object') return null;
  const id = (parsed as { id?: unknown }).id;
  return typeof id === 'string' && /^\d{17,20}$/.test(id) ? id : null;
}

export function discordInteractionRoutes(db: Db, config: DiscordConfig) {
  const app = new Hono();
  app.post('/interactions', bodyLimit({ maxSize: 65_536 }), async (c) => {
    const { DISCORD_APPLICATION_PUBLIC_KEY: publicKey, DISCORD_OWNER_USER_ID: ownerId,
      DISCORD_GUILD_ID: guildId, DISCORD_CHANNEL_ID: channelId } = config;
    if (!publicKey) {
      await audit(db, 'discord.interaction_rejected', 'unverified-request', 'connector_unavailable');
      return c.json({ error: { code: 'connector_unavailable' } }, 503);
    }

    const rawBody = new Uint8Array(await c.req.arrayBuffer());
    const signature = c.req.header('X-Signature-Ed25519');
    const timestamp = c.req.header('X-Signature-Timestamp');
    if (!verifyDiscordSignature({
      ...(signature === undefined ? {} : { signature }),
      ...(timestamp === undefined ? {} : { timestamp }),
      rawBody, publicKey,
    })) {
      await audit(db, 'discord.interaction_rejected', 'unverified-request', 'invalid_signature');
      return c.json({ error: { code: 'invalid_signature' } }, 401);
    }

    let parsed: unknown;
    try { parsed = JSON.parse(Buffer.from(rawBody).toString('utf8')); }
    catch {
      await audit(db, 'discord.interaction_rejected', 'unverified-payload', 'invalid_payload');
      return c.json({ error: { code: 'invalid_payload' } }, 400);
    }

    if (parsed !== null && typeof parsed === 'object' && (parsed as { type?: unknown }).type === 1) {
      return c.json({ type: 1 });
    }
    const interaction = commandSchema.safeParse(parsed);
    if (!interaction.success) {
      await audit(db, 'discord.interaction_rejected', interactionIdFrom(parsed) ?? 'unverified-payload', 'invalid_payload');
      return c.json({ error: { code: 'invalid_payload' } }, 400);
    }
    const { id, guild_id: receivedGuildId, channel_id: receivedChannelId, member, user, data } = interaction.data;
    const userId = member?.user.id ?? user?.id;
    if (!ownerId || !guildId || !channelId) {
      await audit(db, 'discord.interaction_rejected', id, 'connector_unavailable');
      return c.json({ error: { code: 'connector_unavailable' } }, 503);
    }
    if (receivedGuildId !== guildId || receivedChannelId !== channelId || userId !== ownerId) {
      await audit(db, 'discord.interaction_rejected', id, 'identity_mismatch');
      return respond(c, 'This interaction is not authorized.');
    }

    const [claimed] = await db.insert(schema.discordInteractions).values({ interactionId: id, state: 'processing' })
      .onConflictDoNothing().returning({ id: schema.discordInteractions.id });
    if (!claimed) {
      await audit(db, 'discord.interaction_rejected', id, 'duplicate_interaction', `discord:${userId}`);
      return respond(c, 'This interaction was already handled.');
    }

    const actorId = `discord:${userId}`;
    const subcommands = data.options ?? [];
    const subcommand = subcommands.length === 1 ? subcommands[0] : undefined;
    const options = subcommand?.options ?? [];
    const taskOption = options.length === 1 && options[0]?.name === 'task_id' && typeof options[0].value === 'string'
      ? taskIdSchema.safeParse(options[0].value) : null;
    const approvalOption = options.length === 1 && options[0]?.name === 'approval_id' && typeof options[0].value === 'string'
      ? taskIdSchema.safeParse(options[0].value) : null;

    try {
      let content: string;
      if (data.name === 'task' && subcommand?.name === 'status' && taskOption?.success) {
        const task = await getTask(db, taskOption.data);
        content = task ? `Task ${task.id}: ${task.status}.` : 'Task not found.';
      } else if (data.name === 'task' && subcommand?.name === 'pause' && taskOption?.success) {
        const result = await transitionTask(db, taskOption.data, 'blocked', {
          actorType: 'owner', actorId, reason: 'paused_by_owner',
        });
        content = result.ok ? `Task ${result.task.id} paused.` : 'Task could not be paused.';
        if (result.ok) emitEvent({ channel: 'task', data: { taskId: result.task.id, status: result.task.status, reason: 'paused_by_owner' } });
      } else if (data.name === 'approval' && subcommand?.name === 'status' && approvalOption?.success) {
        const approval = await getApproval(db, approvalOption.data);
        content = approval ? `Approval ${approval.id}: ${approval.status}.` : 'Approval not found.';
      } else if (data.name === 'approval' && (subcommand?.name === 'approve' || subcommand?.name === 'reject')) {
        const decision = subcommand.name;
        const approvalId = options.find((option) => option.name === 'approval_id')?.value;
        const reason = options.find((option) => option.name === 'reason')?.value;
        const rejectReason = typeof reason === 'string' ? reason : '';
        const validOptions = decision === 'approve'
          ? options.length === 1 && options[0]?.name === 'approval_id'
          : options.length === 2 && options.some((option) => option.name === 'approval_id') &&
            options.some((option) => option.name === 'reason') && typeof reason === 'string' && reason.trim().length > 0;
        if (!validOptions || typeof approvalId !== 'string' || !taskIdSchema.safeParse(approvalId).success ||
          (decision === 'reject' && typeof reason === 'string' && reason.length > 1000)) {
          content = 'Invalid approval decision.';
        } else {
          const authorization = await reauthenticateDiscordOwner(db, userId ?? '', ownerId, id, approvalId, decision);
          if (!authorization.ok) {
            content = 'This interaction is not authorized.';
          } else {
            const result = await decideApproval(db, authorization.value, approvalId, decision, rejectReason, id);
            if (!result.ok) {
              content = result.code === 'expired' ? 'This approval has expired.'
                : result.code === 'not_found' ? 'Approval not found.' : 'This approval could not be decided.';
            } else {
              let queueFailed = false;
              let queueFailureMessage = 'its notification batch could not be queued';
              if (decision === 'approve' && result.value.request.actionType === 'external_communication' && result.value.request.batchId) {
                const queued = await queueApprovedDiscordNotificationBatch(db, result.value.request.id);
                queueFailed = !queued.ok;
              } else if (decision === 'approve' && result.value.request.actionType === 'github_write') {
                queueFailureMessage = 'the GitHub comment could not be queued';
                const queued = result.value.grant
                  ? await consumeApprovalGrant(db, result.value.grant, approvalBinding(result.value.request), undefined,
                    { githubConnector: config.GITHUB_CONNECTOR === 'live' ? 'github' : 'mock' })
                  : { ok: false as const };
                queueFailed = !queued.ok;
              }
              emitEvent({ channel: 'approval', data: { id: result.value.request.id, status: result.value.request.status } });
              content = queueFailed ? `Approval saved, but ${queueFailureMessage}.`
                : `Approval ${decision === 'approve' ? 'approved' : 'rejected'}.`;
            }
          }
        }
      } else {
        await db.update(schema.discordInteractions).set({ state: 'failed', updatedAt: new Date() })
          .where(eq(schema.discordInteractions.id, claimed.id));
        await audit(db, 'discord.interaction_rejected', id, 'unsupported_command', actorId);
        return respond(c, 'This command is not supported.');
      }
      await db.update(schema.discordInteractions).set({ state: 'completed', updatedAt: new Date() })
        .where(eq(schema.discordInteractions.id, claimed.id));
      await audit(db, 'discord.interaction_completed', id, 'handled', actorId);
      return respond(c, content);
    } catch {
      await db.update(schema.discordInteractions).set({ state: 'failed', updatedAt: new Date() })
        .where(eq(schema.discordInteractions.id, claimed.id));
      await audit(db, 'discord.interaction_failed', id, 'service_error', actorId);
      return respond(c, 'The command could not be completed.');
    }
  });
  return app;
}
