# Worker restart recovery

## Source of truth

PostgreSQL stores task and run state. Redis carries BullMQ jobs and is not the durable record of which work must happen. Queue jobs use deterministic IDs (`orchestrate-<taskId>` and `run-<taskId>-<attempt>`); completed and failed jobs are removed so reconciliation can enqueue them again.

The worker calls `reconcile` before it starts consuming jobs. Reconciliation handles these cases:

1. A run left in `running` is marked `failed` with error `interrupted_by_restart`.
2. If its task is still `running`, the task moves through `blocked` with the same reason and back to `ready`; both state changes are audited. The retry count increments and a new run job is queued with the new attempt number.
3. Ready tasks with an assignee get an agent-run job. Ready tasks without an assignee get an orchestration job.
4. A running parent without an assignee is re-orchestrated if it has no subtasks. If it already has subtasks, the worker checks whether a child completion or failure needs to be applied to the parent.

This means a provider call interrupted by a worker restart can run again. Artifacts use task-scoped idempotency so repeated completion does not create a second result artifact. This recovery does not promise that a provider request itself was never repeated.

## Current retry limitation

Startup recovery increments and re-queues an interrupted run without checking the task retry limit or agent retry budget. Repeated restarts can therefore exceed the ordinary retry cap. This is tracked in [issue #132](https://github.com/joshuel09/Project-FLUX-88-Your-Retro-AI-Office/issues/132); this note describes current behavior and does not claim that cap is enforced.

## Verification in CI

[`e2e/tests/restart.spec.ts`](../e2e/tests/restart.spec.ts) starts disposable Postgres, Redis, and worker services, persists a running task and run, restarts Postgres and Redis, then starts the worker. The test verifies the original run is failed as `interrupted_by_restart`, the task completes with `retryCount: 1`, exactly one result artifact exists, and persisted records remain intact. The disposable harness is isolated from the local demo database.

CI runs this scenario in the **Failure and restart harness tests** step of [`.github/workflows/ci.yml`](../.github/workflows/ci.yml):

```sh
pnpm --dir e2e exec playwright test tests/failure-harness.spec.ts tests/restart.spec.ts adversarial/injection.spec.ts --workers=1 --reporter=line
```

The checked-in CI workflow is the verification gate. It covers one interrupted run and service persistence; it does not prove bounded recovery across repeated restarts until #132 is resolved.
