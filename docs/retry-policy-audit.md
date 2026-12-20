# Agent run retry policy audit

**Verified at:** `8a31a9f34c1c561df0141c9f4fa89e584bb946de`.

## Implemented retry behavior

`runAgentTask` starts from `tasks.retryCount` (initially zero). For ordinary caught failures, it computes `min(task.retryLimit, agent.config.budgets.maxRetries)`. If the current attempt is below that number, it increments the retry count, transitions the task through `blocked` to `ready`, and enqueues the next attempt. Thus a limit of 2 means up to two retries after the initial provider call, for up to three provider calls in that run path. The seeded task default and the base agent budget are both 2 (`packages/db/src/schema/index.ts`, `packages/agents/src/configs.ts`). Claude SDK retries are disabled, leaving attempts to the worker (`packages/llm/src/claude.ts`).

| Failure | Current handling |
|---|---|
| Unhandled error in the run (including provider rejection and persistence errors) | Retried up to the computed limit; no transient vs permanent classification. |
| Runtime timeout | Same ordinary retry path. |
| Invalid feedback draft output (`drafts_rejected`) | Same ordinary retry path. |
| Over token budget | Halted and task blocked; no retry. |
| Rejected proposed action | No retry. |
| Owner cancel or pause | Stops without retry. |
| Worker shutdown during a request | Request aborts; run remains in progress for startup reconciliation. |

Retries are enqueued immediately with the next deterministic attempt ID. No delay, exponential backoff, or jitter is applied. The `errorPolicy.onFailure` and `errorPolicy.maxRetries` fields are schema-validated and seeded, but the runner does not read them; the effective ordinary-failure limit comes from task `retryLimit` and `budgets.maxRetries`.

## Restart recovery exception

`reconcile` marks interrupted runs failed, moves still-running tasks through `blocked` to `ready`, increments `retryCount`, and re-enqueues them. It does not check the task or agent retry limit before doing so. Repeated worker crashes can therefore advance recovery retries beyond the normal cap. This is an unbounded recovery exception, not evidence that ordinary provider failures have an unbounded retry loop.

## Evidence and follow-up

- Runtime path: `apps/worker/src/runner/index.ts`.
- Startup recovery: `apps/worker/src/reconcile.ts`.
- Defaults and schema: `packages/agents/src/configs.ts`, `packages/agents/src/schema.ts`, `packages/db/src/schema/index.ts`.
- Existing provider retry coverage: `apps/worker/src/runner/claude.integration.test.ts` verifies one overloaded response followed by one successful retry when the task limit is 1.
- No existing test covers exhausted retry counts, permanent vs transient provider failures, backoff, honoring `errorPolicy.onFailure`, or repeated restart recovery at the configured limit.

Issue [#132](https://github.com/joshuel09/Project-FLUX-88-Your-Retro-AI-Office/issues/132) tracks enforcing the configured policy consistently and bounding restart recovery.
