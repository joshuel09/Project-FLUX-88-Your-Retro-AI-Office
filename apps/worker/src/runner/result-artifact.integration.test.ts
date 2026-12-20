import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createArtifact, createTask, getTask, listArtifacts, listRuns } from '@flux88/db';
import { connectTestDb, truncateMutableTables } from '@flux88/db/testing';
import { MockProvider } from '@flux88/llm';

import type { WorkerDeps } from '../deps.js';
import { runAgentTask } from './index.js';

const { db, client } = connectTestDb();

beforeAll(async () => { await truncateMutableTables(db); });
afterAll(async () => { await client.end(); });

describe('task result artifact idempotency', () => {
  it('reuses the existing result after recovery instead of inserting a duplicate', async () => {
    const task = await createTask(db, {
      title: 'Recover after result artifact write', creator: 'owner', assigneeAgentId: 'marty', status: 'ready',
    });
    const priorResult = await createArtifact(db, {
      taskId: task.id, agentId: 'marty', kind: 'text', title: `Result: ${task.title}`,
      content: 'Persisted before the worker stopped.',
    });
    if (!priorResult) throw new Error('prior result artifact was not created');
    const deps: WorkerDeps = {
      db, provider: new MockProvider(), publish: async () => {}, enqueueOrchestrate: async () => {}, enqueueRun: async () => {},
    };

    await runAgentTask(deps, task.id);

    expect(await getTask(db, task.id)).toMatchObject({ status: 'completed' });
    expect(await listRuns(db, task.id)).toMatchObject([{ status: 'succeeded' }]);
    expect(await listArtifacts(db, task.id)).toMatchObject([{
      id: priorResult.id, kind: 'text', content: 'Persisted before the worker stopped.',
    }]);
  });

  it('returns the same result artifact for concurrent writes of the same task', async () => {
    const task = await createTask(db, { title: 'Concurrent result insert', creator: 'owner', status: 'ready' });
    const results = await Promise.all([
      createArtifact(db, { taskId: task.id, kind: 'text', title: 'First result', content: 'First.' }),
      createArtifact(db, { taskId: task.id, kind: 'text', title: 'Duplicate result', content: 'Second.' }),
    ]);

    expect(results[0]?.id).toBe(results[1]?.id);
    expect(await listArtifacts(db, task.id)).toHaveLength(1);
  });
});
