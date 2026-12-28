import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
} from 'drizzle-orm/pg-core';
import { isNotNull, isNull, sql } from 'drizzle-orm';

import { AGENT_IDS, CRITICAL_ACTION_CATEGORIES, DEPARTMENTS, OFFICE_AREAS, TASK_STATUSES } from '@flux88/core';

export interface ArtifactMemoryProvenance {
  trustStatus: 'untrusted';
  sources: Array<{
    id: string;
    title: string;
    sourceAttribution: string;
    verificationStatus: 'untrusted';
  }>;
}

export interface ArtifactFeedbackProvenance {
  id: string;
  authorLogin: string | null;
  sourceUrl: string | null;
  trustStatus: 'untrusted';
}

export const taskStatusEnum = pgEnum('task_status', TASK_STATUSES);
export const agentIdEnum = pgEnum('agent_id', AGENT_IDS);
export const departmentEnum = pgEnum('department', DEPARTMENTS);
export const officeAreaEnum = pgEnum('office_area', OFFICE_AREAS);

export const agentStatusEnum = pgEnum('agent_status', ['idle', 'running', 'blocked']);
export const taskOriginEnum = pgEnum('task_origin', ['local', 'github', 'trello']);
export const providerEnum = pgEnum('llm_provider', ['claude', 'mock']);
export const runStatusEnum = pgEnum('run_status', ['queued', 'running', 'succeeded', 'failed', 'halted_budget']);
export const approvalStatusEnum = pgEnum('approval_status', ['pending', 'approved', 'rejected', 'expired']);
export const approvalActionEnum = pgEnum('approval_action', CRITICAL_ACTION_CATEGORIES);
export const memoryScopeEnum = pgEnum('memory_scope', ['shared', 'project', 'private']);
export const verificationStatusEnum = pgEnum('verification_status', ['verified', 'proposed', 'untrusted']);
export const actorTypeEnum = pgEnum('actor_type', ['owner', 'agent', 'system', 'connector']);
export const connectorProviderEnum = pgEnum('connector_provider', ['github', 'discord', 'trello', 'mock']);
export const connectorModeEnum = pgEnum('connector_mode', ['read_only', 'write_enabled']);
export const notificationChannelEnum = pgEnum('notification_channel', ['dashboard', 'discord']);
export const externalFeedbackStateEnum = pgEnum('external_feedback_state', ['pending', 'linked', 'resolved', 'ignored']);
export const discordInteractionStateEnum = pgEnum('discord_interaction_state', ['received', 'processing', 'completed', 'failed']);
export const notificationDeliveryStatusEnum = pgEnum('notification_delivery_status', ['pending', 'attempting', 'sent', 'failed']);
export const outboxStatusEnum = pgEnum('outbox_status', ['pending', 'dispatched', 'failed', 'halted_revalidation']);

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();

