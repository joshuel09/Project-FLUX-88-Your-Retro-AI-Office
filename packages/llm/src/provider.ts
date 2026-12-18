/**
 * LLMProvider — the provider abstraction (plan.md module boundaries).
 * Phase 1 ships MockProvider; Phase 2 adds ClaudeProvider behind the same
 * interface. Callers never import a concrete provider directly.
 */

export const FEEDBACK_DRAFTS_REQUEST_MARKER = 'FLUX88_FEEDBACK_DRAFTS_REQUEST';
export const FEEDBACK_DRAFTS_SOURCE_IDS_PREFIX = 'FLUX88_FEEDBACK_SOURCE_IDS:';
export const FEEDBACK_DRAFTS_OUTPUT_PREFIX = 'FLUX88_DRAFTS_JSON:';

export interface LLMUsage {
  inputTokens: number;
  outputTokens: number;
  costCents: number;
}

export interface CompletionRequest {
  /** Caller identity for accounting/audit (agent id or 'system'). */
  agentId: string;
  system?: string;
  prompt: string;
  maxTokens: number;
  /** Aborts an in-flight provider request when its task is canceled or expires. */
  signal?: AbortSignal;
}

export interface CompletionResult {
  content: string;
  /** Untrusted action data; never an executable tool call or authorization. */
  proposedAction?: unknown;
  /** Untrusted memory proposals; the worker validates each against agent policy. */
  memoryWrites?: unknown;
  usage: LLMUsage;
}

export interface LLMProvider {
  readonly name: 'mock' | 'claude';
  complete(request: CompletionRequest): Promise<CompletionResult>;
}
