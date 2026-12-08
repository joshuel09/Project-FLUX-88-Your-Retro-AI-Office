# T014 feedback-linked draft artifacts

## Intent

Let the assigned specialist prepare an internal response, follow-up task, or patch draft from linked GitHub feedback. Drafts must retain their source reference and untrusted provenance, survive retries and restarts without duplicates, and remain internal.

## Scope

- Load only linked feedback attached to the task being run and include it as tagged untrusted prompt data.
- Accept bounded structured draft output and verify every feedback ID belongs to that task.
- Store drafts as task artifacts with source feedback ID, canonical source URL, and `untrusted` provenance.
- Enforce one draft of each kind per source feedback using a database unique key.
- Never post a GitHub comment, create a follow-up task, apply a patch, or enqueue external work in T014.

## Approach

Extend the existing artifact row with optional feedback-source fields and a unique `(source_feedback_id, kind)` key for draft artifacts. This keeps drafts visible through the current task artifact API while making retry and restart deduplication a database guarantee. The worker validates generated data and binds source metadata from PostgreSQL rather than trusting model-supplied URLs or provenance.

## Acceptance

- Response, follow-up-task, and patch drafts appear as task artifacts and point to the correct linked feedback record.
- Feedback bodies are bounded and tagged untrusted in the generation prompt.
- Invalid, unlinked, cross-task, malformed, or secret-shaped draft output creates no artifacts.
- Duplicate feedback ingestion, repeated output, retry, and a fresh worker/database connection leave one artifact per feedback and kind.
- No remote GitHub write or task mutation occurs.