/** Fixed roster of 18 agents — seeded, never created/deleted at runtime (FR-001). */
export const agents = pgTable('agents', {
  id: agentIdEnum('id').primaryKey(),
  displayName: text('display_name').notNull(),
  department: departmentEnum('department').notNull(),
  officeArea: officeAreaEnum('office_area').notNull(),
  roleSummary: text('role_summary').notNull(),
  personality: text('personality').notNull(),
  /** Full AgentConfig (zod-validated in @flux88/agents). Personality never affects policy. */
  config: jsonb('config').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  status: agentStatusEnum('status').notNull().default('idle'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Hash-only bearer credentials for bounded agent API access (FR-072). */
export const agentServiceCredentials = pgTable('agent_service_credentials', {
  id: uuid('id').primaryKey().defaultRandom(),
  agentId: agentIdEnum('agent_id').notNull().references(() => agents.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull(),
  createdAt: createdAt(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
}, (t) => [
  uniqueIndex('agent_service_credentials_hash_idx').on(t.tokenHash),
  uniqueIndex('agent_service_credentials_active_agent_idx').on(t.agentId).where(isNull(t.revokedAt)),
  index('agent_service_credentials_agent_idx').on(t.agentId),
]);

export const tasks = pgTable(
  'tasks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    status: taskStatusEnum('status').notNull().default('backlog'),
    creator: text('creator').notNull(), // 'owner' | agent id | connector name
    assigneeAgentId: agentIdEnum('assignee_agent_id'),
    parentTaskId: uuid('parent_task_id'),
    priority: integer('priority').notNull().default(3),
    deadline: timestamp('deadline', { withTimezone: true }),
    retryCount: integer('retry_count').notNull().default(0),
    retryLimit: integer('retry_limit').notNull().default(2),
    delegationDepth: integer('delegation_depth').notNull().default(0),
    origin: taskOriginEnum('origin').notNull().default('local'),
    originRef: text('origin_ref'),
    simulated: boolean('simulated').notNull().default(false),
    blockedReason: text('blocked_reason'),
    tokensUsed: integer('tokens_used').notNull().default(0),
    costCents: integer('cost_cents').notNull().default(0),
    execMs: integer('exec_ms').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('tasks_status_idx').on(t.status), index('tasks_assignee_idx').on(t.assigneeAgentId)],
);

export const taskDependencies = pgTable(
  'task_dependencies',
  {
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    dependsOnTaskId: uuid('depends_on_task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.dependsOnTaskId] })],
);

/** Immutable record of work transfer between agents (FR-004). */
export const handoffs = pgTable('handoffs', {
  id: uuid('id').primaryKey().defaultRandom(),
  taskId: uuid('task_id')
    .notNull()
    .references(() => tasks.id, { onDelete: 'cascade' }),
  fromAgentId: agentIdEnum('from_agent_id'),
  toAgentId: agentIdEnum('to_agent_id').notNull(),
  reason: text('reason').notNull(),
  payloadRef: text('payload_ref'),
  createdAt: createdAt(),
});

export const agentRuns = pgTable(
  'agent_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    agentId: agentIdEnum('agent_id').notNull(),
    provider: providerEnum('provider').notNull().default('mock'),
    model: text('model'),
    status: runStatusEnum('status').notNull().default('queued'),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    costCents: integer('cost_cents').notNull().default(0),
    durationMs: integer('duration_ms').notNull().default(0),
    idempotencyKey: text('idempotency_key').notNull(),
    error: text('error'),
    simulated: boolean('simulated').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('agent_runs_idempotency_idx').on(t.idempotencyKey)],
);

/** Application write paths append artifacts; worker role has no update/delete/truncate grant. */
export const artifacts = pgTable('artifacts', {
  id: uuid('id').primaryKey().defaultRandom(),
  taskId: uuid('task_id')
    .notNull()
    .references(() => tasks.id, { onDelete: 'cascade' }),
  sourceFeedbackId: uuid('source_feedback_id').references(() => externalFeedback.id, { onDelete: 'restrict' }),
  sourceUrl: text('source_url'),
  sourceProvenance: text('source_provenance'),
  memoryProvenance: jsonb('memory_provenance').$type<ArtifactMemoryProvenance>(),
  idempotencyKey: text('idempotency_key'),
  agentId: agentIdEnum('agent_id'),
  kind: text('kind').notNull(),
  title: text('title').notNull(),
  content: text('content').notNull(),
  simulated: boolean('simulated').notNull().default(false),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex('artifacts_idempotency_idx').on(t.idempotencyKey).where(isNotNull(t.idempotencyKey)),
  uniqueIndex('artifacts_feedback_kind_unique_idx').on(t.sourceFeedbackId, t.kind),
  check('artifacts_feedback_source_check', sql`(
    ${t.kind} IN ('github_feedback_response_draft', 'github_feedback_follow_up_task_draft', 'github_feedback_patch_draft')
    AND ${t.sourceFeedbackId} IS NOT NULL AND ${t.sourceUrl} IS NOT NULL AND ${t.sourceProvenance} = 'untrusted'
  ) OR (
    ${t.kind} NOT IN ('github_feedback_response_draft', 'github_feedback_follow_up_task_draft', 'github_feedback_patch_draft')
    AND ${t.sourceFeedbackId} IS NULL AND ${t.sourceUrl} IS NULL AND ${t.sourceProvenance} IS NULL
  )`),
  check('artifacts_memory_provenance_check', sql`${t.memoryProvenance} IS NULL OR (
    ${t.kind} = 'text'
    AND jsonb_typeof(${t.memoryProvenance}) = 'object'
    AND ${t.memoryProvenance}->>'trustStatus' = 'untrusted'
    AND CASE
      WHEN jsonb_typeof(${t.memoryProvenance}->'sources') = 'array'
      THEN jsonb_array_length(${t.memoryProvenance}->'sources') BETWEEN 1 AND 5
      ELSE false
    END
  )`),
]);

/** Immutable after creation (FR-032); decision fields written once. */
export const approvalRequests = pgTable('approval_requests', {
  id: uuid('id').primaryKey().defaultRandom(),
  requestingActorType: actorTypeEnum('requesting_actor_type').notNull().default('agent'),
  requestingAgentId: agentIdEnum('requesting_agent_id'),
  taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'set null' }),
  actionType: approvalActionEnum('action_type').notNull(),
  actionPayload: jsonb('action_payload').notNull(),
  targetResource: text('target_resource').notNull(),
  /** Hash of the mock connector's target state captured when the request is created. */
  targetStateHash: text('target_state_hash'),
  expectedImpact: text('expected_impact').notNull(),
  risks: text('risks').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  status: approvalStatusEnum('status').notNull().default('pending'),
  decisionReason: text('decision_reason').notNull().default(''),
  decidedBy: text('decided_by'),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  batchId: uuid('batch_id'),
  dedupeKey: text('dedupe_key').notNull(),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex('approval_requests_dedupe_idx').on(t.dedupeKey),
  uniqueIndex('approval_requests_id_batch_expiry_idx').on(t.id, t.batchId, t.expiresAt),
  check('approval_request_actor_check', sql`(${t.requestingActorType} = 'owner' AND ${t.requestingAgentId} IS NULL) OR (${t.requestingActorType} = 'agent' AND ${t.requestingAgentId} IS NOT NULL)`),
]);

/** Single-use capability minted on approval (FR-033). */
export const approvalGrants = pgTable(
  'approval_grants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    approvalRequestId: uuid('approval_request_id')
      .notNull()
      .references(() => approvalRequests.id),
    /** Discord batches mint one independent capability for each exact message. */
    batchMessageId: uuid('batch_message_id'),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    consumedByRunId: uuid('consumed_by_run_id'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('approval_grants_request_idx').on(t.approvalRequestId).where(isNull(t.batchMessageId)),
    uniqueIndex('approval_grants_batch_message_idx').on(t.approvalRequestId, t.batchMessageId).where(isNotNull(t.batchMessageId)),
  ],
);

export const memoryEntries = pgTable(
  'memory_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    scope: memoryScopeEnum('scope').notNull().default('shared'),
    projectId: text('project_id'),
    category: text('category').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    sourceAttribution: text('source_attribution').notNull(),
    confidence: real('confidence').notNull().default(0.5),
    verificationStatus: verificationStatusEnum('verification_status').notNull().default('proposed'),
    author: text('author').notNull(), // 'owner' | agent id
    embedding: vector('embedding', { dimensions: 384 }),
    dedupeHash: text('dedupe_hash').notNull(),
    conflictsWith: jsonb('conflicts_with').notNull().default(sql`'[]'::jsonb`),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('memory_category_idx').on(t.category),
    index('memory_dedupe_idx').on(t.dedupeHash),
  ],
);

export const memoryVersions = pgTable('memory_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  memoryEntryId: uuid('memory_entry_id')
    .notNull()
    .references(() => memoryEntries.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  body: text('body').notNull(),
  editedBy: text('edited_by').notNull(),
  changeNote: text('change_note').notNull().default(''),
  createdAt: createdAt(),
});

/** Append-only: UPDATE/DELETE blocked by trigger + role grants (FR-070, CHK025). */
export const auditEvents = pgTable(
  'audit_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    actorType: actorTypeEnum('actor_type').notNull(),
    actorId: text('actor_id').notNull(),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    payload: jsonb('payload').notNull().default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
  },
  (t) => [index('audit_created_idx').on(t.createdAt)],
);

export const connectorAccounts = pgTable('connector_accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  provider: connectorProviderEnum('provider').notNull(),
  mode: connectorModeEnum('mode').notNull().default('read_only'),
  /** Non-secret config only — secrets live in env (FR-044). */
  config: jsonb('config').notNull().default(sql`'{}'::jsonb`),
  healthStatus: text('health_status').notNull().default('unknown'),
  lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
  createdAt: createdAt(),
});

