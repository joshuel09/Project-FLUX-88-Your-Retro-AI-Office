# Agent task queue fairness audit

**Verified at:** `5d43955a8404938b65befc3fa7eac6e4a5319b09`.

## Implemented scheduling

Agent runs use one BullMQ queue (`QUEUE_AGENT_RUN`) and one worker with a configurable global concurrency limit. The default is three (`apps/worker/src/constants.ts`; configured override in `apps/worker/src/index.ts`). Jobs contain a task ID; the runner reads the task assignment from PostgreSQL. There are no per-agent queues, per-agent concurrency limits, weighted scheduling rules, or fairness counters.

DOC enqueues currently ready children in decomposition order. The runner enqueues a dependent when its dependencies become complete. Failed attempts are re-enqueued immediately with the next deterministic attempt ID. Startup reconciliation enqueues ready tasks using the database repository's list ordering. These paths are durable and idempotent, but they do not coordinate or reserve slots by agent.

## Fairness finding

The single shared queue can run multiple agents at once, but repository code does not guarantee a fair share across agents. A burst of jobs assigned to one agent may occupy all available worker slots before another agent's jobs are serviced. No test creates an uneven multi-agent backlog and asserts a fairness bound. Existing queue integration coverage verifies end-to-end execution and duplicate job handling, not cross-agent fairness.

Issue [#142](https://github.com/joshuel09/Project-FLUX-88-Your-Retro-AI-Office/issues/142) tracks defining an agent-aware scheduling policy and proving it with deterministic tests. This audit establishes the current behavior without claiming fairness guarantees.
