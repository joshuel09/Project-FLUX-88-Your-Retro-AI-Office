# Untrusted memory provenance audit

## Verified runtime behavior

- `apps/worker/src/runner/memory.ts` serializes each retrieved memory entry with its `verificationStatus` and source attribution, then wraps the serialized entries in an `untrusted-data` prompt frame.
- `apps/worker/src/runner/index.ts` treats retrieved untrusted memory as a taint signal when persisting agent memory writes. Provider proposals marked verified are downgraded to untrusted when they were derived in a run that used untrusted memory.
- `apps/worker/src/runner/memory.integration.test.ts` now covers an untrusted shared-memory entry reaching the prompt and a derived agent memory write remaining untrusted.

## Verified gap

The ordinary text result artifact stores only task, agent, kind, title, content, and simulated state. It does not retain source-memory IDs, source attribution, or a trust status. The task detail API/UI therefore cannot render that provenance for generic result artifacts. GitHub feedback draft artifacts have separate source fields and a database constraint that requires them to be marked untrusted.

Roadmap item 24 is not complete until generic task artifacts preserve the relevant source provenance. Follow-up issue [#161](https://github.com/joshuel09/Project-FLUX-88-Your-Retro-AI-Office/issues/161) tracks that gap and should coordinate with roadmap item 25.

## Scope note

Prompt framing labels retrieved memory as untrusted input even when an entry's verification status is `verified`; the serialized status remains available to the provider. This framing is a prompt-injection boundary, while the entry status is the memory system's trust classification. They are distinct signals.