export const externalLinks = pgTable(
  'external_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    provider: connectorProviderEnum('provider').notNull(),
    externalType: text('external_type').notNull(),
    externalId: text('external_id').notNull(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    originMarker: text('origin_marker').notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('external_links_unique_idx').on(t.provider, t.externalType, t.externalId)],
);

/** External GitHub content stays bounded and untrusted until owner triage. */
export const externalFeedback = pgTable(
  'external_feedback',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    provider: connectorProviderEnum('provider').notNull().default('github'),
    externalId: text('external_id').notNull(),
    externalType: text('external_type').notNull(),
    externalLinkId: uuid('external_link_id').references(() => externalLinks.id, { onDelete: 'set null' }),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    assigneeAgentId: agentIdEnum('assignee_agent_id'),
    authorLogin: text('author_login').notNull(),
    bodyExcerpt: text('body_excerpt').notNull(),
    sourceUrl: text('source_url').notNull(),
    state: externalFeedbackStateEnum('state').notNull().default('pending'),
    provenance: text('provenance').notNull().default('untrusted'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('external_feedback_provider_id_idx').on(t.provider, t.externalId),
    index('external_feedback_task_state_idx').on(t.taskId, t.state),
    check('external_feedback_provider_check', sql`${t.provider} = 'github'`),
    check('external_feedback_provenance_check', sql`${t.provenance} = 'untrusted'`),
    check('external_feedback_excerpt_length_check', sql`char_length(${t.bodyExcerpt}) <= 1000`),
  ],
);

