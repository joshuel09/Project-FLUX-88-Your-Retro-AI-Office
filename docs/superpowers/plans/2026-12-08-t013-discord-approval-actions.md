# T013 implementation plan

1. Add a short-lived owner authorization proof for requests authenticated by the signed Discord callback and configured owner identity.
2. Route `/approval approve` and `/approval reject` through `decideApproval`; use the existing batch queue service for approved Discord notification batches.
3. Cover service proof validation and interaction success, wrong request ID, expiry, duplicate delivery, unauthorized identity, and batch queueing with PostgreSQL integration tests.
4. Run the focused integration suites, workspace typecheck/tests/build, and diff checks; review CodeRabbit feedback and required checks before updating project tracking.
