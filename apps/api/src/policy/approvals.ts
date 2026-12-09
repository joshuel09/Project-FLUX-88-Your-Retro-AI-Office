/** T040: immutable requests, owner decisions, and transactional single-use capabilities. */
import { createHash } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, lte, sql } from 'drizzle-orm';
import { z } from 'zod';

import { agentConfigSchema, discordNotificationBatchSchema, githubCommentActionPayloadSchema, policyConfigSchema, proposalSchema, type Json } from '@flux88/agents';
export { proposalSchema, type ApprovalProposal } from '@flux88/agents';
import { AGENT_IDS, type AgentId } from '@flux88/core';
import { mockTargetStateHash, schema, type Db } from '@flux88/db';
import { containsSecretMaterial, detectSecretShaped } from '@flux88/memory';

import { DUMMY_HASH_PROMISE, verifyPassword } from '../auth/passwords.js';
import { evaluatePolicy } from './engine.js';

const { approvalRequests: requests, approvalGrants: grants, agents, outbox, auditEvents, owner, sessions, notifications } = schema;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type ApprovalRequest = typeof requests.$inferSelect;
export type ApprovalActor = { kind: 'owner' } | { kind: 'agent'; agentId: AgentId };
export type ApprovalCode = 'invalid_input' | 'not_found' | 'auth_failed' | 'conflict' | 'expired' |
  'already_consumed' | 'invalid_grant' | 'binding_mismatch' | 'permission_denied' | 'target_changed' | 'secret_rejected';
export type ApprovalResult<T> = { ok: true; value: T } | { ok: false; code: ApprovalCode };

export const DEFAULT_APPROVAL_TTL_MS = 15 * 60_000;
export const MAX_APPROVAL_TTL_MS = 24 * 60 * 60_000;
const MIN_TTL_MS = 60_000;
const PROOF_TTL_MS = 60_000;
const uuid = z.string().uuid();
const actorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('owner') }).strict(),
  z.object({ kind: z.literal('agent'), agentId: z.enum(AGENT_IDS) }).strict(),
]);
const bindingSchema = proposalSchema.pick({ actionType: true, actionPayload: true, targetResource: true })
  .extend({ requester: actorSchema }).strict();
