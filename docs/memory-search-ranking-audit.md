# Memory search ranking audit

## Current ranking behavior

Keyword search applies PostgreSQL English full-text search to the entry title and body. It returns matching, readable, non-revoked entries ordered by `ts_rank` descending. Semantic search applies cosine similarity to the stored embedding and orders by `1 - distance` descending. In Phase 1, these semantic embeddings come from the deterministic mock bag-of-tokens embedder.

Category, visibility scope, project, and revocation are filters; they are not score boosts. The current score does not include verification status, confidence, or recency. Equal scores have no explicit secondary ordering, so their relative order is unspecified.

## Deterministic quality fixture

`packages/memory/src/service.integration.test.ts` creates three isolated owner-visible shared entries:

| Fixture | Query overlap | Expected position |
|---|---|---|
| Quasarops terminal monitor | All query terms | First for keyword and semantic search |
| Quasarops notes | One query term | Below the exact match |
| Database replication checklist | No query terms | Omitted by keyword search; last in this small semantic set |

The test verifies keyword match membership and score order, semantic score order, and placement of the unrelated fixture. Unique fixture vocabulary prevents unrelated records in the suite from affecting the result.

## Limits of the audit

This checks a small deterministic relevance case; it is not a broad user relevance benchmark. The mock embedder tests lexical overlap, not production embedding quality. There is no product requirement that verified, higher-confidence, or newer entries rank first, so this audit records their absence from scoring without treating that as a defect. Equal-score ordering remains unspecified and should be revisited if stable pagination or reproducible tie order becomes a requirement.

## CI

CI runs the memory integration test through the workspace integration step (`pnpm -r --workspace-concurrency=1 --if-present test:integration`), which invokes `packages/memory`'s `test:integration` script.
