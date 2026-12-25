# Stale memory review behavior

## Current behavior

Memory entries have creation/update timestamps, but there is no automatic stale classification, expiry, or scheduled review queue. Age alone does not hide or delete an entry. The current review action is an explicit owner correction: it records the prior body in `memory_versions`, stores the replacement as a new version, and leaves the entry available to search.

An owner can explicitly revoke an entry to hide it from search while retaining its history. Permanent deletion is a separate explicit owner action that removes entry and version bodies and writes a content-free audit tombstone. The Memory Vault UI warns before this irreversible action.

## Deterministic coverage

`packages/memory/src/service.integration.test.ts` backdates a verified fixture, confirms it remains searchable, corrects it, and asserts that version 1 remains intact while version 2 is searchable. The existing correction/revocation test separately verifies that revocation hides an entry from search while preserving versions.

This defines review behavior without inventing an automatic age threshold or silently removing historical content. A future review queue would need an explicit product rule for what counts as stale and who must act.
