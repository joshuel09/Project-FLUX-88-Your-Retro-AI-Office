# T012 Implementation plan

1. Add PostgreSQL integration tests for signed PING, invalid signature, wrong identity, valid task/approval commands, and duplicate interaction IDs.
2. Add the bounded signed callback route; parse only after signature verification and claim authorized IDs before service calls.
3. Mount the route publicly with the existing app middleware, skipping the misleading session-owner mutation audit for this connector route.
4. Run focused API integration tests where PostgreSQL is available, then workspace typecheck, unit tests, build, and diff checks.
5. Mark T012 complete, open a PR closing issue #96, review any CodeRabbit findings, and merge after the latest CI and review state are clear.
