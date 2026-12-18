import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createTask, getTask, listArtifacts, listRuns, transitionTask } from '@flux88/db';
import { connectTestDb, truncateMutableTables } from '@flux88/db/testing';
import { MockProvider, type CompletionRequest } from '@flux88/llm';

import type { WorkerDeps } from '../deps.js';
import { runAgentTask } from './index.js';

const { db, client } = connectTestDb();

class BlockingProvider extends MockProvider {
  started!: () => void;
  readonly startedPromise = new Promise<void>((resolve) => { this.started = resolve; });
  aborted = false;

  override async complete(request: CompletionRequest) {
    this.started();
    return new Promise<Awaited<ReturnType<MockProvider['complete']>>>((resolve) => {
      request.signal?.addEventListener('abort', () => {
        this.aborted = true;
        resolve({ content: 'late response must be ignored', usage: { inputTokens: 1, outputTokens: 1, costCents: 0 } });
      }, { once: true });
    });
  }
}

beforeAll(async () => { await truncateMutableTables(db); });
afterAll(async () => { await client.end(); });

describe('active task cancellation', () => {
  it('aborts the provider and discards its late result after owner cancellation', async () => {
    const provider = new BlockingProvider();
    const deps: WorkerDeps = {
      db, provider, publish: async () => {}, enqueueOrchestrate: async () => {}, enqueueRun: async () => {},
    };
    const task = await createTask(db, {
      title: 'Cancel active provider request', creator: 'owner', assigneeAgentId: 'marty', status: 'ready',
    });
    const running = runAgentTask(deps, task.id);
    await provider.startedPromise;

    const canceled = await transitionTask(db, task.id, 'canceled', {
      actorType: 'owner', actorId: 'owner', reason: 'canceled_by_owner',
    });
    expect(canceled.ok).toBe(true);
    await running;

    expect(provider.aborted).toBe(true);
    expect(await getTask(db, task.id)).toMatchObject({ status: 'canceled' });
    expect(await listRuns(db, task.id)).toMatchObject([{ status: 'failed', error: 'task_canceled' }]);
    expect(await listArtifacts(db, task.id)).toHaveLength(0);
  });

  it('aborts an active provider during shutdown and leaves the run for startup recovery', async () => {
    const provider = new BlockingProvider();
    const shutdown = new AbortController();
    const deps: WorkerDeps = {
      db, provider, shutdownSignal: shutdown.signal, publish: async () => {},
      enqueueOrchestrate: async () => {}, enqueueRun: async () => {},
    };
    const task = await createTask(db, {
      title: 'Shutdown active provider request', creator: 'owner', assigneeAgentId: 'marty', status: 'ready',
    });
    const running = runAgentTask(deps, task.id);
    await provider.startedPromise;

    shutdown.abort();
    await running;

    expect(provider.aborted).toBe(true);
    expect(await getTask(db, task.id)).toMatchObject({ status: 'running' });
    expect(await listRuns(db, task.id)).toMatchObject([{ status: 'running' }]);
    expect(await listArtifacts(db, task.id)).toHaveLength(0);
  });
});
