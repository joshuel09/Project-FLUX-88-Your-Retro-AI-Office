import { createHash } from 'node:crypto';

import { AGENT_IDS, TASK_STATUSES, type AgentId, type TaskStatus } from '@flux88/core';

const API_ORIGIN = 'https://discord.com/api/v10';
const MAX_CONTENT_LENGTH = 2_000;
const MAX_RESPONSE_BYTES = 64_000;
const MAX_REQUEST_TIMEOUT_MS = 30_000;
const SNOWFLAKE = /^\d{17,20}$/;
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type DiscordNotificationTemplate = 'task_update' | 'review_reminder' | 'approved_message';

export interface DiscordClientOptions {
  readonly token: string;
  readonly guildId: string;
  readonly channelId: string;
  readonly dashboardUrl: string;
  readonly enabledTemplates: readonly DiscordNotificationTemplate[];
  readonly fetch?: typeof fetch;
}

interface DiscordSendBase {
  readonly guildId: string;
  readonly channelId: string;
  readonly taskId: string;
  readonly idempotencyKey: string;
  readonly deadline: Date;
}

export type DiscordSendRequest = DiscordSendBase & (
  | { readonly template: 'task_update'; readonly status: TaskStatus }
  | {
      readonly template: 'review_reminder';
      readonly assigneeAgentId: AgentId | null;
      readonly sourceUrl: string;
    }
  | { readonly template: 'approved_message'; readonly content: string }
);

export interface DiscordSendResult {
  readonly messageId: string;
  readonly sentAt: string;
}

export interface DiscordClient {
  send(request: DiscordSendRequest): Promise<DiscordSendResult>;
}

export class DiscordClientError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = new.target.name;
  }
}

export class DiscordAuthenticationError extends DiscordClientError {
  constructor() { super('Discord authentication failed', 401); }
}

export class DiscordPermissionError extends DiscordClientError {
  constructor() { super('Discord denied permission to send to the configured channel', 403); }
}

export class DiscordRateLimitError extends DiscordClientError {
  constructor(readonly retryAfterSeconds?: number) { super('Discord rate limit reached', 429); }
}

export class DiscordTimeoutError extends DiscordClientError {
  constructor() { super('Discord request exceeded its deadline'); }
}

export class DiscordTransientError extends DiscordClientError {
  constructor(message = 'Discord request failed temporarily', status?: number) { super(message, status); }
}

export class DiscordResponseError extends DiscordClientError {
  constructor(message: string, status?: number) { super(message, status); }
}

function validSnowflake(value: string) {
  return SNOWFLAKE.test(value);
}

function renderContent(request: DiscordSendRequest, taskBoardUrl: string): string {
  if (!TASK_ID.test(request.taskId)) throw new DiscordClientError('Discord task ID is invalid');
  if (request.template === 'approved_message') {
    if (!request.content.trim() || request.content.length > MAX_CONTENT_LENGTH) {
      throw new DiscordClientError('Discord approved message exceeded the content size limit');
    }
    return request.content;
  }
  if (request.template === 'task_update') {
    if (!(TASK_STATUSES as readonly string[]).includes(request.status)) {
      throw new DiscordClientError('Discord task status is invalid');
    }
    return `Task ${request.taskId} is now ${request.status}. Task board: ${taskBoardUrl}`;
  }

  if (request.assigneeAgentId !== null && !(AGENT_IDS as readonly string[]).includes(request.assigneeAgentId)) {
    throw new DiscordClientError('Discord reminder assignee is invalid');
  }
  let source: URL;
  try {
    source = new URL(request.sourceUrl);
  } catch {
    throw new DiscordClientError('Discord reminder source URL is invalid');
  }
  if (source.protocol !== 'https:' || source.hostname !== 'github.com' || source.username || source.password) {
    throw new DiscordClientError('Discord reminder source URL must be an HTTPS GitHub URL');
  }
  return `GitHub review feedback is waiting on task ${request.taskId}. Current assignee: ${request.assigneeAgentId ?? 'unassigned'}. Review: ${source.toString()}. Task board: ${taskBoardUrl}`;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    const reader = response.body?.getReader();
    if (!reader) throw new DiscordResponseError('Discord returned an empty response', response.status);

    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new DiscordResponseError('Discord response exceeded the size limit', response.status);
      }
      chunks.push(value);
    }

    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch (error) {
    if (error instanceof DiscordClientError) throw error;
    throw new DiscordResponseError('Discord response could not be read', response.status);
  }
}

