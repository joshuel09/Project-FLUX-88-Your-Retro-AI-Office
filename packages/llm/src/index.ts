/**
 * @flux88/llm — provider abstraction (MockProvider now, ClaudeProvider in
 * Phase 2). Consumers depend on the LLMProvider interface only.
 */
export {
  FEEDBACK_DRAFTS_OUTPUT_PREFIX,
  FEEDBACK_DRAFTS_REQUEST_MARKER,
  FEEDBACK_DRAFTS_SOURCE_IDS_PREFIX,
  type CompletionRequest,
  type CompletionResult,
  type LLMProvider,
  type LLMUsage,
} from './provider.js';
export { ClaudeProvider, DEFAULT_CLAUDE_TIMEOUT_MS, type ClaudeProviderOptions } from './claude.js';
export { assemblePrompt, tagUntrustedContent, UNTRUSTED_SOURCES, type UntrustedContent, type UntrustedSource } from './prompt-assembly.js';
export {
  DECOMPOSE_PREFIX,
  MockProvider,
  OVER_BUDGET_MARKER,
  planForGoal,
  type MockPlanStep,
} from './mock.js';