export type ApprovalBinding = z.infer<typeof bindingSchema>;

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).filter((key) => (value as Record<string, unknown>)[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
export function stateHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}
export function approvalBinding(request: ApprovalRequest): ApprovalBinding {
  return {
    requester: request.requestingActorType === 'owner'
      ? { kind: 'owner' } : { kind: 'agent', agentId: request.requestingAgentId! as AgentId },
    actionType: request.actionType, targetResource: request.targetResource,
    actionPayload: request.actionPayload as Record<string, Json>,
  };
}

function githubTarget(sourceUrl: string): string | null {
  try {
    const url = new URL(sourceUrl);
    const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(?:issues|pull)\/([1-9]\d*)$/.exec(url.pathname);
    if (url.origin !== 'https://github.com' || url.search || !match || match[1] === '.' || match[1] === '..' || match[2] === '.' || match[2] === '..') return null;
    return `github:${match[1]}/${match[2]}#${match[3]}`;
  } catch { return null; }
}

export async function githubCommentDraftMatches(tx: Tx, taskId: string, agentId: string, targetResource: string, rawPayload: unknown) {
  const parsed = githubCommentActionPayloadSchema.safeParse(rawPayload);
  if (!parsed.success) return false;
  const [task] = await tx.select().from(schema.tasks).where(eq(schema.tasks.id, taskId));
  const [artifact] = await tx.select().from(schema.artifacts).where(eq(schema.artifacts.id, parsed.data.draftArtifactId));
  const [feedback] = await tx.select().from(schema.externalFeedback).where(eq(schema.externalFeedback.id, parsed.data.feedbackId));
  return !!task && task.status === 'awaiting_approval' && !task.simulated && task.assigneeAgentId === agentId &&
    !!artifact && !!feedback && artifact.taskId === taskId && artifact.agentId === agentId &&
    artifact.kind === 'github_feedback_response_draft' && artifact.content === parsed.data.body &&
    artifact.sourceFeedbackId === feedback.id && artifact.sourceUrl === feedback.sourceUrl && artifact.sourceProvenance === 'untrusted' &&
    feedback.provider === 'github' && feedback.taskId === taskId && feedback.assigneeAgentId === agentId &&
    feedback.state === 'linked' && feedback.provenance === 'untrusted' && githubTarget(feedback.sourceUrl) === targetResource;
}
async function audit(tx: Tx, action: string, id: string, actor: ApprovalActor | 'system', payload: Record<string, unknown> = {}) {
  await tx.insert(auditEvents).values({
    actorType: actor === 'system' ? 'system' : actor.kind,
    actorId: actor === 'system' ? 'approvals' : actor.kind === 'owner' ? 'owner' : actor.agentId,
    action, targetType: 'approval', targetId: id, payload,
  });
}
async function denied(tx: Tx, code: ApprovalCode, id = 'rejected'): Promise<{ ok: false; code: ApprovalCode }> {
  await audit(tx, 'approval.denied', id, 'system', { code });
  return { ok: false, code };
}

/** actor is server-derived (authenticated owner or actual worker agent), never model-supplied authority. */
export async function createApprovalRequest(db: Db | Tx, rawActor: ApprovalActor, raw: unknown): Promise<ApprovalResult<ApprovalRequest>> {
  const parsed = proposalSchema.safeParse(raw);
  const identity = actorSchema.safeParse(rawActor);
  if (!parsed.success || !identity.success) return db.transaction((tx) => denied(tx, 'invalid_input'));
  const input = parsed.data;
  const actor = identity.data;
  const expiry = new Date(input.expiresAt);
  const ttl = expiry.getTime() - Date.now();
  if (ttl < MIN_TTL_MS || ttl > MAX_APPROVAL_TTL_MS) return db.transaction((tx) => denied(tx, 'invalid_input'));
  if (containsSecretMaterial(input)) return db.transaction((tx) => denied(tx, 'secret_rejected'));
  const key = stateHash({ actor: identity.data, ...input, expiresAt: expiry.toISOString(), taskId: input.taskId ?? null, batchId: input.batchId ?? null });
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    if (actor.kind === 'agent') {
      const [agent] = await tx.select().from(agents).where(eq(agents.id, actor.agentId)).for('share');
      if (!agent?.enabled || !policyConfigSchema.safeParse(agent.config).success) return denied(tx, 'permission_denied');
      if (input.actionType === 'github_write') {
        const decision = evaluatePolicy(actor.agentId, { operation: 'github_write' }, {
          agentId: actor.agentId, enabled: agent.enabled, policy: agent.config,
        });
        if (decision.allowed || decision.code !== 'approval_required') return denied(tx, 'permission_denied');
      }
    }
    const [existing] = await tx.select().from(requests).where(eq(requests.dedupeKey, key));
    if (existing) return { ok: true, value: existing };
    if (input.actionType === 'github_write' && (actor.kind !== 'agent' || !input.taskId ||
      !await githubCommentDraftMatches(tx, input.taskId, actor.agentId, input.targetResource, input.actionPayload))) {
      return denied(tx, 'binding_mismatch');
    }
    if (expiry.getTime() - Date.now() < MIN_TTL_MS) return denied(tx, 'invalid_input');
    const targetAccounts = await tx.select({ config: schema.connectorAccounts.config }).from(schema.connectorAccounts);
    const targetStateHash = input.actionType === 'external_communication' && input.batchId
      ? stateHash({ targetResource: input.targetResource, actionPayload: input.actionPayload })
      : mockTargetStateHash(targetAccounts, input.targetResource);
    const [request] = await tx.insert(requests).values({
      requestingActorType: actor.kind, requestingAgentId: actor.kind === 'agent' ? actor.agentId : null,
      actionType: input.actionType, actionPayload: input.actionPayload, targetResource: input.targetResource, targetStateHash,
      expectedImpact: input.expectedImpact, risks: input.risks, expiresAt: expiry,
      taskId: input.taskId ?? null, batchId: input.batchId ?? null, dedupeKey: key,
    }).returning();
    if (!request) throw new Error('approval insert returned no row');
    await audit(tx, 'approval.requested', request.id, actor, { actionType: request.actionType });
    return { ok: true, value: request };
  });
}

const proofBrand: unique symbol = Symbol('owner-authorization');
export type OwnerAuthorization = { readonly [proofBrand]: true };
type OwnerProof =
  | { kind: 'session'; sessionId: string; passwordHash: string; expiresAt: number }
  | { kind: 'discord'; userId: string; configuredOwnerId: string; interactionId: string; approvalRequestId: string; decision: 'approve' | 'reject'; expiresAt: number };
