import { describe, expect, it, vi } from 'vitest';

import {
  createDiscordClient,
  DiscordAuthenticationError,
  DiscordPermissionError,
  DiscordRateLimitError,
  DiscordResponseError,
  DiscordTransientError,
  DiscordTimeoutError,
} from './client.js';

const guildId = '12345678901234567';
const channelId = '23456789012345678';
const taskId = '123e4567-e89b-42d3-a456-426614174000';
const success = () => new Response(JSON.stringify({
  id: '34567890123456789',
  channel_id: channelId,
  timestamp: '2026-11-29T00:00:00.000Z',
}), { status: 200, headers: { 'content-type': 'application/json' } });
const makeClient = (fetcher: typeof fetch, enabledTemplates: readonly ('task_update' | 'review_reminder' | 'approved_message')[] = ['task_update', 'review_reminder', 'approved_message']) =>
  createDiscordClient({ token: 'test-token', guildId, channelId, dashboardUrl: 'https://office.example', enabledTemplates, fetch: fetcher });
const request = (extra: Record<string, unknown> = {}) => ({
  guildId,
  channelId,
  template: 'task_update' as const,
  taskId,
  status: 'completed' as const,
  idempotencyKey: 'task-notification:abc123',
  deadline: new Date(Date.now() + 10_000),
  ...extra,
});

describe('Discord outbound client', () => {
  it('sends only a configured server template to the configured channel with mentions disabled', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(success());
    const discord = makeClient(fetcher);

    const result = await discord.send(request());

    expect(result).toEqual({ messageId: '34567890123456789', sentAt: '2026-11-29T00:00:00.000Z' });
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe(`https://discord.com/api/v10/channels/${channelId}/messages`);
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bot test-token');
    const body = JSON.parse(String(init?.body));
    expect(body.content).toBe(`Task ${taskId} is now completed. Task board: https://office.example/clock-tower/tasks`);
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(body.enforce_nonce).toBe(true);
    expect(body.nonce).toMatch(/^[a-f0-9]{25}$/);
    expect(body.content.length).toBeLessThanOrEqual(2000);
  });

  it('rejects unconfigured guilds, channels, and disabled templates before transport', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(success());
    const discord = makeClient(fetcher, ['task_update']);

    await expect(discord.send(request({ guildId: '99999999999999999' }))).rejects.toThrow(/destination/i);
    await expect(discord.send(request({ channelId: '99999999999999999' }))).rejects.toThrow(/destination/i);
    await expect(discord.send(request({ template: 'review_reminder', sourceUrl: 'https://github.com/a/b/pull/1' }))).rejects.toThrow(/template/i);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('renders review reminders only from bounded GitHub source data', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(success());
    const discord = makeClient(fetcher);

    await discord.send(request({
      template: 'review_reminder',
      assigneeAgentId: 'eleven',
      sourceUrl: 'https://github.com/owner/repo/pull/42#review-1',
    }));

    const body = JSON.parse(String(fetcher.mock.calls[0]![1]?.body));
    expect(body.content).toBe(`GitHub review feedback is waiting on task ${taskId}. Current assignee: eleven. Review: https://github.com/owner/repo/pull/42#review-1. Task board: https://office.example/clock-tower/tasks`);
    expect(body.allowed_mentions).toEqual({ parse: [] });
  });

  it('sends the exact already-approved bounded message with mentions disabled', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(success());
    const discord = makeClient(fetcher);
    const content = 'Exact owner-approved body. @everyone';

    await discord.send(request({ template: 'approved_message', content }));

    const body = JSON.parse(String(fetcher.mock.calls[0]![1]?.body));
    expect(body.content).toBe(content);
    expect(body.allowed_mentions).toEqual({ parse: [] });
    await expect(discord.send(request({ template: 'approved_message', content: 'x'.repeat(2001) })))
      .rejects.toThrow(/size limit/i);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid template fields, unsafe source URLs, and expired deadlines before transport', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(success());
    const discord = makeClient(fetcher);

    await expect(discord.send(request({ status: 'run arbitrary command' }))).rejects.toThrow(/status/i);
    await expect(discord.send(request({ taskId: 'not-a-uuid' }))).rejects.toThrow(/task/i);
    await expect(discord.send(request({ template: 'review_reminder', assigneeAgentId: null, sourceUrl: 'https://attacker.example/x' }))).rejects.toThrow(/source/i);
    await expect(discord.send(request({
      template: 'review_reminder',
      assigneeAgentId: null,
      sourceUrl: `https://github.com/${'r'.repeat(2_100)}`,
    }))).rejects.toThrow(/size limit/i);
    await expect(discord.send(request({ deadline: new Date(0) }))).rejects.toBeInstanceOf(DiscordTimeoutError);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('uses a stable provider nonce for the same idempotency key and forwards the deadline signal', async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => success());
    const discord = makeClient(fetcher);
    const input = request();

    await discord.send(input);
    await discord.send(input);

    const bodies = fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies[0].nonce).toBe(bodies[1].nonce);
    expect(fetcher.mock.calls.every(([, init]) => init?.signal instanceof AbortSignal)).toBe(true);
  });

  it('types authentication, permission, and rate-limit responses without returning provider payloads', async () => {
    const makeFailure = (status: number, body: unknown, headers: Record<string, string> = {}) =>
      vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body), { status, headers }));

    await expect(makeClient(makeFailure(401, { message: 'test-token rejected' })).send(request()))
      .rejects.toBeInstanceOf(DiscordAuthenticationError);
    await expect(makeClient(makeFailure(403, { message: 'private channel' })).send(request()))
      .rejects.toBeInstanceOf(DiscordPermissionError);
    await expect(makeClient(makeFailure(429, { message: 'slow down', retry_after: 2.5 })).send(request()))
      .rejects.toMatchObject({ constructor: DiscordRateLimitError, retryAfterSeconds: 2.5 });
    await expect(makeClient(makeFailure(503, { message: 'test-token leaked' })).send(request()))
      .rejects.toMatchObject({ constructor: DiscordTransientError, status: 503 });
    await expect(makeClient(makeFailure(429, {}, { 'retry-after': '3.5' })).send(request()))
      .rejects.toMatchObject({ constructor: DiscordRateLimitError, retryAfterSeconds: 3.5 });
  });

  it('rejects malformed success responses and hides transport errors', async () => {
    const malformed = vi.fn<typeof fetch>().mockResolvedValue(new Response('{', { status: 200 }));
    await expect(makeClient(malformed).send(request())).rejects.toBeInstanceOf(DiscordResponseError);

    const failure = vi.fn<typeof fetch>().mockRejectedValue(new Error('test-token leaked by fetch'));
    await expect(makeClient(failure).send(request())).rejects.toThrow(/request failed/i);
    await expect(makeClient(failure).send(request()).catch((error: Error) => error.message))
      .resolves.not.toContain('test-token');

    const timedOut = vi.fn<typeof fetch>().mockRejectedValue(new DOMException('aborted', 'AbortError'));
    await expect(makeClient(timedOut).send(request())).rejects.toBeInstanceOf(DiscordTimeoutError);
  });
});
