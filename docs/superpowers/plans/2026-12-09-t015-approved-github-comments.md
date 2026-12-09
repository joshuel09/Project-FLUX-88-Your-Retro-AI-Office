# T015 Approved GitHub Comment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver a stored GitHub feedback response only when its exact body and linked target have an owner-approved, consumed grant.

**Architecture:** A response draft becomes one exact GitHub proposal in the worker. The API validates task, agent, artifact and source before creating approval. Dashboard and Discord owner decisions consume the one-use grant into mock or live outbox routing. Live dispatch requires both `GITHUB_CONNECTOR=live` and a `write_enabled` GitHub connector account; the agent still needs explicitly approved `github.write` and `github:write` policy. The generic dispatcher handles mock GitHub actions only and never claims live GitHub rows.

**Tech Stack:** TypeScript, Zod, Drizzle, Vitest, injected Fetch, PostgreSQL outbox.

**Spec:** `specs/002-github-discord/spec.md` (FR-P3-008, FR-P3-011), T015 in `specs/002-github-discord/tasks.md`.

## Global Constraints

- Remote GitHub writes must use the existing policy, exact approval, single-use grant, and outbox path.
- Keep GitHub credentials in server environment configuration; mock remains the default.
- Treat imported feedback as untrusted; derive the write target from its canonical stored source.
- Do not replay a comment POST after an ambiguous network outcome.
- Keep `DATA` read-only by default; owner configuration must add its write tool/scope through the existing policy approval flow before it can propose replies.
- A GitHub connector in `read_only` mode must never call the live writer.

## Review Focus

- Proposal references an artifact/source from another task — reject before approval creation.
- Approved target or body differs from persisted draft — halt before network I/O.
- GitHub POST times out after possible acceptance — record a terminal uncertain failure; do not retry automatically.
- Repository or issue path escapes the configured allowlist — reject before transport.
- Approval is pending, expired, rejected, unconsumed, or already used — no provider call.

---

### Task 1: Bind approval proposals to stored response drafts

**Files:** modify `packages/agents/src/proposals.ts`, `apps/api/src/policy/agent-proposals.ts`; test `apps/api/src/policy/agent-proposals.integration.test.ts`.

- [x] Add tests showing valid linked response drafts create one pending `github_write` approval, while cross-task, wrong-kind, changed-body, and changed-target proposals are rejected.
- [x] Run the API proposal integration test and verify these cases fail because the GitHub draft binding is missing.
- [x] Add a strict GitHub comment action schema and validate its artifact ID, feedback ID, body, task, and target against persisted source records before calling `createApprovalRequest`.
- [x] Rerun the API proposal integration test.

### Task 2: Add an allowlisted GitHub issue-comment writer

**Files:** create `packages/connectors/src/github/writer.ts`; modify `packages/connectors/src/index.ts`; test `packages/connectors/src/github/writer.test.ts`.

- [x] Test exact POST path/body/auth headers, invalid repository/issue rejection, and sanitized authentication/permission/transient errors.
- [x] Run the writer test and verify it fails because the writer does not exist.
- [x] Implement only `POST /repos/{owner}/{repo}/issues/{issue_number}/comments` for configured repositories; disable redirects and mark unreadable success receipts uncertain.
- [x] Rerun the writer test.

### Task 3: Route and dispatch approved GitHub grants

**Files:** modify `apps/api/src/policy/approvals.ts`, `apps/worker/src/outbox.ts`, `apps/worker/src/index.ts`, `packages/config/src/index.ts`; tests in `apps/api/src/policy/approvals.integration.test.ts`, `apps/worker/src/outbox.integration.test.ts`, and `packages/config/src/index.test.ts`.

- [x] Test that consuming an approved `github_write` grant creates one GitHub outbox row bound to the exact approval payload; owner approval routes consume grants from dashboard and Discord paths.
- [x] Test no GitHub call before approval/consumption, exact one-call delivery after approval, revalidation on artifact/source/target/expiry/policy/connector mode, and no retry after ambiguous failure.
- [x] Implement live/mock routing, source/artifact revalidation, one-attempt claim-before-network dispatch, sanitized audit outcomes, periodic uncertain recovery, and startup only with live GitHub config.
- [x] Run the focused API, worker, connector, and config tests.

### Task 4: Verify and close T015

- [x] Run `pnpm typecheck`, `pnpm test`, worker and API integration suites, `pnpm build`, and `git diff --check`.
- [x] Review the final diff for direct provider writes, permission bypasses, secret leakage, and retry hazards.
- [ ] Mark T015 checked, commit with `refs #102`, push, open the linked PR, inspect CI and CodeRabbit feedback, then merge if the reviewed head is clean.