const proofs = new WeakMap<OwnerAuthorization, OwnerProof>();

/** Fresh password verification plus current session, with serialized lockout accounting. */
export async function reauthenticateOwner(db: Db, sessionId: string, password: string): Promise<ApprovalResult<OwnerAuthorization>> {
  if (!z.string().min(1).max(256).safeParse(password).success || !sessionId) return { ok: false, code: 'auth_failed' };
  return db.transaction(async (tx) => {
    const [session] = await tx.select().from(sessions).where(eq(sessions.id, sessionId)).for('share');
    const [account] = await tx.select().from(owner).where(eq(owner.id, 1)).for('update');
    const now = Date.now();
    if (!session || session.expiresAt.getTime() <= now || !account || (account.lockedUntil?.getTime() ?? 0) > now) {
      await verifyPassword(await DUMMY_HASH_PROMISE, password);
      await audit(tx, 'approval.reauth_failed', 'owner', 'system');
      return { ok: false, code: 'auth_failed' };
    }
    if (!await verifyPassword(account.passwordHash, password)) {
      const failures = account.failedAttempts + 1;
      await tx.update(owner).set({ failedAttempts: failures,
        lockedUntil: failures >= 5 ? new Date(now + 15 * 60_000) : account.lockedUntil,
      }).where(eq(owner.id, 1));
      await audit(tx, 'approval.reauth_failed', 'owner', 'system');
      return { ok: false, code: 'auth_failed' };
    }
    await tx.update(owner).set({ failedAttempts: 0, lockedUntil: null }).where(eq(owner.id, 1));
    const proof: OwnerAuthorization = Object.freeze({ [proofBrand]: true as const });
    proofs.set(proof, { kind: 'session', sessionId, passwordHash: account.passwordHash, expiresAt: Math.min(now + PROOF_TTL_MS, session.expiresAt.getTime()) });
    return { ok: true, value: proof };
  });
}

/** Discord signature and configured owner checks are performed by the interaction route before this proof is issued. */
export async function reauthenticateDiscordOwner(
  db: Db, userId: string, configuredOwnerId: string, interactionId: string,
  approvalRequestId: string, decision: 'approve' | 'reject',
): Promise<ApprovalResult<OwnerAuthorization>> {
  if (!/^\d{17,20}$/.test(userId) || !/^\d{17,20}$/.test(configuredOwnerId) || userId !== configuredOwnerId ||
      !/^\d{17,20}$/.test(interactionId) || !uuid.safeParse(approvalRequestId).success || !['approve', 'reject'].includes(decision)) {
    return db.transaction(async (tx) => {
      await audit(tx, 'approval.reauth_failed', 'owner', 'system', { method: 'discord' });
      return { ok: false, code: 'auth_failed' };
    });
  }
  const proof: OwnerAuthorization = Object.freeze({ [proofBrand]: true as const });
  proofs.set(proof, { kind: 'discord', userId, configuredOwnerId, interactionId, approvalRequestId, decision, expiresAt: Date.now() + PROOF_TTL_MS });
  return { ok: true, value: proof };
}

const grantBrand: unique symbol = Symbol('approval-grant');
export type ApprovalGrant = { readonly id: string; readonly approvalRequestId: string; readonly [grantBrand]: true };
const capabilities = new WeakSet<object>();
function capability(id: string, approvalRequestId: string): ApprovalGrant {
  const grant = Object.freeze({ id, approvalRequestId, [grantBrand]: true as const });
  capabilities.add(grant);
  return grant;
}

async function expirePending(tx: Tx, request: ApprovalRequest) {
  if (request.status !== 'pending' || request.expiresAt.getTime() > Date.now()) return false;
  await tx.update(requests).set({ status: 'expired', decidedBy: 'expiry', decidedAt: new Date(Date.now()) }).where(eq(requests.id, request.id));
  if (request.batchId && request.actionType === 'external_communication') {
    await tx.update(notifications).set({ deliveryStatus: null }).where(eq(notifications.approvalRequestId, request.id));
  }
  await audit(tx, 'approval.expired', request.id, 'system');
  return true;
}

