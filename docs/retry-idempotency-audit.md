# Retry side-effect and proposal idempotency audit

**Verified at:** `8a31a9f34c1c561df0141c9f4fa89e584bb946de`.

## Safeguards verified

- **Duplicate queue delivery:** the runner first performs a guarded `ready -> running` transition. A second delivery cannot pass the status gate. Run claims also use a unique `agent_runs.idempotency_key` (`taskId:attempt`). `apps/worker/src/orchestrator/doc.integration.test.ts` verifies a duplicate delivery does not add a run.
- **Approval proposals:** `stageProposedAction` locks the task and run, requires both to still be running, then inserts the proposal, moves the task to `awaiting_approval`, and marks the run succeeded in one transaction. `agent_action_proposals.run_id` is the primary key. The owner approval flow therefore has one durable proposal per run and the task status gate prevents same-attempt reprocessing.
- **Approval intake:** the API locks pending proposal rows and transitions them to accepted or rejected in the same transaction as approval creation. Approval requests use an advisory lock and a unique state-derived `dedupe_key`; the pending proposal cannot be accepted twice after its state changes.
- **External action delivery:** the outbox has unique idempotency and grant constraints. Approval grants are single-use. The GitHub comment dispatcher records uncertain POST results as failed and does not retry them, avoiding a possible duplicate public write. See `apps/worker/src/github-comments.integration.test.ts`.
- **Feedback drafts and memory:** feedback draft artifacts have a unique `(source_feedback_id, kind)` constraint and retry/restart coverage. Memory writes use scoped dedupe hashes and transaction locks.

## Verified gap

Ordinary final text results are inserted by `createArtifact` without an idempotency key. If a worker crashes after that insert but before the run/task completion state is fully committed, startup recovery can launch a new attempt and create a second plain `text` artifact for the same task. The artifacts table only adds a uniqueness constraint for feedback draft kinds. This is a duplicate task effect despite the queue/run and approval safeguards above.

Issue [#135](https://github.com/joshuel09/Project-FLUX-88-Your-Retro-AI-Office/issues/135) tracks making result artifact persistence idempotent and adding a crash-window regression test. Roadmap item 14 remains incomplete until that gap is resolved and verified.
