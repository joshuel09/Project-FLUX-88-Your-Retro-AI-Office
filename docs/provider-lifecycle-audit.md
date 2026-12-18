# Provider timeout and cancellation audit

**Status:** audit verified against repository commit `e5783f404a9ab04379a7fba86b92c160698be18f`.
This note records current behavior and gaps; it does not claim cancellation is implemented.

## Current behavior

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

## Follow-up

Issue [#128](https://github.com/joshuel09/Project-FLUX-88-Your-Retro-AI-Office/issues/128) tracks propagating cancellation to active provider requests and adding a regression test. The roadmap's next item, #12, tracks cancellation-during-request coverage. Keep the audit finding separate from any implementation claim until that work is merged and verified.
