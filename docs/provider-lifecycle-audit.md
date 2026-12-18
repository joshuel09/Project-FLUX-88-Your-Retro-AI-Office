# Provider timeout and cancellation audit

**Audit baseline:** repository commit `e5783f404a9ab04379a7fba86b92c160698be18f`.

## Behavior at the audit baseline

- `LLMProvider.complete` accepts a request without an `AbortSignal` (`packages/llm/src/provider.ts`).
- `ClaudeProvider` configures the Anthropic SDK timeout to 60 seconds by default and disables SDK retries so the durable task runner owns retries (`packages/llm/src/claude.ts`).
- `runAgentTask` races provider completion against each agent's `maxRuntimeMs` timer (`apps/worker/src/runner/index.ts`). On timeout it records `runtime_exceeded`, marks the run failed, and follows the configured retry path.
- The runtime-budget race does not abort the provider request. The losing promise can continue in the background until the provider's own timeout or response. It cannot win the settled race, but it may keep consuming local or remote resources.
- The owner cancel endpoint transitions a task to `canceled` (`apps/api/src/routes/tasks.ts`). It does not notify the worker or active provider call. The runner has no cancellation signal between provider completion and result persistence; a late result can therefore write memory/artifact and usage data before its task state transition is rejected.
- On `SIGINT`/`SIGTERM`, the worker closes its queue bundle and dispatchers (`apps/worker/src/index.ts`). No abort signal is sent to active LLM requests. Queue worker close is graceful, so shutdown can wait on an active run; process exit follows the close promises.

## Existing coverage

- `packages/llm/src/claude.test.ts` checks request mapping, empty responses, and disabled SDK retries.
- `apps/worker/src/runner/claude.integration.test.ts` checks provider retry and successful result recording.
- `apps/worker/src/runner/budgets.integration.test.ts` covers token budget behavior. No test holds a provider request open while the task is canceled or the worker shuts down.

## Cancellation implementation

The implementation for issue [#128](https://github.com/joshuel09/Project-FLUX-88-Your-Retro-AI-Office/issues/128) propagates an `AbortSignal` through `LLMProvider.complete`. The runner aborts it when the runtime budget expires, when a database poll observes that the task is no longer running, or when the worker's shutdown signal fires. Claude forwards the signal to the SDK request. A task canceled or paused during the request is recorded and not retried; shutdown leaves the run in progress for startup reconciliation.

Regression coverage holds provider calls open while canceling a task or shutting down the worker, then verifies abort behavior and that no artifact is written. A separate Claude provider test verifies that caller abort reaches the active HTTP request. Task status polling has up to 100 ms detection latency. The guard checks status again before result processing; writes already underway after that check are not a single transaction with task cancellation.