export async function decideApproval(db: Db, authorization: OwnerAuthorization, id: string, decision: 'approve' | 'reject', reason = '', interactionId?: string):
  Promise<ApprovalResult<{ request: ApprovalRequest; grant: ApprovalGrant | null; grants: ApprovalGrant[] }>> {
  const proof = proofs.get(authorization);
  proofs.delete(authorization); // A verification authorizes one decision attempt, including concurrent attempts.
  if (!proof || proof.expiresAt <= Date.now()) return db.transaction((tx) => denied(tx, 'auth_failed'));
  if (!uuid.safeParse(id).success || !['approve', 'reject'].includes(decision) || (decision === 'reject' && !reason.trim()) || reason.length > 1000 || detectSecretShaped(reason)) {
    return db.transaction((tx) => denied(tx, 'invalid_input'));
  }
  return db.transaction(async (tx) => {
    let sessionExpiresAt: number | null = null;
    if (proof.kind === 'session') {
      const [session] = await tx.select().from(sessions).where(eq(sessions.id, proof.sessionId)).for('share');
      const [account] = await tx.select().from(owner).where(eq(owner.id, 1)).for('share');
      if (!session || session.expiresAt.getTime() <= Date.now() || !account || account.passwordHash !== proof.passwordHash ||
        (account.lockedUntil?.getTime() ?? 0) > Date.now() || proof.expiresAt <= Date.now()) return denied(tx, 'auth_failed');
      sessionExpiresAt = session.expiresAt.getTime();
    } else if (proof.userId !== proof.configuredOwnerId || proof.interactionId !== interactionId ||
      proof.approvalRequestId !== id || proof.decision !== decision || proof.expiresAt <= Date.now()) {
      return denied(tx, 'auth_failed');
    }
    const [request] = await tx.select().from(requests).where(eq(requests.id, id)).for('update');
    if (!request) return denied(tx, 'not_found');
    if (proof.expiresAt <= Date.now() || (sessionExpiresAt !== null && sessionExpiresAt <= Date.now())) return denied(tx, 'auth_failed', id);
    if (await expirePending(tx, request) || request.expiresAt.getTime() <= Date.now()) return denied(tx, 'expired', id);
    if (request.status !== 'pending') {
      if (decision === 'approve' && request.status === 'approved') {
        const existingGrants = await tx.select().from(grants).where(eq(grants.approvalRequestId, id));
        if (existingGrants.length) {
          const capabilities = existingGrants.map((grant) => capability(grant.id, id));
          return { ok: true, value: { request, grant: capabilities[0]!, grants: capabilities } };
        }
      }
      if (decision === 'reject' && request.status === 'rejected') return { ok: true, value: { request, grant: null, grants: [] } };
      return denied(tx, 'conflict', id);
    }
    const batch = decision === 'approve' && request.actionType === 'external_communication' && request.batchId
      ? discordNotificationBatchSchema.safeParse(request.actionPayload) : null;
    if (decision === 'approve' && request.batchId && (request.requestingActorType !== 'owner' ||
        request.actionType !== 'external_communication' || !batch?.success ||
        request.targetResource !== `discord:${batch.data.guildId}:${batch.data.channelId}`)) {
      return denied(tx, 'invalid_input', id);
    }
    const [updated] = await tx.update(requests).set({ status: decision === 'approve' ? 'approved' : 'rejected',
      decidedBy: 'owner', decidedAt: new Date(Date.now()), decisionReason: reason,
    }).where(eq(requests.id, id)).returning();
    if (!updated) throw new Error('approval decision returned no row');
    if (decision === 'reject' && request.batchId && request.actionType === 'external_communication') {
      await tx.update(notifications).set({ deliveryStatus: null }).where(eq(notifications.approvalRequestId, request.id));
    }
    let mintedCapabilities: ApprovalGrant[] = [];
    if (decision === 'approve') {
      const inserted = await tx.insert(grants).values(batch?.success
        ? batch.data.messages.map((message) => ({ approvalRequestId: id, batchMessageId: message.notificationId }))
        : [{ approvalRequestId: id }]).returning();
      if (!inserted.length) throw new Error('grant insert returned no rows');
      mintedCapabilities = inserted.map((grant) => capability(grant.id, id));
    }
    await audit(tx, decision === 'approve' ? 'approval.approved' : 'approval.rejected', id, { kind: 'owner' },
      proof.kind === 'discord' ? { method: 'discord' } : {});
    return { ok: true, value: { request: updated, grant: mintedCapabilities[0] ?? null, grants: mintedCapabilities } };
  });
}

