import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';

import { FEEDBACK_DRAFTS_OUTPUT_PREFIX, FEEDBACK_DRAFTS_REQUEST_MARKER,
  FEEDBACK_DRAFTS_SOURCE_IDS_PREFIX, assemblePrompt, tagUntrustedContent } from '@flux88/llm';
import type { AgentId } from '@flux88/core';
import { schema, type Db } from '@flux88/db';
import { containsSecretMaterial } from '@flux88/memory';

const MAX_LINKED_FEEDBACK = 5;
const draftType = z.enum(['response', 'follow_up_task', 'patch']);
const draftSchema = z.object({
  feedbackId: z.string().uuid(),
  type: draftType,
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(8_000),
}).strict();
const draftOutputSchema = z.object({ drafts: z.array(draftSchema).min(1).max(MAX_LINKED_FEEDBACK * 3) }).strict();
const artifactKinds = {
  response: 'github_feedback_response_draft',
  follow_up_task: 'github_feedback_follow_up_task_draft',
  patch: 'github_feedback_patch_draft',
} as const;

export type LinkedFeedbackSource = Pick<typeof schema.externalFeedback.$inferSelect,
  'id' | 'authorLogin' | 'bodyExcerpt' | 'sourceUrl'>;
export type FeedbackDraft = z.infer<typeof draftSchema>;
export type FeedbackDraftOutput =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'drafts'; drafts: FeedbackDraft[] };

export async function listLinkedFeedbackForTask(db: Db, taskId: string): Promise<LinkedFeedbackSource[]> {
  return db.select({ id: schema.externalFeedback.id, authorLogin: schema.externalFeedback.authorLogin,
    bodyExcerpt: schema.externalFeedback.bodyExcerpt, sourceUrl: schema.externalFeedback.sourceUrl })
    .from(schema.externalFeedback).where(and(
      eq(schema.externalFeedback.taskId, taskId), eq(schema.externalFeedback.state, 'linked'),
      eq(schema.externalFeedback.provenance, 'untrusted'),
    )).orderBy(desc(schema.externalFeedback.receivedAt), asc(schema.externalFeedback.id)).limit(MAX_LINKED_FEEDBACK);
}

export function buildFeedbackDraftPrompt(taskText: string, feedback: readonly LinkedFeedbackSource[]): string {
  if (!feedback.length) return taskText;
  const wantsDrafts = /\b(draft|response|reply|respond|follow[- ]?up|patch)\b/i.test(taskText);
  const instructions = wantsDrafts
    ? `${taskText}\n\n${FEEDBACK_DRAFTS_REQUEST_MARKER}\nUse only the linked feedback IDs below. Create only the internal draft kinds requested by the task. Return exactly ${FEEDBACK_DRAFTS_OUTPUT_PREFIX}{"drafts":[{"feedbackId":"<id>","type":"response|follow_up_task|patch","title":"<title>","content":"<draft>"}]}. For follow-up tasks and patches, prepare artifacts only; do not create tasks, publish comments, or apply changes.\n${FEEDBACK_DRAFTS_SOURCE_IDS_PREFIX}${feedback.map((item) => item.id).join(',')}`
    : taskText;
  return assemblePrompt(instructions, feedback.map((item) => tagUntrustedContent('tool_output', JSON.stringify({
    id: item.id, authorLogin: item.authorLogin, bodyExcerpt: item.bodyExcerpt, sourceUrl: item.sourceUrl,
    provenance: 'untrusted',
  }))));
}

export function parseFeedbackDraftOutput(content: string): FeedbackDraftOutput {
  if (!content.startsWith(FEEDBACK_DRAFTS_OUTPUT_PREFIX)) return { kind: 'none' };
  try {
    const parsed = draftOutputSchema.safeParse(JSON.parse(content.slice(FEEDBACK_DRAFTS_OUTPUT_PREFIX.length)));
    return parsed.success ? { kind: 'drafts', drafts: parsed.data.drafts } : { kind: 'invalid' };
  } catch {
    return { kind: 'invalid' };
  }
}

export async function persistFeedbackDrafts(db: Db, taskId: string, agentId: AgentId, rawOutput: unknown): Promise<{
  ok: boolean;
  artifacts: (typeof schema.artifacts.$inferSelect)[];
}> {
  const parsed = draftOutputSchema.safeParse(rawOutput);
  if (!parsed.success || parsed.data.drafts.some((draft) => containsSecretMaterial(draft))) return { ok: false, artifacts: [] };

  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL ROLE flux88_worker`);
    const [task] = await tx.select().from(schema.tasks).where(eq(schema.tasks.id, taskId));
    if (!task || task.assigneeAgentId !== agentId) return { ok: false, artifacts: [] };

    const feedbackIds = [...new Set(parsed.data.drafts.map((draft) => draft.feedbackId))];
    const sources = await tx.select().from(schema.externalFeedback).where(and(
      inArray(schema.externalFeedback.id, feedbackIds), eq(schema.externalFeedback.taskId, taskId),
      eq(schema.externalFeedback.state, 'linked'), eq(schema.externalFeedback.provenance, 'untrusted'),
    ));
    if (sources.length !== feedbackIds.length || sources.some((source) => !/^https:\/\/github\.com\//.test(source.sourceUrl))) {
      return { ok: false, artifacts: [] };
    }

    const sourceById = new Map(sources.map((source) => [source.id, source]));
    const artifacts: (typeof schema.artifacts.$inferSelect)[] = [];
    for (const draft of parsed.data.drafts) {
      const source = sourceById.get(draft.feedbackId)!;
      const kind = artifactKinds[draft.type];
      const [inserted] = await tx.insert(schema.artifacts).values({
        taskId, agentId, kind, title: draft.title, content: draft.content, simulated: task.simulated,
        sourceFeedbackId: source.id, sourceUrl: source.sourceUrl, sourceProvenance: 'untrusted',
      }).onConflictDoNothing({ target: [schema.artifacts.sourceFeedbackId, schema.artifacts.kind] }).returning();
      if (inserted) {
        artifacts.push(inserted);
      } else {
        const [existing] = await tx.select().from(schema.artifacts).where(and(
          eq(schema.artifacts.sourceFeedbackId, source.id), eq(schema.artifacts.kind, kind),
        ));
        if (!existing) throw new Error('feedback draft deduplication returned no artifact');
        artifacts.push(existing);
      }
    }
    return { ok: true, artifacts };
  });
}
