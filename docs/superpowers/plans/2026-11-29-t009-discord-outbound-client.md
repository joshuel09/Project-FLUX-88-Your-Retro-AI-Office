# T009 Discord Outbound Client Implementation Plan

**Goal:** Add an injected-fetch Discord message client restricted to the configured guild/channel and enabled server-defined templates, with bounded requests, duplicate nonce protection, deadlines, and typed provider errors.

**Architecture:** Add one client under `packages/connectors/src/discord/client.ts`, export its public API from the connector package root, and test the HTTP contract using injected fetch only. Keep durable approval, outbox, quiet-hours, and retry decisions in the worker/API layers; this client does not authorize a send.

**Tech Stack:** TypeScript, standard Fetch API, Vitest.

**Spec:** `specs/002-github-discord/{spec.md,tasks.md,contracts/connectors.md}` (T009, FR-P3-006, FR-P3-010, FR-P3-012).

## Global Constraints

- Only the configured guild/channel is a valid notification destination.
- Only explicitly enabled `task_update` and `review_reminder` templates can be sent.
- Messages are rendered from typed server data, capped at Discord's 2,000 character content limit, and disable all mentions.
- Discord credentials remain injected server-side; provider errors never include tokens or raw provider payloads.
- T009 sends one message only; T010 remains the only caller responsible for exact owner-approved batch dispatch through single-use grants.
- Provider nonce dedupe is time-limited; durable dedupe remains the caller's responsibility.

## Review Focus

- Mismatched guild/channel or disabled templates: reject before fetch.
- Unsafe/oversized template fields and invalid source URLs: reject before fetch.
- 401, 403, 429, malformed success payload and network/deadline failures: map to typed errors without raw response leakage.
- Repeated idempotency key: send Discord nonce with `enforce_nonce`, but do not claim durable exactly-once delivery beyond Discord's short nonce window.
- Outbound body: assert `allowed_mentions.parse` is empty and no caller-controlled fields are forwarded.

## Tasks

### 1. Implement and verify the client

- [x] Add injected-fetch contract tests for destination/template denial, request shape, bounded template rendering, idempotency nonce, deadlines, and typed auth/permission/rate-limit/transient errors.
- [x] Run the new contract tests and confirm they fail because the client API is absent.
- [x] Implement the smallest client API and typed errors to pass the contract tests.
- [x] Export the public client API and document the fixed destination, templates, and nonce limitation.
- [x] Run connector tests, workspace typecheck/build/test suites, and inspect the final diff.
- [ ] Commit, open PR closing issue #90, review, and merge after required checks pass.

## Execution Ledger

- Issue #90 created and moved to In Progress on project board #4.
- Worktree: `/Users/josusama/.codex/worktrees/t009-discord-client`, branch `feature/issue-90-t009-discord-client`, base `4b2c924`.
- TDD evidence: contract tests first failed because `client.ts` was absent; later task-board link assertions failed before adding the configured internal link.
- Verification: connector suite 17 passed; config 9 passed; full workspace typecheck, build and unit suite passed; `git diff --check` passed.
- Scope review: no live Discord sends or worker dispatch integration; current config stays fail-closed pending T010.
- **Ruling:** Discord's nonce plus `enforce_nonce` is used as provider-side short-window duplicate protection; its documented duration is only a few minutes, so durable dedupe must remain in T010's outbox. Cost if wrong: retried messages beyond Discord's nonce window may duplicate unless T010 reconciles uncertain attempts.
