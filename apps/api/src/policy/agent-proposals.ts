/** Durable, idempotent intake from the restricted agent worker into API approvals. */
import { and, asc, eq } from 'drizzle-orm';
import { approvalRequestTtlMs, githubCommentActionPayloadSchema, preparedActionSchema } from '@flux88/agents';
import { schema, type Db } from '@flux88/db';
import { planTransition } from '@flux88/core/task-machine';
import { createApprovalRequest } from './approvals.js';

const { agentActionProposals, agentRuns, tasks, agents, auditEvents } = schema;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

function githubTarget(sourceUrl: string): string | null {
  try {
    const url = new URL(sourceUrl);
    const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(?:issues|pull)\/([1-9]\d*)$/.exec(url.pathname);
    if (url.origin !== 'https://github.com' || url.search || !match || match[1] === '.' || match[1] === '..' || match[2] === '.' || match[2] === '..') return null;
    return `github:${match[1]}/${match[2]}#${match[3]}`;
  } catch { return null; }
}

async function githubDraftMatches(tx: Tx, taskId: string, agentId: string, targetResource: string, rawPayload: unknown) {
  const parsed = githubCommentActionPayloadSchema.safeParse(rawPayload);
  if (!parsed.success) return false;
  const [artifact] = await tx.select().from(schema.artifacts).where(eq(schema.artifacts.id, parsed.data.draftArtifactId));
  const [feedback] = await tx.select().from(schema.externalFeedback).where(eq(schema.externalFeedback.id, parsed.data.feedbackId));
  return !!artifact && !!feedback && artifact.taskId === taskId && artifact.agentId === agentId &&
    artifact.kind === 'github_feedback_response_draft' && artifact.content === parsed.data.body &&
    artifact.sourceFeedbackId === feedback.id && artifact.sourceUrl === feedback.sourceUrl && artifact.sourceProvenance === 'untrusted' &&
    feedback.provider === 'github' && feedback.taskId === taskId && feedback.assigneeAgentId === agentId &&
    feedback.state === 'linked' && feedback.provenance === 'untrusted' && githubTarget(feedback.sourceUrl) === targetResource;
}

async function blockWaitingTask(tx: Tx, task: typeof tasks.$inferSelect, code: string) {
  const reason = `agent proposal refused: ${code}`;
  const transition = planTransition(task, 'blocked', { actorType: 'system', actorId: 'api', reason });
  if (!transition.ok) return false;
  const [updated] = await tx.update(tasks).set({ ...transition.patch, updatedAt: new Date() })
    .where(and(eq(tasks.id, task.id), eq(tasks.status, task.status))).returning({ id: tasks.id });
  if (!updated) return false;
  await tx.insert(auditEvents).values([
    { actorType: 'system', actorId: 'api', action: transition.audit.action, targetType: 'task', targetId: task.id, payload: transition.audit.payload },
    { actorType: 'system', actorId: 'api', action: 'task.proposal_rejected', targetType: 'task', targetId: task.id, payload: { taskId: task.id, code } },
  ]);
  return true;
}
export type ProposalIntakeResult = 'idle' | 'created' | 'rejected';

/** Create the immutable approval and mark its inbox row in one API transaction. */
export async function intakeNextAgentProposal(db: Db): Promise<ProposalIntakeResult> {
  return db.transaction(async (tx) => {
    const [item] = await tx.select().from(agentActionProposals).where(eq(agentActionProposals.status, 'pending'))
      .orderBy(asc(agentActionProposals.createdAt), asc(agentActionProposals.runId)).limit(1).for('update', { skipLocked: true });
    if (!item) return 'idle';
    const [run] = await tx.select().from(agentRuns).where(eq(agentRuns.id, item.runId));
    const [task] = run ? await tx.select().from(tasks).where(eq(tasks.id, run.taskId)).for('update') : [];
    const [agent] = run ? await tx.select().from(agents).where(eq(agents.id, run.agentId)) : [];
    const parsed = preparedActionSchema.safeParse(item.proposal);
    const proposal = parsed.success ? parsed.data : null;
    const expiresAt = new Date(item.createdAt.getTime() + approvalRequestTtlMs);
    const stale = expiresAt.getTime() - Date.now() < 60_000;
    const githubBindingValid = proposal?.actionType !== 'github_write' ||
      (!!run && !!task && !task.simulated && await githubDraftMatches(tx, task.id, run.agentId, proposal.targetResource, proposal.actionPayload));
    const valid = !!proposal && run?.status === 'succeeded' && task?.status === 'awaiting_approval' &&
      task.assigneeAgentId === run.agentId && agent?.enabled && !stale &&
      typeof proposal.actionType === 'string' && typeof proposal.actionPayload === 'object' && proposal.actionPayload !== null &&
      typeof proposal.targetResource === 'string' && typeof proposal.expectedImpact === 'string' && typeof proposal.risks === 'string' && githubBindingValid;
    if (!valid) {
      await tx.update(agentActionProposals).set({ status: 'rejected', rejectionCode: stale ? 'proposal_expired' : 'execution_context_changed', updatedAt: new Date() })
        .where(eq(agentActionProposals.runId, item.runId));
      if (task?.status === 'awaiting_approval') {
        await blockWaitingTask(tx, task, stale ? 'proposal_expired' : 'execution_context_changed');
      }
      return 'rejected';
    }
    const result = await createApprovalRequest(tx, { kind: 'agent', agentId: run.agentId }, {
      actionType: proposal.actionType!, actionPayload: proposal.actionPayload as Record<string, import('@flux88/agents').Json>,
      targetResource: proposal.targetResource!, expectedImpact: proposal.expectedImpact!, risks: proposal.risks!,
      taskId: run.taskId, expiresAt: expiresAt.toISOString(),
    });
    if (!result.ok) {
      await tx.update(agentActionProposals).set({ status: 'rejected', rejectionCode: result.code, updatedAt: new Date() })
        .where(eq(agentActionProposals.runId, item.runId));
      if (task.status === 'awaiting_approval') {
        await blockWaitingTask(tx, task, result.code);
      }
      return 'rejected';
    }
    await tx.update(agentActionProposals).set({ status: 'accepted', approvalRequestId: result.value.id, updatedAt: new Date() })
      .where(eq(agentActionProposals.runId, item.runId));
    return 'created';
  });
}

/** Poll on boot and then every second; PostgreSQL retains work across API restarts. */
export function startAgentProposalIntake(db: Db, publish: () => void, onError: () => void) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void>;
  const tick = async () => {
    try {
      for (let i = 0; i < 25 && !stopped; i++) {
        const result = await intakeNextAgentProposal(db);
        if (result === 'idle') break;
        if (result === 'created') publish();
      }
    } catch { onError(); }
    finally { if (!stopped) timer = setTimeout(() => { active = tick(); }, 1000); }
  };
  active = tick();
  return { async close() { stopped = true; if (timer) clearTimeout(timer); await active; } };
}
