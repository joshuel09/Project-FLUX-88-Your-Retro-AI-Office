# Phase 3 Setup and Validation Guide

## Default mode

GitHub, Discord, and Trello default to `mock`. Mock mode uses local fixtures and makes no provider requests. The validation steps below require no GitHub or Discord credentials. `MOCK_LLM` is independent: it controls model execution, not connector mode.

## GitHub setup and current limits

Set `GITHUB_CONNECTOR=live`, `GITHUB_TOKEN`, and `GITHUB_REPOSITORIES=owner/repo[,owner/repo]` in the worker's private environment to configure the live comment writer. The repository list is an exact allowlist. Use a GitHub fine-grained personal access token limited to those repositories. For the issue-comment endpoint used to reply to a pull request, GitHub accepts either the **Issues: write** or **Pull requests: write** repository permission; do not add unrelated repository permissions. See [GitHub's create issue comment requirements](https://docs.github.com/en/rest/issues/comments#create-an-issue-comment) and [fine-grained token permissions](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens).

The live GitHub path currently sends only a saved response that is bound to an exact owner approval and single-use grant. The bounded GitHub read client exists, but live feedback polling is not wired into the worker; feedback ingestion remains fixture-backed. The GitHub writer also checks the persisted connector account mode. Seeded accounts are `read_only`, and the application has no owner-facing API or UI control to enable writes. **Keep `GITHUB_CONNECTOR=mock` until that control is implemented; setting environment variables alone does not make live comments usable.** Do not change the database mode manually as a substitute for the missing owner control.

## Discord setup and current limits

For live outbound notifications, configure `DISCORD_CONNECTOR=live`, `DISCORD_BOT_TOKEN`, `DISCORD_OWNER_USER_ID`, `DISCORD_GUILD_ID`, `DISCORD_CHANNEL_ID`, and include `approved_message` in `DISCORD_NOTIFICATION_TEMPLATES`. Add only the bot permissions needed in that channel: **View Channel** and **Send Messages**. Do not grant Administrator or enable the privileged Message Content intent. See Discord's [Create Message endpoint](https://docs.discord.com/developers/resources/message#create-message) and [permission definitions](https://docs.discord.com/developers/topics/permissions).

`DISCORD_APPLICATION_PUBLIC_KEY` is separate: it verifies signed inbound interactions at `/api/v1/discord/interactions`. Inbound requests are checked against the configured owner, guild, and channel. Outbound templates only define which server-generated message types may be proposed; each message still needs an exact owner-approved batch and single-use grant. A bot token or enabled template alone does not authorize a send.

Trello remains mock-only. The `TRELLO_CONNECTOR` setting does not provide a live Trello adapter.

## Secret handling

- Put tokens and application keys only in a private local `.env` or deployment secret store. Never commit them, paste them into issues, or put them in connector-account JSON.
- Keep `env.example` blank for every secret. Rotate a leaked credential in its provider, update the private environment, and restart the affected service.
- Configuration errors report field names without echoing raw values. Do not add provider response bodies or authorization headers to logs.
- To test behavior, use the mock fixtures and injected transports; no live credential is needed in CI.

## Validation flow

The worker schedules review reminders only when `review_reminder` is enabled in `DISCORD_NOTIFICATION_TEMPLATES`. `DISCORD_REMINDER_INTERVAL_HOURS` defaults to 24 and accepts 1–168 hours. `QUIET_HOURS` defaults to `22:00-07:00` and uses the worker host's local time. Scheduled records remain dashboard-visible and pending. From the Approval Inbox, select up to 25 eligible reminders and request a batch; the API snapshots the exact text and configured guild/channel into a 15-minute owner approval. Approval creates a distinct single-use grant and outbox row for each message.

The connectors package provides an injected-fetch Discord client restricted to the configured guild/channel and enabled templates. It renders bounded server-side messages and suppresses all mentions. The worker revalidates each consumed grant and exact message before sending. It records an attempt before network I/O; if delivery outcome is ambiguous or the worker restarts mid-send, the item is marked failed for owner review and is not automatically resent. Discord nonce deduplication supplements this durable no-replay behavior.

1. Start PostgreSQL and Redis using the repository quickstart, then apply migrations and seed data.
2. Run connector contract tests with injected mock GitHub and Discord providers.
3. In a disposable integration database, map a fake GitHub PR to a task, ingest a review comment, and verify it appears once with its source URL and untrusted provenance.
4. Repeat the same sync and restart the worker; verify one feedback row and no duplicate activity or notification.
5. Queue a notification during quiet hours, advance the test clock, and verify one delivery after quiet hours.
6. Send Discord interaction fixtures with a valid signature, invalid signature, stale timestamp, wrong owner, and wrong channel. Only the valid owner interaction may reach the existing approval service.
7. Attempt a write without an approval grant; verify denial and audit record. No test uses live credentials.

Run the commands in the repository [Checks section](../../README.md#checks). Integration tests use `DATABASE_URL` and clear mutable test tables, so point them at a disposable database. CI validation requires no live provider credentials.
