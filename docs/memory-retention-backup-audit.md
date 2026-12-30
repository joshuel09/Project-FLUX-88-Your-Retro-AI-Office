# Memory retention and database recovery audit

**Reviewed:** 2026-12-30
**Repository baseline:** `a4ad3a6ee5e411719fc9aff4048849c56a60b0d4`
**Tracking:** [Issue #172](https://github.com/joshuel09/Project-FLUX-88-Your-Retro-AI-Office/issues/172)

## Findings

| Area | Implemented behavior | Limit |
|---|---|---|
| Active and old entries | Memory rows have created/updated timestamps. Age alone does not hide or delete an entry. | No memory expiry field, scheduled purge, retention duration, or review queue was found. |
| Corrections | A correction appends a `memory_versions` row and leaves prior versions available. | Versions remain until the parent entry is permanently deleted; no age-based pruning is implemented. |
| Revocation | Owner/author revocation sets `revoked_at`; search excludes revoked rows while entry detail and versions remain. | Revocation has no expiry or automatic cleanup. |
| Permanent deletion | Explicit owner deletion removes the entry and cascades its version bodies. It removes reciprocal conflict links and appends a tombstone with actor, entry ID, and fixed `owner_confirmed` reason. The operation is transactional and rolls back if the tombstone cannot be written. | Earlier append-only audit events remain. Correction audit events retain their change note, so deleting a memory entry does not erase those notes. The app cannot claim deletion from external backups or privileged database copies. |
| Audit retention | Audit rows are append-only in the application schema. | No audit retention or purge policy was found. |
| Local database persistence | Docker Compose stores Postgres data in a named volume. README says `pnpm db:down` leaves named volumes in place. | A surviving local volume is not a backup. No repository backup job, backup command, restore procedure, or restore exercise was found. |
| Production recovery | — | Production backup coverage, encryption, access controls, retention, monitoring, RPO, and RTO cannot be verified from this repository. |

## Evidence

- `packages/db/src/schema/index.ts`: memory entry timestamps and `revoked_at`; memory versions reference entries with `ON DELETE CASCADE`; audit rows are modeled separately.
- `packages/memory/src/service.ts`: correction, revocation, and transactional permanent deletion behavior.
- `docs/memory-stale-review.md`: age alone does not expire entries and corrections preserve earlier versions.
- `packages/memory/src/service.integration.test.ts`: stale entries remain searchable; revocation retains versions; deletion removes entry/version bodies and leaves a content-free tombstone; delete rollback preserves the entry when the audit insert fails.
- `infra/docker-compose.yml` and `README.md`: local named data volumes and local startup/shutdown commands. These do not establish a backup or restore capability.
- `specs/001-flux-88-platform/contracts/api.md`: application backup/export/import routes are not part of the API contract.

## Decisions still needed

This repository does not establish a retention period or operational recovery policy. Before a deployment can claim managed recovery, its owner/operator must decide and document:

1. Retention expectations for active entries, revoked entries, version bodies, and audit events, including how deletion requests interact with retained audit change notes.
2. Backup scope, frequency, encryption and key handling, access, off-host storage, retention, monitoring, and failure escalation.
3. Recovery point and recovery time objectives, plus how restore interacts with schema migrations and entries deleted after a backup was taken.
4. A restore exercise against an isolated database, with checks for entries, versions, audit relationships, permissions, and search readiness.

These are open operational/product decisions, not current application guarantees. Roadmap item 47 tracks a local backup/restore exercise; it should use a disposable database because integration tests truncate mutable tables.

## Status

**Review complete; operational backup/restore procedure unavailable in the repository.** No retention interval or production backup coverage is inferred from local volume persistence.
