# T011 Implementation plan

1. Add tests that define the verifier API and prove valid, changed-body, missing/malformed-header, stale/future, and repeated-request behavior.
2. Implement strict input parsing, a five-minute timestamp check, and Node `crypto.verify` for the timestamp plus unmodified raw bytes.
3. Run the focused API tests, API typecheck, and the workspace checks required by the PR workflow.
4. Mark T011 complete in `specs/002-github-discord/tasks.md`, then open the PR for review and CI.