function retryAfter(body: unknown, header: string | null): number | undefined {
  const bodyValue = body && typeof body === 'object' ? (body as { retry_after?: unknown }).retry_after : undefined;
  const parsedBody = typeof bodyValue === 'number' ? bodyValue : Number.NaN;
  const parsedHeader = header === null ? Number.NaN : Number(header);
  const value = Number.isFinite(parsedBody) && parsedBody >= 0 ? parsedBody : parsedHeader;
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function createDiscordClient(options: DiscordClientOptions): DiscordClient {
  if (!options.token.trim()) throw new DiscordClientError('Discord bot token is required');
  if (!validSnowflake(options.guildId) || !validSnowflake(options.channelId)) {
    throw new DiscordClientError('Discord destination configuration is invalid');
  }
  let dashboardOrigin: URL;
  try {
    dashboardOrigin = new URL(options.dashboardUrl);
  } catch {
    throw new DiscordClientError('Discord dashboard URL configuration is invalid');
  }
  if (!['http:', 'https:'].includes(dashboardOrigin.protocol) || dashboardOrigin.username || dashboardOrigin.password) {
    throw new DiscordClientError('Discord dashboard URL configuration is invalid');
  }
  const taskBoardUrl = new URL('/clock-tower/tasks', dashboardOrigin.origin).toString();
  if (options.enabledTemplates.some((template) => template !== 'task_update' && template !== 'review_reminder' && template !== 'approved_message')) {
    throw new DiscordClientError('Discord notification template configuration is invalid');
  }

  const fetcher = options.fetch ?? fetch;

  return {
    async send(request) {
      if (request.guildId !== options.guildId || request.channelId !== options.channelId ||
          !validSnowflake(request.guildId) || !validSnowflake(request.channelId)) {
        throw new DiscordClientError('Discord destination is not in the configured allowlist');
      }
      if (!options.enabledTemplates.includes(request.template)) {
        throw new DiscordClientError('Discord notification template is not enabled');
      }
      if (typeof request.idempotencyKey !== 'string' || request.idempotencyKey.length === 0 || request.idempotencyKey.length > 512) {
        throw new DiscordClientError('Discord idempotency key is invalid');
      }
      const deadlineMs = request.deadline instanceof Date ? request.deadline.getTime() - Date.now() : Number.NaN;
      if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) throw new DiscordTimeoutError();

      const content = renderContent(request, taskBoardUrl);
      if (content.length > MAX_CONTENT_LENGTH) throw new DiscordClientError('Discord message exceeded the content size limit');

      const signal = AbortSignal.timeout(Math.ceil(Math.min(deadlineMs, MAX_REQUEST_TIMEOUT_MS)));
      let response: Response;
      try {
        response = await fetcher(`${API_ORIGIN}/channels/${request.channelId}/messages`, {
          method: 'POST',
          redirect: 'error',
          headers: {
            accept: 'application/json',
            authorization: `Bot ${options.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            content,
            allowed_mentions: { parse: [] },
            nonce: createHash('sha256').update(request.idempotencyKey).digest('hex').slice(0, 25),
            enforce_nonce: true,
          }),
          signal,
        });
      } catch (error) {
        if (signal.aborted || (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))) {
          throw new DiscordTimeoutError();
        }
        throw new DiscordTransientError('Discord request failed before a response was received');
      }

      if (response.status === 401) throw new DiscordAuthenticationError();
      if (response.status === 403) throw new DiscordPermissionError();
      if (response.status === 408) throw new DiscordTimeoutError();
      if (response.status === 429) {
        let body: unknown;
        try { body = await readJson(response); } catch { body = undefined; }
        throw new DiscordRateLimitError(retryAfter(body, response.headers.get('retry-after')));
      }
      if (response.status >= 500) throw new DiscordTransientError('Discord request failed temporarily', response.status);
      if (!response.ok) throw new DiscordResponseError(`Discord returned HTTP ${response.status}`, response.status);

      const body = await readJson(response);
      if (!body || typeof body !== 'object') throw new DiscordResponseError('Discord returned an invalid message response', response.status);
      const message = body as { id?: unknown; channel_id?: unknown; timestamp?: unknown };
      const sentAt = typeof message.timestamp === 'string' ? Date.parse(message.timestamp) : Number.NaN;
      if (typeof message.id !== 'string' || !validSnowflake(message.id) || message.channel_id !== request.channelId || !Number.isFinite(sentAt)) {
        throw new DiscordResponseError('Discord returned an invalid message response', response.status);
      }
      return { messageId: message.id, sentAt: new Date(sentAt).toISOString() };
    },
  };
}