/** Server-only rehydration after restart; possession of a JSON-shaped object is not a capability. */
export async function loadApprovalGrant(db: Db, id: string): Promise<ApprovalResult<ApprovalGrant>> {
  if (!uuid.safeParse(id).success) return db.transaction((tx) => denied(tx, 'invalid_grant'));
  const [grant] = await db.select().from(grants).where(eq(grants.id, id));
  return grant ? { ok: true, value: capability(grant.id, grant.approvalRequestId) } : db.transaction((tx) => denied(tx, 'invalid_grant'));
}

export const agentConfigPatchSchema = policyConfigSchema.partial().merge(z.object({
  displayName: z.string().min(1).max(60).optional(), personality: z.string().min(1).max(500).optional(),
  roleSummary: z.string().min(1).max(500).optional(), enabled: z.boolean().optional(),
})).strict().refine((v) => Object.keys(v).length > 0);
function agentSnapshot(agent: typeof agents.$inferSelect) {
  return { id: agent.id, config: agent.config, enabled: agent.enabled, displayName: agent.displayName,
    personality: agent.personality, roleSummary: agent.roleSummary, updatedAt: agent.updatedAt.toISOString() };
}
export async function prepareAgentConfigChange(db: Db, id: AgentId, raw: unknown): Promise<ApprovalResult<ApprovalRequest>> {
  const patch = agentConfigPatchSchema.safeParse(raw);
  if (!patch.success) return { ok: false, code: 'invalid_input' };
  const [agent] = await db.select().from(agents).where(eq(agents.id, id));
  if (!agent) return { ok: false, code: 'not_found' };
  const { enabled: _enabled, ...configPatch } = patch.data;
  if (!agentConfigSchema.safeParse({ ...(agent.config as object), ...configPatch }).success) return { ok: false, code: 'invalid_input' };
  const actionPayload = { patch: patch.data, baseStateHash: stateHash(agentSnapshot(agent)) };
  const targetResource = `agent:${id}`;
  return db.transaction(async (tx) => {
    const key = stateHash({ targetResource, actionPayload });
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    const [existing] = await tx.select().from(requests).where(and(
      eq(requests.requestingActorType, 'owner'), eq(requests.actionType, 'agent_config_change'),
      eq(requests.targetResource, targetResource), eq(requests.actionPayload, actionPayload),
      eq(requests.status, 'pending'), gt(requests.expiresAt, new Date(Date.now())),
    ));
    if (existing) return { ok: true, value: existing };
    return createApprovalRequest(tx, { kind: 'owner' }, {
      actionType: 'agent_config_change', targetResource, actionPayload,
      expectedImpact: 'Change the selected agent configuration and its effective permissions.',
      risks: 'Permission, execution budget, or enabled-state changes affect the agent security boundary.',
      expiresAt: new Date(Date.now() + DEFAULT_APPROVAL_TTL_MS).toISOString(),
    });
  });
}

