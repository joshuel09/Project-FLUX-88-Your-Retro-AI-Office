import {
  GitHubAuthenticationError,
  GitHubClientError,
  GitHubPermissionError,
  GitHubRateLimitError,
} from './client.js';

const API_ORIGIN = 'https://api.github.com';
const MAX_COMMENT_LENGTH = 8_000;
const MAX_RESPONSE_BYTES = 1_000_000;

export interface GitHubCommentWriterOptions {
  readonly token: string;
  readonly repositories: readonly string[];
  readonly fetch?: typeof fetch;
}

export interface GitHubIssueCommentWriter {
  createIssueComment(repository: string, issueNumber: number, body: string): Promise<{ id: number; htmlUrl: string }>;
}

export class GitHubWriteError extends GitHubClientError {
  constructor(message: string, status?: number) { super(message, status); }
}

export class GitHubWriteUncertainError extends GitHubWriteError {
  constructor() { super('GitHub comment write outcome is uncertain'); }
}

const validRepository = (repository: string) => {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) return false;
  const [owner, name] = repository.split('/');
  return owner !== '.' && owner !== '..' && name !== '.' && name !== '..';
};

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new GitHubWriteError('GitHub returned an empty comment response', response.status);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new GitHubWriteError('GitHub comment response exceeded the size limit', response.status);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  try { return JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw new GitHubWriteError('GitHub returned an invalid comment response', response.status); }
}

export function createGitHubCommentWriter(options: GitHubCommentWriterOptions): GitHubIssueCommentWriter {
  if (!options.token.trim()) throw new Error('GitHub token is required');
  const allowlist = new Set(options.repositories.map((repository) => {
    if (!validRepository(repository)) throw new Error('Invalid GitHub repository allowlist entry');
    return repository.toLowerCase();
  }));
  const fetcher = options.fetch ?? fetch;

  return {
    async createIssueComment(repository, issueNumber, body) {
      if (!validRepository(repository) || !allowlist.has(repository.toLowerCase())) {
        throw new GitHubClientError('GitHub repository is not in the configured allowlist');
      }
      if (!Number.isSafeInteger(issueNumber) || issueNumber < 1) throw new GitHubClientError('GitHub issue number is invalid');
      if (typeof body !== 'string' || !body.trim() || body.length > MAX_COMMENT_LENGTH) {
        throw new GitHubClientError('GitHub comment body is invalid');
      }
      const [owner, name] = repository.split('/');
      const url = new URL(`/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(name!)}/issues/${issueNumber}/comments`, API_ORIGIN);
      let response: Response;
      try {
        response = await fetcher(url, {
          method: 'POST',
          headers: {
            accept: 'application/vnd.github+json',
            authorization: `Bearer ${options.token}`,
            'content-type': 'application/json',
            'x-github-api-version': '2022-11-28',
          },
          body: JSON.stringify({ body }),
          signal: AbortSignal.timeout(20_000),
          redirect: 'manual',
        });
      } catch { throw new GitHubWriteUncertainError(); }

      if (response.status === 401) throw new GitHubAuthenticationError();
      if (response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')) {
        const retryAfter = Number(response.headers.get('retry-after'));
        const resetEpoch = Number(response.headers.get('x-ratelimit-reset'));
        throw new GitHubRateLimitError(
          Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : undefined,
          Number.isFinite(resetEpoch) && resetEpoch > 0 ? new Date(resetEpoch * 1000).toISOString() : undefined,
          response.status,
        );
      }
      if (response.status === 403) throw new GitHubPermissionError();
      if (!response.ok) throw new GitHubWriteError('GitHub comment write failed', response.status);
      try {
        const result = await boundedJson(response) as Record<string, unknown> | null;
        const expectedPaths = new Set([`/${owner}/${name}/issues/${issueNumber}`, `/${owner}/${name}/pull/${issueNumber}`]);
        let returnedUrl: URL | null = null;
        try { returnedUrl = new URL(typeof result?.html_url === 'string' ? result.html_url : ''); } catch { /* validated below */ }
        if (!Number.isSafeInteger(result?.id) || (result!.id as number) < 1 || !returnedUrl || returnedUrl.origin !== 'https://github.com' ||
            returnedUrl.username || returnedUrl.password || returnedUrl.search || !expectedPaths.has(returnedUrl.pathname) ||
            returnedUrl.hash !== `#issuecomment-${result!.id}`) {
          throw new GitHubWriteError('GitHub returned an invalid comment receipt', response.status);
        }
        return { id: result!.id as number, htmlUrl: returnedUrl.toString() };
      } catch { throw new GitHubWriteUncertainError(); }
    },
  };
}
