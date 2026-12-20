# Task assignment change audit

**Verified at:** `9674f1f6b58117903eafbe14e93d04f8e916b74f`.

## Reassignment before a run starts

Agent-run queue jobs contain only a task ID. `runAgentTask` loads the current task and assignee when the job starts. A task reassigned while still ready is therefore picked up under its new assignee by the existing queued job. The API does not add another job for a ready task; retries and restart reconciliation also enqueue by task ID.

## Reassignment during an active run

The owner patch route and `updateTaskFields` accept assignee changes without restricting task status. Once `runAgentTask` has loaded a running task, it retains that agent ID for the run. The normal text-result path does not verify that the assignee is still the same before saving the artifact and completing the task. A successful old-agent result can therefore complete a task after its assignee was changed.

Proposal staging does verify the current assignee while locking the task and run. If it changed, staging fails. The runner's `proposal_rejected` handling sees the changed assignee and returns without retrying, but it does not transition the task or enqueue a run for the new assignee; the task can remain running until restart recovery.

No existing test covers reassignment while a run is queued or active. The product spec does not define whether an active run should be canceled, allowed to finish, or blocked and restarted.

Issue [#145](https://github.com/joshuel09/Project-FLUX-88-Your-Retro-AI-Office/issues/145) tracks that policy and consistent implementation. Roadmap item 17 remains open until the behavior is defined and covered by deterministic tests.
