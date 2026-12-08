# T013 Discord approval actions design

## Intent

Let the configured Discord owner approve or reject one exact pending approval request through the signed interaction endpoint, reusing the approval lifecycle and preserving expiry, idempotency, and audit behavior.

## Scope

- Add `/approval approve <approval_id>` and `/approval reject <approval_id> <reason>` interaction handling.
- Issue a short-lived, single-use owner authorization only after the route has verified the Discord signature, configured owner, guild, and channel; bind the proof to the signed interaction ID, approval request ID, and decision.
- Call `decideApproval` for all state changes. The interaction route must not access grant records or grant handles directly.
- For approved notification batches, use the existing idempotent batch queue service, matching the authenticated approvals API.
- Keep replies ephemeral, bounded, and free of grant identifiers or interaction tokens.

## Approach

Use the existing approval decision service and add a private branded authorization proof for an already-verified Discord owner. This keeps request locking, expiry, repeat-decision behavior, grant creation, and auditing in one place. Requiring the web password through Discord would expose a credential to an external interaction payload; adding another decision implementation would duplicate the security boundary.

## Acceptance

- The configured owner can approve or reject the identified request; rejecting requires a reason.
- Unknown request IDs, expired requests, wrong owner identities, and repeated interaction IDs cannot change another request or create extra grants.
- The interaction route delegates decisions and batch queueing to existing services; it never directly mints or consumes a grant.
- Approval lifecycle audit records identify the Discord decision path without storing tokens or raw payloads.
