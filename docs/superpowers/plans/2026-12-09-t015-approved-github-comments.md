# T015 Approved GitHub Comment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver a stored GitHub feedback response only when its exact body and linked target have an owner-approved, consumed grant.

**Architecture:** Reuse the existing proposal intake and approval service. Validate the proposal against a persisted response artifact and feedback source, route the consumed grant to a GitHub outbox row, and use a bounded allowlisted GitHub writer from a worker dispatcher that records an attempt before network I/O.

**Tech Stack:** TypeScript, Zod, Drizzle, Vitest, injected Fetch, PostgreSQL outbox.

**Spec:** `specs/002-github-discord/spec.md` (FR-P3-008, FR-P3-011), T015 in `specs/002-github-discord/tasks.md`.

## Global Constraints

- Remote GitHub writes must use the existing policy, exact approval, single-use grant, and outbox path.
- Keep GitHub credentials in server environment configuration; mock remains the default.
- Treat imported feedback as untrusted; derive the write target from its canonical stored source.
- Do not replay a comment POST after an ambiguous network outcome.

## Review Focus

- Proposal references an artifact/source from another task — reject before approval creation.
- Approved target or body differs from persisted draft — halt before network I/O.
- GitHub POST times out after possible acceptance — record a terminal uncertain failure; do not retry automatically.
- Repository or issue path escapes the configured allowlist — reject before transport.
- Approval is pending, expired, rejected, unconsumed, or already used — no provider call.

---

### Task 1: Bind approval proposals to stored response drafts

**Files:** modify `packages/agents/src/proposals.ts`, `apps/api/src/policy/agent-proposals.ts`; test `apps/api/src/policy/agent-proposals.integration.test.ts`.

- [ ] Add tests showing valid linked response drafts create one pending `github_write` approval, while cross-task, wrong-kind, changed-body, and changed-target proposals are rejected.
- [ ] Run the API proposal integration test and verify these cases fail because the GitHub draft binding is missing.
- [ ] Add a strict GitHub comment action schema and validate its artifact ID, feedback ID, body, task, and target against persisted source records before calling `createApprovalRequest`.
- [ ] Rerun the API proposal integration test.

### Task 2: Add an allowlisted GitHub issue-comment writer

**Files:** create `packages/connectors/src/github/writer.ts`; modify `packages/connectors/src/index.ts`; test `packages/connectors/src/github/writer.test.ts`.

- [ ] Test exact POST path/body/auth headers, invalid repository/issue rejection, and sanitized authentication/permission/transient errors.
- [ ] Run the writer test and verify it fails because the writer does not exist.
- [ ] Implement only `POST /repos/{owner}/{repo}/issues/{issue_number}/comments` for configured repositories.
- [ ] Rerun the writer test.

### Task 3: Route and dispatch approved GitHub grants

**Files:** modify `apps/api/src/policy/approvals.ts`, `apps/worker/src/outbox.ts`, `apps/worker/src/index.ts`, `packages/config/src/index.ts`; tests in `apps/api/src/policy/approvals.integration.test.ts`, `apps/worker/src/outbox.integration.test.ts`, and `packages/config/src/index.test.ts`.

- [ ] Test that consuming an approved `github_write` grant creates one GitHub outbox row bound to the exact approval payload.
- [ ] Test no GitHub call before approval/consumption, exact one-call delivery after approval, revalidation halt on altered source/body/target/expiry/permissions, and no retry after ambiguous failure.
- [ ] Implement connector routing, source/artifact revalidation, one-attempt claim-before-network dispatch, sanitized audit outcomes, and worker startup only when live GitHub config is valid.
- [ ] Run the focused API, worker, connector, and config tests.

### Task 4: Verify and close T015

- [ ] Run `pnpm typecheck`, `pnpm test`, worker and API integration suites, `pnpm build`, and `git diff --check`.
- [ ] Review the final diff for direct provider writes, permission bypasses, secret leakage, and retry hazards.
- [ ] Mark T015 checked, commit with `refs #102`, push, open the linked PR, inspect CI and CodeRabbit feedback, then merge if the reviewed head is clean.
