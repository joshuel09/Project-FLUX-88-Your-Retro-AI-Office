/** T041: durable, mock-only delivery. The worker never mints or consumes grants. */
import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm';
import { githubCommentActionPayloadSchema, policyConfigSchema } from '@flux88/agents';
import { mockTargetStateHash, schema, type Db } from '@flux88/db';
import {
  GitHubAuthenticationError,
  GitHubClientError,
  GitHubPermissionError,
  GitHubRateLimitError,
  GitHubWriteError,
  GitHubWriteUncertainError,
  type GitHubIssueCommentWriter,
} from '@flux88/connectors';

const { outbox, approvalRequests, approvalGrants, auditEvents, agents, notifications } = schema;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Delivery = typeof outbox.$inferSelect;
export const OUTBOX_MAX_ATTEMPTS = 3;
const BATCH_SIZE = 25;

/** Mock effects must be transactional database writes, never network/OS side effects. */
export type MockExecutor = (tx: Tx, delivery: Readonly<Delivery>) => Promise<void>;
export type DispatchResult = 'idle' | 'dispatched' | 'retry' | 'failed' | 'halted_revalidation';
type Connector = typeof schema.outbox.$inferSelect['connector'];

async function record(tx: Tx, delivery: Delivery, action: string, payload: Record<string, unknown>) {
  await tx.insert(auditEvents).values({ actorType: 'system', actorId: 'outbox', action,
    targetType: 'outbox', targetId: delivery.id, payload });
}

