import { eq, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTask, schema } from '@flux88/db';
import { connectTestDb, truncateMutableTables } from '@flux88/db/testing';
import { intakeNextAgentProposal, startAgentProposalIntake } from './agent-proposals.js';

const { db, client } = connectTestDb();
const { tasks, agentRuns, agentActionProposals, approvalRequests, approvalGrants, outbox } = schema;
let originalDataConfig: unknown;
const draft = { actionType: 'publish_content', actionPayload: { text: 'Owner review draft' }, targetResource: 'mock:announcement', expectedImpact: 'Publish a draft', risks: 'Public visibility' };
const githubBody = 'Thank you. We will fix this edge case.';
const githubUrl = 'https://github.com/owner/repo/pull/42#discussion_r123';
async function githubDraftFixture() {
  const task = await createTask(db, { title: 'Prepare feedback reply', creator: 'owner', assigneeAgentId: 'data', status: 'awaiting_approval' });
  const [feedback] = await db.insert(schema.externalFeedback).values({
    provider: 'github', externalId: `comment-${randomUUID()}`, externalType: 'pull_request_review_comment',
    taskId: task.id, assigneeAgentId: 'data', authorLogin: 'reviewer', bodyExcerpt: 'Please fix this edge case.',
    sourceUrl: githubUrl, state: 'linked', provenance: 'untrusted',
  }).returning();
  const [artifact] = await db.insert(schema.artifacts).values({
    taskId: task.id, agentId: 'data', kind: 'github_feedback_response_draft', title: 'Reply', content: githubBody,
    sourceFeedbackId: feedback!.id, sourceUrl: githubUrl, sourceProvenance: 'untrusted',
  }).returning();
  const [run] = await db.insert(agentRuns).values({ taskId: task.id, agentId: 'data', status: 'succeeded', idempotencyKey: `github-proposal:${task.id}` }).returning();
  return { task, feedback: feedback!, artifact: artifact!, run: run! };
}
function githubAction(feedbackId: string, artifactId: string, body = githubBody, targetResource = 'github:owner/repo#42') {
  return { actionType: 'github_write', actionPayload: { feedbackId, draftArtifactId: artifactId, body },
    targetResource, expectedImpact: 'Post the saved reply to the linked pull request.', risks: 'The comment is public to repository participants.' };
}
async function stage(action: unknown = draft, agentId: 'robin' | 'doc' = 'robin', ageMs = 0) {
  const task = await createTask(db, { title: 'Stage agent proposal', creator: 'owner', assigneeAgentId: agentId, status: 'awaiting_approval' });
  const run = await db.insert(agentRuns).values({ taskId: task.id, agentId, status: 'succeeded', idempotencyKey: `proposal-test:${task.id}` }).returning();
  await db.insert(agentActionProposals).values({ runId: run[0]!.id, proposal: action,
    ...(ageMs ? { createdAt: new Date(Date.now() - ageMs) } : {}) });
  return { task, run: run[0]! };
}
beforeAll(async () => {
  await truncateMutableTables(db);
  const [data] = await db.select().from(schema.agents).where(eq(schema.agents.id, 'data'));
  if (!data) throw new Error('seeded data agent missing');
  originalDataConfig = data.config;
  const config = data.config as { allowedTools: string[]; dataScopes: string[] };
  await db.update(schema.agents).set({ config: {
    ...(data.config as object),
    allowedTools: [...new Set([...config.allowedTools, 'github.write'])],
    dataScopes: [...new Set([...config.dataScopes, 'github:write'])],
  } }).where(eq(schema.agents.id, 'data'));
});
afterAll(async () => {
  if (originalDataConfig) await db.update(schema.agents).set({ config: originalDataConfig as Record<string, unknown> })
    .where(eq(schema.agents.id, 'data'));
  await client.end();
});