/** Exact binding plus current permissions, expiry, and consumed-state are rechecked under locks. */
export async function consumeApprovalGrant(
  db: Db, grant: ApprovalGrant, expected: ApprovalBinding, runId?: string,
  options: { githubConnector?: 'mock' | 'github' } = {},
):
  Promise<ApprovalResult<{ outboxId: string; agent: typeof agents.$inferSelect | null }>> {
  const binding = bindingSchema.safeParse(expected);
  if (!capabilities.has(grant) || !binding.success || (runId !== undefined && !uuid.safeParse(runId).success)) {
    return db.transaction((tx) => denied(tx, 'invalid_grant'));
  }
  return db.transaction(async (tx) => {
    const [request] = await tx.select().from(requests).where(eq(requests.id, grant.approvalRequestId)).for('update');
    const [persisted] = await tx.select().from(grants).where(eq(grants.id, grant.id)).for('update');
    if (!request || !persisted || persisted.approvalRequestId !== request.id) return denied(tx, 'invalid_grant');
    if (request.actionType === 'external_communication' && request.batchId) return denied(tx, 'invalid_input', request.id);
    if (persisted.consumedAt) return denied(tx, 'already_consumed', request.id);
    if (await expirePending(tx, request) || request.expiresAt.getTime() <= Date.now()) return denied(tx, 'expired', request.id);
    if (request.status !== 'approved') return denied(tx, 'permission_denied', request.id);
    if (canonicalJson(approvalBinding(request)) !== canonicalJson(binding.data)) return denied(tx, 'binding_mismatch', request.id);
    if (request.requestingActorType === 'agent') {
      const id = request.requestingAgentId! as AgentId;
      const [agent] = await tx.select().from(agents).where(eq(agents.id, id)).for('share');
      const decision = evaluatePolicy(id, { operation: request.actionType }, agent ? { agentId: id, enabled: agent.enabled, policy: agent.config } : null);
      if (decision.allowed || decision.code !== 'approval_required') return denied(tx, 'permission_denied', request.id);
    }
    let requesterPolicyHash: string | null = null;
    if (request.requestingActorType === 'agent') {
      const [requester] = await tx.select().from(agents).where(eq(agents.id, request.requestingAgentId! as AgentId));
      if (!requester?.enabled) return denied(tx, 'permission_denied', request.id);
      requesterPolicyHash = stateHash({ enabled: requester.enabled, policy: policyConfigSchema.parse(requester.config) });
    }
    let updatedAgent: typeof agents.$inferSelect | null = null;
    if (request.actionType === 'agent_config_change') {
      const target = z.enum(AGENT_IDS).safeParse(request.targetResource.replace(/^agent:/, ''));
      const payload = z.object({ patch: agentConfigPatchSchema, baseStateHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict().safeParse(request.actionPayload);
      if (!target.success || request.targetResource !== `agent:${target.data}` || !payload.success) return denied(tx, 'invalid_input', request.id);
      const [current] = await tx.select().from(agents).where(eq(agents.id, target.data)).for('update');
      if (!current || stateHash(agentSnapshot(current)) !== payload.data.baseStateHash) return denied(tx, 'target_changed', request.id);
      if (request.expiresAt.getTime() <= Date.now()) return denied(tx, 'expired', request.id);
      const { enabled, ...patch } = payload.data.patch;
      const config = agentConfigSchema.safeParse({ ...(current.config as object), displayName: current.displayName,
        personality: current.personality, roleSummary: current.roleSummary, ...patch });
      if (!config.success) return denied(tx, 'invalid_input', request.id);
      const [updated] = await tx.update(agents).set({ config: config.data, enabled: enabled ?? current.enabled,
        displayName: payload.data.patch.displayName ?? current.displayName,
        personality: payload.data.patch.personality ?? current.personality,
        roleSummary: payload.data.patch.roleSummary ?? current.roleSummary, updatedAt: new Date(Date.now()),
      }).where(eq(agents.id, current.id)).returning();
      if (!updated) throw new Error('agent update returned no row');
      updatedAgent = updated;
      await tx.insert(schema.budgets).values({ agentId: current.id, ...config.data.budgets })
        .onConflictDoUpdate({ target: schema.budgets.agentId, set: { ...config.data.budgets, updatedAt: new Date(Date.now()) } });
    }
    if (!updatedAgent && request.expiresAt.getTime() <= Date.now()) return denied(tx, 'expired', request.id);
    // Consume and enqueue together; neither survives if outbox/audit/config persistence fails.
    await tx.update(grants).set({ consumedAt: new Date(Date.now()), consumedByRunId: runId ?? null }).where(eq(grants.id, grant.id));
    const [delivery] = await tx.insert(outbox).values({
      connector: request.actionType === 'github_write' ? options.githubConnector ?? 'mock' : 'mock',
      operation: request.actionType, grantId: grant.id,
      payload: { approvalRequestId: request.id, ...approvalBinding(request), expiresAt: request.expiresAt.toISOString(),
        requesterPolicyHash, targetStateHash: request.targetStateHash },
      idempotencyKey: `approval:${request.id}`, status: updatedAgent ? 'dispatched' : 'pending',
    }).returning();
    if (!delivery) throw new Error('outbox insert returned no row');
    await audit(tx, 'approval.consumed', request.id, approvalBinding(request).requester, { grantId: grant.id, outboxId: delivery.id });
    if (updatedAgent) await audit(tx, 'agent.config_changed', request.id, approvalBinding(request).requester, { agentId: updatedAgent.id });
    return { ok: true, value: { outboxId: delivery.id, agent: updatedAgent } };
  });
}

/** Atomically consumes one distinct grant per exact notification and enqueues those messages. */
export async function queueApprovedDiscordNotificationBatch(db: Db, requestId: string): Promise<ApprovalResult<{ outboxIds: string[] }>> {
  if (!uuid.safeParse(requestId).success) return { ok: false, code: 'invalid_input' };
  return db.transaction(async (tx) => {
    const [request] = await tx.select().from(requests).where(eq(requests.id, requestId)).for('update');
    const batch = request ? discordNotificationBatchSchema.safeParse(request.actionPayload) : null;
    if (!request || request.status !== 'approved' || request.requestingActorType !== 'owner' ||
        request.actionType !== 'external_communication' || !request.batchId || !batch?.success ||
        request.targetResource !== `discord:${batch.data.guildId}:${batch.data.channelId}`) {
      return denied(tx, 'invalid_input', requestId);
    }
    if (request.expiresAt.getTime() <= Date.now()) return denied(tx, 'expired', requestId);
    const ids = batch.data.messages.map((message) => message.notificationId);
    const batchGrants = await tx.select().from(grants).where(eq(grants.approvalRequestId, requestId)).for('update');
    if (batchGrants.length !== batch.data.messages.length || batchGrants.some((grant) => !ids.includes(grant.batchMessageId ?? ''))) {
      return denied(tx, 'invalid_grant', requestId);
    }
    if (batchGrants.every((grant) => grant.consumedAt !== null)) {
      const existing = await tx.select({ id: outbox.id }).from(outbox).where(inArray(outbox.grantId, batchGrants.map((grant) => grant.id)));
      return existing.length === batch.data.messages.length
        ? { ok: true, value: { outboxIds: existing.map((row) => row.id) } }
        : denied(tx, 'already_consumed', requestId);
    }
    if (batchGrants.some((grant) => grant.consumedAt !== null)) return denied(tx, 'already_consumed', requestId);
    const batchNotifications = await tx.select().from(notifications).where(inArray(notifications.id, ids)).for('update');
    if (batchNotifications.length !== batch.data.messages.length || batchNotifications.some((notification) => {
      const message = batch.data.messages.find((candidate) => candidate.notificationId === notification.id);
      return !message || notification.channel !== 'discord' || notification.taskId !== message.taskId || notification.body !== message.body ||
        notification.approvalRequestId !== request.id || notification.approvalBatchId !== request.batchId ||
        notification.approvalExpiresAt?.getTime() !== request.expiresAt.getTime() || notification.deliveryStatus !== 'pending';
    })) return denied(tx, 'binding_mismatch', requestId);
    const grantByMessage = new Map(batchGrants.map((grant) => [grant.batchMessageId!, grant]));
    const createdIds: string[] = [];
    for (const message of batch.data.messages) {
      const grant = grantByMessage.get(message.notificationId);
      if (!grant) return denied(tx, 'invalid_grant', requestId);
      await tx.update(grants).set({ consumedAt: new Date(Date.now()) }).where(eq(grants.id, grant.id));
      const [delivery] = await tx.insert(outbox).values({
        connector: 'discord', operation: request.actionType, grantId: grant.id,
        payload: { approvalRequestId: request.id, requester: { kind: 'owner' }, actionType: request.actionType,
          targetResource: request.targetResource, actionPayload: request.actionPayload,
          expiresAt: request.expiresAt.toISOString(), requesterPolicyHash: null,
          targetStateHash: request.targetStateHash, batchMessageId: message.notificationId, message },
        idempotencyKey: `approval:${request.id}:message:${message.notificationId}`,
      }).returning({ id: outbox.id });
      if (!delivery) throw new Error('Discord outbox insert returned no row');
      createdIds.push(delivery.id);
    }
    await audit(tx, 'approval.batch_consumed', request.id, { kind: 'owner' }, { outboxCount: createdIds.length });
    return { ok: true, value: { outboxIds: createdIds } };
  });
}

export async function listApprovals(db: Db, status?: ApprovalRequest['status']) {
  await db.transaction(async (tx) => {
    const pending = await tx.select().from(requests).where(and(eq(requests.status, 'pending'), lte(requests.expiresAt, new Date(Date.now()))))
      .orderBy(asc(requests.id)).for('update');
    for (const request of pending) await expirePending(tx, request);
  });
  return db.select().from(requests).where(status ? eq(requests.status, status) : undefined).orderBy(desc(requests.createdAt)).limit(100);
}
export async function getApproval(db: Db, id: string) {
  if (!uuid.safeParse(id).success) return null;
  return db.transaction(async (tx) => {
    const [request] = await tx.select().from(requests).where(eq(requests.id, id)).for('update');
    if (!request) return null;
    if (await expirePending(tx, request)) {
      const [expired] = await tx.select().from(requests).where(eq(requests.id, id));
      return expired ?? null;
    }
    return request;
  });
}
