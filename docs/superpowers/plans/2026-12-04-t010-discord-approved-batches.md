# T010: Owner approved Discord batches

## Goal

Deliver scheduled Discord notifications only after an owner has approved the exact, time-limited batch and its configured destination. Bind the delivery to the existing approval grant and outbox, and persist per-message delivery state across worker restarts.

## Existing constraints

- `approval_requests` binds action, target, payload and expiry; owner decisions create single-use grants.
- `notifications` already stores batch/request/expiry references and durable attempt/result fields.
- `outbox` is currently mock-only, and the worker role cannot write approvals or grants.
- Discord client is template-only, allowlisted, mention-suppressed and nonce-enabled.
- Approval grants are currently one per request. Phase 3 data-model text says each message binds to its own grant, so implementation must preserve single-use semantics and cannot silently reuse a grant for independent message deliveries.
- External calls cannot be transactionally rolled back. A delivery marked `attempting` before the call must not be blindly retried after an ambiguous crash/timeout; surface uncertain status for owner review.

## Execution

1. Add failing tests for exact batch binding, unapproved/expired/altered rejection, and restart/duplicate behavior.
2. Add the smallest trusted owner/API path to prepare a batch from eligible server-generated notification records; reject arbitrary body/destination input and prevent agent-created communication requests.
3. Bind approval and notification records transactionally, then enqueue only owner-approved, unexpired, exact grant-bound outbox actions.
4. Add worker dispatch that validates the immutable batch against persisted notifications and current configured destination before using the existing Discord client. Persist each attempt and provider receipt; ambiguous attempts halt for review rather than blind resend.
5. Keep mock mode the default and preserve fail-closed live configuration until the complete dispatch path is covered.
6. Run focused tests, worker/API/database tests, typecheck/build and diff checks; update task checklist and project memory with verified outcomes.
7. Open a PR closing issue #92; review checks and auto-merge only if all required checks pass, following the user's standing instruction.

## Out of scope

Discord interactions, GitHub writes, user-authored arbitrary messages, and any unrelated approval UI redesign.