/** Replay key and minimal lifecycle only; interaction tokens and bodies are not stored. */
export const discordInteractions = pgTable(
  'discord_interactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    provider: connectorProviderEnum('provider').notNull().default('discord'),
    interactionId: text('interaction_id').notNull(),
    state: discordInteractionStateEnum('state').notNull().default('received'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('discord_interactions_provider_id_idx').on(t.provider, t.interactionId),
    check('discord_interactions_provider_check', sql`${t.provider} = 'discord'`),
  ],
);

export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    channel: notificationChannelEnum('channel').notNull().default('dashboard'),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    approvalRequestId: uuid('approval_request_id').references(() => approvalRequests.id, {
      onDelete: 'set null',
    }),
    approvalBatchId: uuid('approval_batch_id'),
    approvalExpiresAt: timestamp('approval_expires_at', { withTimezone: true }),
    body: text('body').notNull(),
    dedupeKey: text('dedupe_key').notNull(),
    quietHoursDeferred: boolean('quiet_hours_deferred').notNull().default(false),
    deliveryInterval: timestamp('delivery_interval', { withTimezone: true }),
    deliveryStatus: notificationDeliveryStatusEnum('delivery_status'),
    deliveryAttempts: integer('delivery_attempts').notNull().default(0),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    deliveryProviderId: text('delivery_provider_id'),
    createdAt: createdAt(),
  },
  (t) => [
    index('notifications_dedupe_idx').on(t.dedupeKey),
    uniqueIndex('notifications_delivery_interval_unique_idx').on(t.channel, t.dedupeKey, t.deliveryInterval).where(isNotNull(t.deliveryInterval)),
    check('notifications_delivery_attempts_check', sql`${t.deliveryAttempts} >= 0`),
    check('notifications_approval_batch_request_check', sql`${t.approvalBatchId} IS NULL OR ${t.approvalRequestId} IS NOT NULL`),
    check('notifications_approval_batch_channel_check', sql`${t.approvalBatchId} IS NULL OR ${t.channel} = 'discord'`),
    check('notifications_approval_expiry_channel_check', sql`${t.approvalExpiresAt} IS NULL OR ${t.channel} = 'discord'`),
    check('notifications_approval_batch_expiry_pair_check', sql`(${t.approvalBatchId} IS NULL) = (${t.approvalExpiresAt} IS NULL)`),
    foreignKey({
      name: 'notifications_approval_batch_fk',
      columns: [t.approvalRequestId, t.approvalBatchId, t.approvalExpiresAt],
      foreignColumns: [approvalRequests.id, approvalRequests.batchId, approvalRequests.expiresAt],
    }),
  ],
);

