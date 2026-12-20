# Task deadline behavior audit

**Verified at:** `ab18d705e765090ca5d803411e1bcff9d448c467`.

## Implemented behavior

Task deadlines are stored in PostgreSQL, returned through task APIs, and can be changed by the owner through the task patch route. The shared requirement FR-012 says that task deadlines persist across restarts.

The worker runner and queue code do not inspect the deadline field. It is not passed into provider completion, and no deadline-expiry transition, notification, cancellation, or retry rule is implemented. There is no test for a deadline passing while a provider request is active.

## Requirement gap

The current specification does not say what an expired deadline means for queued, running, blocked, or approval-waiting tasks. In particular, it does not establish whether an active provider call should be aborted or allowed to finish. Adding a test that assumes either outcome would invent product behavior.

Issue [#139](https://github.com/joshuel09/Project-FLUX-88-Your-Retro-AI-Office/issues/139) tracks defining and implementing deadline semantics. Roadmap item 15 remains open until that behavior is specified and tested.
