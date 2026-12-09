export type {
  ConnectorAdapter,
  ConnectorHealth,
  ConnectorOverview,
  ConnectorProvider,
  GitHubFeedback,
  GitHubFeedbackPage,
  GitHubFeedbackReader,
  GitHubFeedbackType,
  GitHubRateLimit,
  GitHubSyncRequest,
} from './adapter.js';
export { getMockConnectorAdapter, MOCK_CONNECTOR_ADAPTERS } from './mock/index.js';
export {
  GITHUB_FEEDBACK_MOCK_FIXTURES,
  MAX_GITHUB_FEEDBACK_EXCERPT_LENGTH,
} from './mock/index.js';
export type { GitHubFeedbackMockFixture, GitHubFeedbackMockScenario } from './mock/index.js';
export {
  createGitHubClient,
  GitHubAuthenticationError,
  GitHubClientError,
  GitHubPermissionError,
  GitHubRateLimitError,
  GitHubResponseError,
} from './github/client.js';
export {
  createGitHubCommentWriter,
  GitHubWriteError,
  GitHubWriteUncertainError,
} from './github/writer.js';
export type { GitHubCommentWriterOptions, GitHubIssueCommentWriter } from './github/writer.js';
export {
  createDiscordClient,
  DiscordAuthenticationError,
  DiscordClientError,
  DiscordPermissionError,
  DiscordRateLimitError,
  DiscordResponseError,
  DiscordTimeoutError,
  DiscordTransientError,
} from './discord/client.js';
export type {
  DiscordClient,
  DiscordClientOptions,
  DiscordNotificationTemplate,
  DiscordSendRequest,
  DiscordSendResult,
} from './discord/client.js';
export type {
  GitHubApiComment,
  GitHubApiCommit,
  GitHubApiIssue,
  GitHubApiPullRequest,
  GitHubApiRepository,
  GitHubApiReview,
  GitHubApiUser,
  GitHubClientOptions,
  GitHubReadClient,
  GitHubReadOptions,
  GitHubReadResult,
} from './github/client.js';