export const budgets = pgTable(
  'budgets',
  {
    agentId: agentIdEnum('agent_id').primaryKey(),
    maxTokensPerRun: integer('max_tokens_per_run').notNull(),
    maxRuntimeMs: integer('max_runtime_ms').notNull(),
    maxRetries: integer('max_retries').notNull(),
    maxDailyCostCents: integer('max_daily_cost_cents').notNull(),
    updatedAt: updatedAt(),
  },
);

/** Single-owner deployment (spec Assumptions). */
export const owner = pgTable('owner', {
  id: integer('id').primaryKey().default(1),
  email: text('email').notNull(),
  passwordHash: text('password_hash').notNull(),
  failedAttempts: integer('failed_attempts').notNull().default(0),
  lockedUntil: timestamp('locked_until', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(), // random 256-bit token (hashed? plain id, HttpOnly cookie)
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [index('sessions_expires_idx').on(t.expiresAt)],
);

/** Transactional outbox — no duplicate external action on retry (scenario 9). */
export const outbox = pgTable(
  'outbox',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    connector: connectorProviderEnum('connector').notNull(),
    operation: text('operation').notNull(),
    payload: jsonb('payload').notNull(),
    grantId: uuid('grant_id')
      .notNull()
      .references(() => approvalGrants.id),
    status: outboxStatusEnum('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    idempotencyKey: text('idempotency_key').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('outbox_idempotency_idx').on(t.idempotencyKey), uniqueIndex('outbox_grant_idx').on(t.grantId)],
);


/** Durable worker-to-API inbox; only the API can create approval requests. */
export const agentActionProposals = pgTable('agent_action_proposals', {
  runId: uuid('run_id').primaryKey().references(() => agentRuns.id, { onDelete: 'cascade' }),
  proposal: jsonb('proposal').notNull(),
  status: text('status').notNull().default('pending'),
  approvalRequestId: uuid('approval_request_id').references(() => approvalRequests.id),
  rejectionCode: text('rejection_code'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  index('agent_action_proposals_pending_idx').on(t.status, t.createdAt),
  check('agent_action_proposals_state', sql`(${t.status} = 'pending' AND ${t.approvalRequestId} IS NULL AND ${t.rejectionCode} IS NULL) OR (${t.status} = 'accepted' AND ${t.approvalRequestId} IS NOT NULL AND ${t.rejectionCode} IS NULL) OR (${t.status} = 'rejected' AND ${t.approvalRequestId} IS NULL AND ${t.rejectionCode} IS NOT NULL)`),
]);
