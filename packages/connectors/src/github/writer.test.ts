import { describe, expect, it, vi } from 'vitest';
import { GitHubAuthenticationError, GitHubPermissionError, GitHubRateLimitError } from './client.js';
import { createGitHubCommentWriter, GitHubWriteUncertainError } from './writer.js';

const ok = () => new Response(JSON.stringify({ id: 123, html_url: 'https://github.com/owner/repo/pull/42#issuecomment-123' }), {
  status: 201, headers: { 'content-type': 'application/json' },
});

describe('GitHub comment writer', () => {
  it('posts the exact approved body to the allowlisted issue endpoint', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(ok());
    const writer = createGitHubCommentWriter({ token: 'test-token', repositories: ['owner/repo'], fetch: fetcher });

    await expect(writer.createIssueComment('owner/repo', 42, 'Exact approved reply')).resolves.toEqual({
      id: 123, htmlUrl: 'https://github.com/owner/repo/pull/42#issuecomment-123',
    });
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe('https://api.github.com/repos/owner/repo/issues/42/comments');
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('manual');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-token');
    expect(JSON.parse(String(init?.body))).toEqual({ body: 'Exact approved reply' });
  });

  it('rejects unallowlisted repositories and invalid issue numbers before transport', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(ok());
    const writer = createGitHubCommentWriter({ token: 'test-token', repositories: ['owner/repo'], fetch: fetcher });
    await expect(writer.createIssueComment('other/repo', 42, 'reply')).rejects.toThrow(/allowlist/i);
    await expect(writer.createIssueComment('owner/repo', 0, 'reply')).rejects.toThrow(/issue number/i);
    await expect(writer.createIssueComment('owner/repo', 42, '   ')).rejects.toThrow(/body/i);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    [401, new GitHubAuthenticationError()],
    [403, new GitHubPermissionError()],
    [429, new GitHubRateLimitError(undefined, undefined, 429)],
  ])('returns a typed safe error for HTTP %s without exposing response text', async (status, expected) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('private response with test-token', { status }));
    const writer = createGitHubCommentWriter({ token: 'test-token', repositories: ['owner/repo'], fetch: fetcher });
    const error = await writer.createIssueComment('owner/repo', 42, 'reply').catch((value: unknown) => value);
    expect(error).toBeInstanceOf(expected.constructor);
    expect(String(error)).not.toContain('test-token');
    expect(String(error)).not.toContain('private response');
  });

  it('marks transport failures as uncertain so callers can avoid unsafe retries', async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new Error('network reset'));
    const writer = createGitHubCommentWriter({ token: 'test-token', repositories: ['owner/repo'], fetch: fetcher });
    await expect(writer.createIssueComment('owner/repo', 42, 'reply')).rejects.toThrow(/uncertain/i);
  });

  it('does not follow redirects after a write request', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, {
      status: 302, headers: { location: 'https://attacker.example/collect' },
    }));
    const writer = createGitHubCommentWriter({ token: 'test-token', repositories: ['owner/repo'], fetch: fetcher });
    await expect(writer.createIssueComment('owner/repo', 42, 'reply')).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0]![1]?.redirect).toBe('manual');
  });

  it('marks an unreadable or mismatched success receipt as uncertain', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      id: 123, html_url: 'https://github.com/owner/repo/pull/42#issuecomment-999',
    }), { status: 201 }));
    const writer = createGitHubCommentWriter({ token: 'test-token', repositories: ['owner/repo'], fetch: fetcher });
    await expect(writer.createIssueComment('owner/repo', 42, 'reply')).rejects.toBeInstanceOf(GitHubWriteUncertainError);
  });
});
