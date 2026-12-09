import { createHash, randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { policyConfigSchema } from '@flux88/agents';
import { createTask, schema, type Db } from '@flux88/db';
import { connectTestDb, truncateMutableTables } from '@flux88/db/testing';
import { GitHubWriteUncertainError, type GitHubIssueCommentWriter } from '@flux88/connectors';
import { dispatchNextGitHubComment, dispatchNextOutbox, recoverUncertainGitHubComments, startGitHubCommentDispatcher } from './outbox.js';

const { db, client } = connectTestDb();
const body = 'Thank you. We will fix the reported issue.';
const sourceUrl = 'https://github.com/owner/repo/pull/42#discussion_r123';
let originalGitHubMode: 'read_only' | 'write_enabled' | undefined;
let originalDataConfig: unknown;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

async function enqueue(options: { approved?: boolean; consumed?: boolean; connector?: 'github' | 'mock'; ttlMs?: number } = {}) {
  const task = await createTask(db, { title: 'Prepare GitHub response', creator: 'owner', assigneeAgentId: 'data', status: 'awaiting_approval' });
  const [feedback] = await db.insert(schema.externalFeedback).values({
    provider: 'github', externalId: `comment-${randomUUID()}`, externalType: 'pull_request_review_comment',
    taskId: task.id, assigneeAgentId: 'data', authorLogin: 'reviewer', bodyExcerpt: 'Please fix this edge case.',
    sourceUrl, state: 'linked', provenance: 'untrusted',
  }).returning();
  const [artifact] = await db.insert(schema.artifacts).values({
    taskId: task.id, agentId: 'data', kind: 'github_feedback_response_draft', title: 'Reply', content: body,
    sourceFeedbackId: feedback!.id, sourceUrl, sourceProvenance: 'untrusted',
  }).returning();
  const [agent] = await db.select().from(schema.agents).where(eq(schema.agents.id, 'data'));
  const requesterPolicyHash = createHash('sha256').update(canonical({
    enabled: agent!.enabled, policy: policyConfigSchema.parse(agent!.config),
  })).digest('hex');
  const actionPayload = { feedbackId: feedback!.id, draftArtifactId: artifact!.id, body };
  const targetResource = 'github:owner/repo#42';
  const expiresAt = new Date(Date.now() + (options.ttlMs ?? 15 * 60_000));
  const [request] = await db.insert(schema.approvalRequests).values({
    requestingActorType: 'agent', requestingAgentId: 'data', taskId: task.id, actionType: 'github_write',
    actionPayload, targetResource, expectedImpact: 'Post the exact response.', risks: 'Public comment.',
    expiresAt, dedupeKey: randomUUID(), status: options.approved === false ? 'pending' : 'approved',
    ...(options.approved === false ? {} : { decidedBy: 'owner', decidedAt: new Date() }),
  }).returning();
  if (options.approved === false) return { task, feedback: feedback!, artifact: artifact!, request: request!, grant: null, delivery: null };
  const [grant] = await db.insert(schema.approvalGrants).values({ approvalRequestId: request!.id }).returning();
  if (options.consumed !== false) await db.update(schema.approvalGrants).set({ consumedAt: new Date() }).where(eq(schema.approvalGrants.id, grant!.id));
  const payload = { approvalRequestId: request!.id, requester: { kind: 'agent', agentId: 'data' },
    actionType: 'github_write', targetResource, actionPayload, expiresAt: expiresAt.toISOString(),
    requesterPolicyHash, targetStateHash: null };
  const [delivery] = await db.insert(schema.outbox).values({ connector: options.connector ?? 'github', operation: 'github_write', grantId: grant!.id,
    payload, idempotencyKey: `approval:${request!.id}` }).returning();
  return { task, feedback: feedback!, artifact: artifact!, request: request!, grant: grant!, delivery: delivery! };
}

const writer = (createIssueComment = vi.fn(async () => ({ id: 123, htmlUrl: 'https://github.com/owner/repo/pull/42#issuecomment-123' }))) =>
  ({ createIssueComment }) as GitHubIssueCommentWriter;

beforeEach(async () => {
  await truncateMutableTables(db);
  const [account] = await db.select().from(schema.connectorAccounts).where(eq(schema.connectorAccounts.provider, 'github'));
  if (!account) throw new Error('seeded GitHub connector account missing');
  originalGitHubMode = account.mode;
  await db.update(schema.connectorAccounts).set({ mode: 'write_enabled' }).where(eq(schema.connectorAccounts.id, account.id));
  const [agent] = await db.select().from(schema.agents).where(eq(schema.agents.id, 'data'));
  if (!agent) throw new Error('seeded data agent missing');
  originalDataConfig = agent.config;
  const config = agent.config as { allowedTools: string[]; dataScopes: string[] };
  await db.update(schema.agents).set({ config: {
    ...(agent.config as object),
    allowedTools: [...new Set([...config.allowedTools, 'github.write'])],
    dataScopes: [...new Set([...config.dataScopes, 'github:write'])],
  } }).where(eq(schema.agents.id, 'data'));
});
afterEach(async () => {
  if (originalGitHubMode) {
    await db.update(schema.connectorAccounts).set({ mode: originalGitHubMode }).where(eq(schema.connectorAccounts.provider, 'github'));
  }
  if (originalDataConfig) {
    await db.update(schema.agents).set({ config: originalDataConfig as Record<string, unknown> }).where(eq(schema.agents.id, 'data'));
  }
});
afterAll(async () => { await client.end(); });

describe('T015 grant-bound GitHub comment outbox', () => {
  it('does not call GitHub before the exact approval grant is consumed', async () => {
    await enqueue({ approved: false, consumed: false });
    const transport = writer();

    expect(await dispatchNextGitHubComment(db, transport)).toBe('idle');
    expect(transport.createIssueComment).not.toHaveBeenCalled();
  });

  it('posts the exact linked response once and never replays it', async () => {
    const { delivery } = await enqueue();
    const transport = writer();

    expect(await dispatchNextGitHubComment(db, transport)).toBe('dispatched');
    expect(transport.createIssueComment).toHaveBeenCalledWith('owner/repo', 42, body);
    expect(await dispatchNextGitHubComment(db, transport)).toBe('idle');
    expect(transport.createIssueComment).toHaveBeenCalledOnce();
    expect(await db.select().from(schema.outbox).where(eq(schema.outbox.id, delivery!.id))).toMatchObject([{ status: 'dispatched', attempts: 1 }]);
    expect(await db.select().from(schema.auditEvents).where(and(eq(schema.auditEvents.targetId, delivery!.id), eq(schema.auditEvents.action, 'outbox.github_comment_sent')))).toHaveLength(1);
  });

  it('records an approved GitHub comment as simulated in mock mode', async () => {
    const { delivery } = await enqueue({ connector: 'mock' });

    expect(await dispatchNextOutbox(db)).toBe('dispatched');
    expect(await db.select().from(schema.outbox).where(eq(schema.outbox.id, delivery!.id)))
      .toMatchObject([{ status: 'dispatched', attempts: 1 }]);
    expect(await db.select().from(schema.auditEvents).where(and(
      eq(schema.auditEvents.targetId, delivery!.id), eq(schema.auditEvents.action, 'outbox.mock_executed'),
    ))).toMatchObject([{ payload: { simulated: true, operation: 'github_write' } }]);
  });

  it('halts if the stored response changes after approval', async () => {
    const { artifact } = await enqueue();
    await db.update(schema.artifacts).set({ content: 'Changed after approval' }).where(eq(schema.artifacts.id, artifact.id));
    const transport = writer();

    expect(await dispatchNextGitHubComment(db, transport)).toBe('halted_revalidation');
    expect(transport.createIssueComment).not.toHaveBeenCalled();
  });

  it('halts when the GitHub connector remains read-only', async () => {
    const { delivery } = await enqueue();
    await db.update(schema.connectorAccounts).set({ mode: 'read_only' }).where(eq(schema.connectorAccounts.provider, 'github'));
    const transport = writer();

    expect(await dispatchNextGitHubComment(db, transport)).toBe('halted_revalidation');
    expect(transport.createIssueComment).not.toHaveBeenCalled();
    expect(await db.select().from(schema.outbox).where(eq(schema.outbox.id, delivery!.id)))
      .toMatchObject([{ status: 'halted_revalidation', attempts: 0 }]);
  });

  it('halts when the approval expires before dispatch', async () => {
    await enqueue();
    const transport = writer();

    expect(await dispatchNextGitHubComment(db, transport, new Date(Date.now() + 16 * 60_000))).toBe('halted_revalidation');
    expect(transport.createIssueComment).not.toHaveBeenCalled();
  });

  it('rechecks expiry after the claim transaction commits and before POST', async () => {
    const { delivery } = await enqueue({ ttlMs: 2_000 });
    await db.execute(sql`CREATE FUNCTION test_t015_delay_comment_claim() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action = 'outbox.github_comment_attempted' THEN PERFORM pg_sleep(2.2); END IF; RETURN NEW; END $$`);
    await db.execute(sql`CREATE TRIGGER test_t015_delay_comment_claim BEFORE INSERT ON audit_events
      FOR EACH ROW EXECUTE FUNCTION test_t015_delay_comment_claim()`);
    const transport = writer();
    try {
      expect(await dispatchNextGitHubComment(db, transport)).toBe('halted_revalidation');
    } finally {
      await db.execute(sql`DROP TRIGGER test_t015_delay_comment_claim ON audit_events`);
      await db.execute(sql`DROP FUNCTION test_t015_delay_comment_claim()`);
    }
    expect(transport.createIssueComment).not.toHaveBeenCalled();
    expect(await db.select().from(schema.outbox).where(eq(schema.outbox.id, delivery!.id)))
      .toMatchObject([{ status: 'halted_revalidation', attempts: 1 }]);
    expect(await db.select().from(schema.auditEvents).where(and(
      eq(schema.auditEvents.targetId, delivery!.id), eq(schema.auditEvents.action, 'outbox.halted_revalidation'),
    ))).toMatchObject([{ payload: { code: 'approval_expired_before_network' } }]);
  });

  it('stops if approval expires during the final database recheck', async () => {
    const { delivery, task, request } = await enqueue({ ttlMs: 1_500 });
    const transaction = db.transaction.bind(db);
    let transactionCount = 0;
    const delayedDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property === 'transaction') {
          return async (callback: Parameters<Db['transaction']>[0]) => {
            const result = await transaction(callback);
            transactionCount += 1;
            if (transactionCount === 2) await new Promise((resolve) => setTimeout(resolve, 1_700));
            return result;
          };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const transport = writer();

    expect(await dispatchNextGitHubComment(delayedDb as Db, transport)).toBe('halted_revalidation');
    expect(transport.createIssueComment).not.toHaveBeenCalled();
    expect(await db.select().from(schema.outbox).where(eq(schema.outbox.id, delivery!.id)))
      .toMatchObject([{ status: 'halted_revalidation', attempts: 1 }]);
    expect(await db.select().from(schema.notifications).where(eq(schema.notifications.dedupeKey, `outbox.revalidation:${delivery!.id}`)))
      .toMatchObject([{ taskId: task.id, approvalRequestId: request.id }]);
  });

  it('rechecks connector write permission after the claim transaction commits', async () => {
    const { delivery } = await enqueue();
    await db.execute(sql`CREATE FUNCTION test_t015_revoke_github_write() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
      BEGIN
        IF NEW.action = 'outbox.github_comment_attempted' THEN
          UPDATE connector_accounts SET mode = 'read_only' WHERE provider = 'github';
        END IF;
        RETURN NEW;
      END $$`);
    await db.execute(sql`CREATE TRIGGER test_t015_revoke_github_write BEFORE INSERT ON audit_events
      FOR EACH ROW EXECUTE FUNCTION test_t015_revoke_github_write()`);
    const transport = writer();
    try {
      expect(await dispatchNextGitHubComment(db, transport)).toBe('halted_revalidation');
    } finally {
      await db.execute(sql`DROP TRIGGER test_t015_revoke_github_write ON audit_events`);
      await db.execute(sql`DROP FUNCTION test_t015_revoke_github_write()`);
    }
    expect(transport.createIssueComment).not.toHaveBeenCalled();
    expect(await db.select().from(schema.outbox).where(eq(schema.outbox.id, delivery!.id)))
      .toMatchObject([{ status: 'halted_revalidation', attempts: 1 }]);
    expect(await db.select().from(schema.auditEvents).where(and(
      eq(schema.auditEvents.targetId, delivery!.id), eq(schema.auditEvents.action, 'outbox.halted_revalidation'),
    ))).toMatchObject([{ payload: { code: 'github_connector_not_write_enabled' } }]);
  });

  it('halts when the requesting agent is disabled after approval', async () => {
    await enqueue();
    await db.update(schema.agents).set({ enabled: false }).where(eq(schema.agents.id, 'data'));
    const transport = writer();

    try {
      expect(await dispatchNextGitHubComment(db, transport)).toBe('halted_revalidation');
      expect(transport.createIssueComment).not.toHaveBeenCalled();
    } finally {
      await db.update(schema.agents).set({ enabled: true }).where(eq(schema.agents.id, 'data'));
    }
  });

  it('marks an uncertain POST failed and does not retry it', async () => {
    await enqueue();
    const transport = writer(vi.fn(async () => { throw new GitHubWriteUncertainError(); }));

    expect(await dispatchNextGitHubComment(db, transport)).toBe('failed');
    expect(await dispatchNextGitHubComment(db, transport)).toBe('idle');
    expect(transport.createIssueComment).toHaveBeenCalledOnce();
    const [delivery] = await db.select().from(schema.outbox);
    expect(delivery).toMatchObject({ status: 'failed', attempts: 1 });
    expect(await db.select().from(schema.auditEvents).where(and(eq(schema.auditEvents.targetId, delivery!.id), eq(schema.auditEvents.action, 'outbox.github_comment_uncertain')))).toHaveLength(1);
  });

  it('marks a claimed but unfinished write uncertain on restart without replay', async () => {
    const { delivery } = await enqueue();
    await db.update(schema.outbox).set({ status: 'dispatched', attempts: 1, updatedAt: new Date(0) }).where(eq(schema.outbox.id, delivery!.id));

    expect(await recoverUncertainGitHubComments(db)).toBe(1);
    expect(await db.select().from(schema.outbox).where(eq(schema.outbox.id, delivery!.id))).toMatchObject([{ status: 'failed' }]);
    const transport = writer();
    expect(await dispatchNextGitHubComment(db, transport)).toBe('idle');
    expect(transport.createIssueComment).not.toHaveBeenCalled();
  });

  it('recovers stale claims that appear after dispatcher startup', async () => {
    const transport = writer();
    const dispatcher = startGitHubCommentDispatcher(db, transport, () => {}, 10);
    try {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const { delivery } = await enqueue();
      await db.update(schema.outbox).set({ status: 'dispatched', attempts: 1, updatedAt: new Date(0) })
        .where(eq(schema.outbox.id, delivery!.id));

      await vi.waitFor(async () => {
        expect(await db.select().from(schema.outbox).where(eq(schema.outbox.id, delivery!.id)))
          .toMatchObject([{ status: 'failed' }]);
      }, { timeout: 3_000 });
      expect(transport.createIssueComment).not.toHaveBeenCalled();
    } finally { await dispatcher.close(); }
  });
});
