# T012 Discord interaction route design

## Intent

Receive Discord HTTP interactions safely and execute a small allowlist of owner task and approval lookup commands. Reject invalid identity, signatures, and duplicate interaction IDs before a command can change state.

## Scope

- Add `POST /api/v1/discord/interactions` with a bounded body.
- Verify signature and freshness against exact raw bytes before parsing JSON.
- Answer Discord's signed PING handshake.
- For commands, require the configured application public key, owner ID, guild ID and channel ID; reject missing configuration.
- Persist only the interaction ID and lifecycle state, using the existing unique index, before delegating work.
- Support task status/pause and approval status commands through existing database services. Keep responses short, ephemeral, and mention-safe.
- Audit only safe result codes and identifiers; never store interaction tokens or raw bodies.

Out of scope: Discord command registration, approval approve/reject actions (T013), arbitrary task creation/field edits, and outbound Discord responses.

## Approach

Use the existing Hono app, signature verifier, `discord_interactions` unique key, `getTask` / `transitionTask` services, and `getApproval` service. Do not add a command framework or new dependency. Signature checks run before JSON parsing; a verified, owner-authorized command claims its interaction ID before service execution. Duplicate IDs receive a no-op response. T013 will add approval decisions through the exact existing approval lifecycle.

## Acceptance

- Signed PING returns PONG; invalid signatures return 401.
- Missing callback config, invalid body/command, wrong owner/guild/channel, and duplicates cannot trigger task or approval actions.
- Valid owner task and approval lookups reach their existing services; task pause uses the guarded transition service.
- No interaction token or raw body is persisted or audited.
- Replay prevention survives API restarts through the unique database key.