describe('T042 API proposal intake', () => {
  it('derives the requester and task from the persisted run, creates one pending approval, and never grants or executes', async () => {
    const { task, run } = await stage({ ...draft, requestingAgentId: 'doc', taskId: 'forged' });
    // Forged identity/task fields are rejected by strict shared validation.
    expect(await intakeNextAgentProposal(db)).toBe('rejected');
    expect((await db.select().from(tasks).where(eq(tasks.id, task.id)))[0]?.status).toBe('blocked');
    expect((await db.select().from(agentActionProposals).where(eq(agentActionProposals.runId, run.id)))[0]?.status).toBe('rejected');
    expect(await db.select().from(approvalRequests)).toHaveLength(0);
    expect(await db.select().from(approvalGrants)).toHaveLength(0);
    expect(await db.select().from(outbox)).toHaveLength(0);
  });

  it('creates one agent-bound approval when concurrent and replayed intake races', async () => {
    const { task, run } = await stage();
    expect((await Promise.all([intakeNextAgentProposal(db), intakeNextAgentProposal(db)])).sort()).toEqual(['created', 'idle']);
    expect(await intakeNextAgentProposal(db)).toBe('idle');
    const requests = await db.select().from(approvalRequests).where(eq(approvalRequests.taskId, task.id));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ requestingActorType: 'agent', requestingAgentId: 'robin', taskId: task.id, status: 'pending', actionType: 'publish_content' });
    const inbox = (await db.select().from(agentActionProposals).where(eq(agentActionProposals.runId, run.id)))[0];
    expect(inbox).toMatchObject({ status: 'accepted', approvalRequestId: requests[0]!.id });
    expect(await db.select().from(approvalGrants).where(eq(approvalGrants.approvalRequestId, requests[0]!.id))).toHaveLength(0);
    expect(await db.select().from(outbox)).toHaveLength(0);
    expect((await db.select().from(tasks).where(eq(tasks.id, task.id)))[0]?.status).toBe('awaiting_approval');
  });

  it('refuses stale proposals and releases the waiting task to owner-visible blocked state', async () => {
    const { task, run } = await stage(draft, 'robin', 15 * 60_000);
    expect(await intakeNextAgentProposal(db)).toBe('rejected');
    expect((await db.select().from(tasks).where(eq(tasks.id, task.id)))[0]?.status).toBe('blocked');
    expect((await db.select().from(agentActionProposals).where(eq(agentActionProposals.runId, run.id)))[0]?.rejectionCode).toBe('proposal_expired');
    expect(await db.select().from(approvalRequests).where(eq(approvalRequests.taskId, task.id))).toHaveLength(0);
  });

  it('rejects a disabled acting specialist without making an approval request', async () => {
    const { task } = await stage();
    await db.update(schema.agents).set({ enabled: false }).where(eq(schema.agents.id, 'robin'));
    try {
      expect(await intakeNextAgentProposal(db)).toBe('rejected');
      expect((await db.select().from(tasks).where(eq(tasks.id, task.id)))[0]?.status).toBe('blocked');
      expect(await db.select().from(approvalRequests).where(eq(approvalRequests.taskId, task.id))).toHaveLength(0);
    } finally { await db.update(schema.agents).set({ enabled: true }).where(eq(schema.agents.id, 'robin')); }
  });

  it('recovers durable pending proposals when the API intake poller starts', async () => {
    const { task } = await stage();
    let notifications = 0;
    let failures = 0;
    const intake = startAgentProposalIntake(db, () => { notifications++; }, () => { failures++; });
    try {
      await vi.waitFor(async () => {
        expect((await db.select().from(approvalRequests).where(eq(approvalRequests.taskId, task.id)))).toHaveLength(1);
      });
    } finally { await intake.close(); }
    expect(notifications).toBe(1);
    expect(failures).toBe(0);
  });

  it('does not persist a proposal when approval/audit transaction fails', async () => {
    const { task, run } = await stage();
    await db.execute(sql`CREATE FUNCTION test_proposal_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action = 'approval.requested' THEN RAISE EXCEPTION 'fixture'; END IF; RETURN NEW; END $$`);
    await db.execute(sql`CREATE TRIGGER test_proposal_audit_failure BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION test_proposal_audit_failure()`);
    try { await expect(intakeNextAgentProposal(db)).rejects.toThrow(); }
    finally {
      await db.execute(sql`DROP TRIGGER test_proposal_audit_failure ON audit_events`);
      await db.execute(sql`DROP FUNCTION test_proposal_audit_failure()`);
    }
    expect((await db.select().from(agentActionProposals).where(eq(agentActionProposals.runId, run.id)))[0]?.status).toBe('pending');
    expect((await db.select().from(tasks).where(eq(tasks.id, task.id)))[0]?.status).toBe('awaiting_approval');
    expect(await db.select().from(approvalRequests).where(eq(approvalRequests.taskId, task.id))).toHaveLength(0);
    await db.update(agentActionProposals).set({ status: 'rejected', rejectionCode: 'fixture-cleanup' })
      .where(eq(agentActionProposals.runId, run.id));
  });

  it('binds GitHub approval to the exact stored response and linked pull request', async () => {
    const { task, feedback, artifact, run } = await githubDraftFixture();
    await db.insert(agentActionProposals).values({ runId: run.id, proposal: githubAction(feedback.id, artifact.id) });

    expect(await intakeNextAgentProposal(db)).toBe('created');
    expect(await db.select().from(approvalRequests).where(eq(approvalRequests.taskId, task.id))).toMatchObject([{
      actionType: 'github_write', targetResource: 'github:owner/repo#42',
      actionPayload: { feedbackId: feedback.id, draftArtifactId: artifact.id, body: githubBody }, status: 'pending',
    }]);
    expect(await db.select().from(approvalGrants)).toHaveLength(0);
    expect(await db.select().from(outbox)).toHaveLength(0);
  });

  it.each([
    ['changed body', (f: string, a: string) => githubAction(f, a, 'Different words')],
    ['changed target', (f: string, a: string) => githubAction(f, a, githubBody, 'github:other/repo#42')],
    ['unknown draft', (f: string) => githubAction(f, randomUUID())],
  ])('rejects GitHub proposals with %s', async (_name, makeAction) => {
    const { task, feedback, artifact, run } = await githubDraftFixture();
    await db.insert(agentActionProposals).values({ runId: run.id, proposal: makeAction(feedback.id, artifact.id) });

    expect(await intakeNextAgentProposal(db)).toBe('rejected');
    expect((await db.select().from(tasks).where(eq(tasks.id, task.id)))[0]?.status).toBe('blocked');
    expect(await db.select().from(approvalRequests).where(eq(approvalRequests.taskId, task.id))).toHaveLength(0);
    expect(await db.select().from(approvalGrants)).toHaveLength(0);
    expect(await db.select().from(outbox)).toHaveLength(0);
  });

  it.each(['another task', 'wrong artifact kind'] as const)('rejects a GitHub draft from %s', async (invalidDraft) => {
    const { task, feedback, artifact, run } = await githubDraftFixture();
    let draftArtifactId = artifact.id;
    let feedbackId = feedback.id;
    if (invalidDraft === 'another task') {
      const otherTask = await createTask(db, { title: 'Different task', creator: 'owner', assigneeAgentId: 'robin' });
      const [otherFeedback] = await db.insert(schema.externalFeedback).values({
        provider: 'github', externalId: `comment-${randomUUID()}`, externalType: 'pull_request_review_comment',
        taskId: otherTask.id, assigneeAgentId: 'robin', authorLogin: 'reviewer', bodyExcerpt: 'Another task source.',
        sourceUrl: githubUrl, state: 'linked', provenance: 'untrusted',
      }).returning();
      const [otherArtifact] = await db.insert(schema.artifacts).values({
        taskId: otherTask.id, agentId: 'robin', kind: 'github_feedback_response_draft', title: 'Other reply', content: githubBody,
        sourceFeedbackId: otherFeedback!.id, sourceUrl: githubUrl, sourceProvenance: 'untrusted',
      }).returning();
      draftArtifactId = otherArtifact!.id;
      feedbackId = otherFeedback!.id;
    } else {
      const [wrongKind] = await db.insert(schema.artifacts).values({
        taskId: task.id, agentId: 'robin', kind: 'commentary', title: 'Wrong kind', content: githubBody,
      }).returning();
      draftArtifactId = wrongKind!.id;
    }
    await db.insert(agentActionProposals).values({ runId: run.id, proposal: githubAction(feedbackId, draftArtifactId) });

    expect(await intakeNextAgentProposal(db)).toBe('rejected');
    expect((await db.select().from(tasks).where(eq(tasks.id, task.id)))[0]?.status).toBe('blocked');
    expect(await db.select().from(approvalRequests).where(eq(approvalRequests.taskId, task.id))).toHaveLength(0);
  });
});