/** A persisted, visibly simulated receipt is the entire Phase 1 mock effect. */
const executeMock: MockExecutor = async (tx, delivery) => {
  await record(tx, delivery, 'outbox.mock_executed', {
    simulated: true, operation: delivery.operation, idempotencyKey: delivery.idempotencyKey,
  });
};

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonical((value as Record<string, unknown>)[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

/**
 * SKIP LOCKED permits concurrent pollers. Receipt, delivery status and audit commit
 * together; crash/rollback leaves no effect to repeat. This guarantee is specific
 * to the transactional mock, not a promise of exactly-once external delivery.
 */
export async function dispatchNextOutbox(db: Db, execute: MockExecutor = executeMock,
  connectors: Connector[] = ['mock', 'github', 'trello']): Promise<DispatchResult> {
  return db.transaction(async (tx) => {
    // Restrict every pooled transaction, without changing other worker sessions.
    await tx.execute(sql`SET LOCAL ROLE flux88_worker`);
    const [delivery] = await tx.select().from(outbox).where(and(
      eq(outbox.status, 'pending'), inArray(outbox.connector, connectors),
      sql`${outbox.attempts} < ${OUTBOX_MAX_ATTEMPTS}`,
      // Persisted exponential backoff: 1s then 2s. Restarts do not reset retries.
      sql`(${outbox.attempts} = 0 OR ${outbox.updatedAt} <= clock_timestamp() - make_interval(secs => power(2, ${outbox.attempts} - 1)::integer))`,
    )).orderBy(asc(outbox.createdAt), asc(outbox.id)).limit(1).for('update', { skipLocked: true });
    if (!delivery) return 'idle';
    // Approved requests and consumed grants are immutable; plain reads retain
    // the worker role's SELECT-only approval privileges (FOR SHARE needs UPDATE).
    const [grant] = await tx.select().from(approvalGrants).where(eq(approvalGrants.id, delivery.grantId));
    const [request] = grant ? await tx.select().from(approvalRequests)
      .where(eq(approvalRequests.id, grant.approvalRequestId)) : [];
    let requesterPolicyHash: string | null = null;
    if (request?.requestingActorType === 'agent' && request.requestingAgentId) {
      const [agent] = await tx.select().from(agents).where(eq(agents.id, request.requestingAgentId));
      const policy = agent ? policyConfigSchema.safeParse(agent.config) : null;
      if (agent && policy?.success) requesterPolicyHash = createHash('sha256').update(canonical({ enabled: agent.enabled, policy: policy.data })).digest('hex');
    }
    const targetAccounts = await tx.select({ config: schema.connectorAccounts.config }).from(schema.connectorAccounts);
    const currentTargetStateHash = request ? mockTargetStateHash(targetAccounts, request.targetResource) : null;
    const expected = request ? {
      approvalRequestId: request.id, actionType: request.actionType, actionPayload: request.actionPayload,
      targetResource: request.targetResource, expiresAt: request.expiresAt.toISOString(),
      requester: request.requestingActorType === 'owner' ? { kind: 'owner' }
        : { kind: 'agent', agentId: request.requestingAgentId },
      requesterPolicyHash, targetStateHash: request.targetStateHash,
    } : null;
    const valid = delivery.connector === 'mock' && delivery.operation !== 'agent_config_change' &&
      grant?.consumedAt && request?.status === 'approved' && request.expiresAt.getTime() > Date.now() &&
      delivery.operation === request.actionType && delivery.idempotencyKey === `approval:${request.id}` &&
      request.targetStateHash !== null && currentTargetStateHash === request.targetStateHash &&
      canonical(delivery.payload) === canonical(expected);
    if (!valid) {
      await tx.update(outbox).set({ status: 'halted_revalidation', updatedAt: new Date() }).where(eq(outbox.id, delivery.id));
      const code = !request || !grant?.consumedAt || request.status !== 'approved' ? 'invalid_approval'
        : request.expiresAt.getTime() <= Date.now() ? 'approval_expired'
          : request.targetStateHash === null || currentTargetStateHash === null || currentTargetStateHash !== request.targetStateHash || canonical(delivery.payload) !== canonical(expected) ? 'target_or_permission_changed'
            : 'unsupported_mock_delivery';
      await record(tx, delivery, 'outbox.halted_revalidation', { code });
      await tx.insert(notifications).values({
        channel: 'dashboard', taskId: request?.taskId ?? null, approvalRequestId: request?.id ?? null,
        body: 'An approved action was stopped because its approval, target, or requester permission state could not be verified at dispatch. Review the approval request.',
        dedupeKey: `outbox.revalidation:${delivery.id}`,
      });
      return 'halted_revalidation';
    }
    const attempts = delivery.attempts + 1;
    // Executor exceptions roll back the mock effect to a savepoint, while the
    // outer transaction persists the failed attempt. DB/audit failures still
    // propagate: infrastructure failure never means successful delivery.
    let failed = false;
    try {
      await tx.transaction(async (attempt) => execute(attempt, Object.freeze({ ...delivery, attempts })));
    } catch {
      failed = true;
    }
    if (failed) {
      const status = attempts >= OUTBOX_MAX_ATTEMPTS ? 'failed' : 'pending';
      await tx.update(outbox).set({ attempts, status, updatedAt: new Date() }).where(eq(outbox.id, delivery.id));
      await record(tx, delivery, 'outbox.delivery_failed', { attempts, terminal: status === 'failed', code: 'mock_executor_failed' });
      return status === 'failed' ? 'failed' : 'retry';
    }
    await tx.update(outbox).set({ attempts, status: 'dispatched', updatedAt: new Date() }).where(eq(outbox.id, delivery.id));
    await record(tx, delivery, 'outbox.dispatched', { attempts, simulated: true });
    return 'dispatched';
  });
}

/** Poll PostgreSQL immediately and periodically; shutdown drains the in-flight batch. */
export function startOutboxDispatcher(db: Db, onError: () => void, intervalMs = 1000,
  connectors: Connector[] = ['mock', 'github', 'trello']) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void>;
  const tick = async () => {
    try {
      for (let i = 0; i < BATCH_SIZE && !stopped; i++) {
        if (await dispatchNextOutbox(db, executeMock, connectors) === 'idle') break;
      }
    } catch {
      onError(); // Deliberately omit payloads, credentials and raw database errors.
    } finally {
      if (!stopped) timer = setTimeout(() => { active = tick(); }, intervalMs);
    }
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

function githubTarget(sourceUrl: string): { repository: string; issueNumber: number; targetResource: string } | null {
  try {
    const url = new URL(sourceUrl);
    const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(?:issues|pull)\/([1-9]\d*)$/.exec(url.pathname);
    if (url.origin !== 'https://github.com' || url.search || !match || match[1] === '.' || match[1] === '..' || match[2] === '.' || match[2] === '..') return null;
    const issueNumber = Number(match[3]);
    if (!Number.isSafeInteger(issueNumber)) return null;
    return { repository: `${match[1]}/${match[2]}`, issueNumber, targetResource: `github:${match[1]}/${match[2]}#${match[3]}` };
  } catch { return null; }
}

function githubErrorCode(error: unknown): string {
  if (error instanceof GitHubWriteUncertainError) return 'delivery_uncertain';
  if (error instanceof GitHubAuthenticationError) return 'authentication_failed';
  if (error instanceof GitHubPermissionError) return 'permission_denied';
  if (error instanceof GitHubRateLimitError) return 'rate_limited';
  if (error instanceof GitHubWriteError && error.status && error.status >= 500) return 'provider_unavailable';
  if (error instanceof GitHubClientError) return 'invalid_or_unavailable_target';
  return 'provider_failure';
}

/** Claims an exact approved write before network I/O; ambiguous POSTs are never retried. */
export async function dispatchNextGitHubComment(
  db: Db,
  writer: GitHubIssueCommentWriter,
  now = new Date(),
): Promise<DispatchResult> {
  const work = await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL ROLE flux88_worker`);
    const [delivery] = await tx.select().from(schema.outbox).where(and(
      eq(schema.outbox.connector, 'github'), eq(schema.outbox.operation, 'github_write'), eq(schema.outbox.status, 'pending'),
    )).orderBy(asc(schema.outbox.createdAt), asc(schema.outbox.id)).limit(1).for('update', { skipLocked: true });
    if (!delivery) return null;
    const payload = delivery.payload as Record<string, unknown>;
    const [grant] = await tx.select().from(schema.approvalGrants).where(eq(schema.approvalGrants.id, delivery.grantId));
    const [request] = grant ? await tx.select().from(schema.approvalRequests).where(eq(schema.approvalRequests.id, grant.approvalRequestId)) : [];
    const action = githubCommentActionPayloadSchema.safeParse(request?.actionPayload);
    const task = request?.taskId ? (await tx.select().from(schema.tasks).where(eq(schema.tasks.id, request.taskId)))[0] : undefined;
    const agentId = request?.requestingAgentId;
    const [agent] = agentId ? await tx.select().from(schema.agents).where(eq(schema.agents.id, agentId)) : [];
    const policy = agent ? policyConfigSchema.safeParse(agent.config) : null;
    const requesterPolicyHash = agent && policy?.success
      ? createHash('sha256').update(canonical({ enabled: agent.enabled, policy: policy.data })).digest('hex') : null;
    const feedback = action.success
      ? (await tx.select().from(schema.externalFeedback).where(eq(schema.externalFeedback.id, action.data.feedbackId)))[0] : undefined;
    const artifact = action.success
      ? (await tx.select().from(schema.artifacts).where(eq(schema.artifacts.id, action.data.draftArtifactId)))[0] : undefined;
    const target = feedback ? githubTarget(feedback.sourceUrl) : null;
    const expected = request && agentId ? {
      approvalRequestId: request.id, requester: { kind: 'agent', agentId }, actionType: request.actionType,
      targetResource: request.targetResource, actionPayload: request.actionPayload,
      expiresAt: request.expiresAt.toISOString(), requesterPolicyHash, targetStateHash: request.targetStateHash,
    } : null;
    const valid = !!request && !!grant?.consumedAt && request.status === 'approved' &&
      request.requestingActorType === 'agent' && !!agent?.enabled && !!policy?.success &&
      request.expiresAt.getTime() > now.getTime() && delivery.idempotencyKey === `approval:${request.id}` &&
      delivery.connector === 'github' && delivery.operation === 'github_write' &&
      canonical(payload) === canonical(expected) && action.success && !!task && !task.simulated &&
      task.status === 'awaiting_approval' && task.assigneeAgentId === agentId &&
      !!feedback && feedback.provider === 'github' && feedback.taskId === task.id && feedback.assigneeAgentId === agentId &&
      feedback.state === 'linked' && feedback.provenance === 'untrusted' &&
      !!artifact && artifact.taskId === task.id && artifact.agentId === agentId && artifact.kind === 'github_feedback_response_draft' &&
      artifact.sourceFeedbackId === feedback.id && artifact.sourceUrl === feedback.sourceUrl && artifact.sourceProvenance === 'untrusted' &&
      artifact.content === action.data.body && !!target && target.targetResource === request.targetResource;
    if (!valid || !target || !request) {
      await tx.update(schema.outbox).set({ status: 'halted_revalidation', updatedAt: now }).where(eq(schema.outbox.id, delivery.id));
      await record(tx, delivery, 'outbox.halted_revalidation', { code: 'github_comment_binding_changed' });
      await tx.insert(schema.notifications).values({
        channel: 'dashboard', taskId: request?.taskId ?? null, approvalRequestId: request?.id ?? null,
        body: 'A GitHub comment was stopped because its approved draft, source, target, or permission state could not be verified.',
        dedupeKey: `outbox.revalidation:${delivery.id}`,
      });
      return { halted: true as const };
    }
    const [claimed] = await tx.update(schema.outbox).set({ status: 'dispatched', attempts: delivery.attempts + 1, updatedAt: now })
      .where(and(eq(schema.outbox.id, delivery.id), eq(schema.outbox.status, 'pending'))).returning({ id: schema.outbox.id });
    if (!claimed) return null;
    await record(tx, delivery, 'outbox.github_comment_attempted', { attempts: delivery.attempts + 1 });
    return { id: delivery.id, repository: target.repository, issueNumber: target.issueNumber, body: action.data.body };
  });

  if (!work) return 'idle';
  if ('halted' in work) return 'halted_revalidation';
  try {
    const result = await writer.createIssueComment(work.repository, work.issueNumber, work.body);
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL ROLE flux88_worker`);
      await tx.insert(schema.auditEvents).values({ actorType: 'system', actorId: 'github-outbox', action: 'outbox.github_comment_sent',
        targetType: 'outbox', targetId: work.id, payload: { commentId: result.id, htmlUrl: result.htmlUrl } });
    });
    return 'dispatched';
  } catch (error) {
    const code = githubErrorCode(error);
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL ROLE flux88_worker`);
      await tx.update(schema.outbox).set({ status: 'failed', updatedAt: new Date() }).where(eq(schema.outbox.id, work.id));
      await tx.insert(schema.auditEvents).values({ actorType: 'system', actorId: 'github-outbox',
        action: code === 'delivery_uncertain' ? 'outbox.github_comment_uncertain' : 'outbox.github_comment_failed',
        targetType: 'outbox', targetId: work.id, payload: { code } });
    });
    return 'failed';
  }
}

/** A claimed GitHub POST with no terminal receipt is uncertain after restart; never replay it. */
export async function recoverUncertainGitHubComments(db: Db, now = new Date(), staleAfterMs = 60_000): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL ROLE flux88_worker`);
    const stale = await tx.select({ id: schema.outbox.id }).from(schema.outbox).where(and(
      eq(schema.outbox.connector, 'github'), eq(schema.outbox.operation, 'github_write'),
      eq(schema.outbox.status, 'dispatched'), sql`${schema.outbox.attempts} > 0`,
      lte(schema.outbox.updatedAt, new Date(now.getTime() - staleAfterMs)),
    )).orderBy(asc(schema.outbox.updatedAt), asc(schema.outbox.id)).for('update', { skipLocked: true });
    let recovered = 0;
    for (const delivery of stale) {
      const terminal = await tx.select({ id: schema.auditEvents.id }).from(schema.auditEvents).where(and(
        eq(schema.auditEvents.targetId, delivery.id),
        inArray(schema.auditEvents.action, ['outbox.github_comment_sent', 'outbox.github_comment_failed', 'outbox.github_comment_uncertain']),
      )).limit(1);
      if (terminal.length) continue;
      await tx.update(schema.outbox).set({ status: 'failed', updatedAt: now }).where(eq(schema.outbox.id, delivery.id));
      await tx.insert(auditEvents).values({ actorType: 'system', actorId: 'outbox',
        action: 'outbox.github_comment_uncertain', targetType: 'outbox', targetId: delivery.id,
        payload: { code: 'worker_restarted_before_receipt' } });
      recovered++;
    }
    return recovered;
  });
}

export function startGitHubCommentDispatcher(
  db: Db,
  writer: GitHubIssueCommentWriter,
  onError: () => void,
  intervalMs = 1000,
) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void>;
  const tick = async () => {
    try {
      for (let i = 0; i < BATCH_SIZE && !stopped; i++) {
        if (await dispatchNextGitHubComment(db, writer) === 'idle') break;
      }
    } catch { onError(); }
    finally { if (!stopped) timer = setTimeout(() => { active = tick(); }, intervalMs); }
  };
  active = recoverUncertainGitHubComments(db).then(() => tick()).catch(() => { onError(); if (!stopped) timer = setTimeout(() => { active = tick(); }, intervalMs); });
  return { async close() { stopped = true; if (timer) clearTimeout(timer); await active; } };
}
