# T011 Discord signature verification design

## Intent

Verify Discord HTTP interaction signatures before the API parses or acts on a request. Reject malformed headers, invalid signatures, and timestamps more than five minutes from server time.

## Scope

- Add a small server-side verifier in `apps/api/src/integrations/discord-signature.ts`.
- Expose the Discord application public key as optional, format-validated environment configuration for the later interaction route.
- Verify Ed25519 using Node's built-in `node:crypto`, over the timestamp header concatenated with the exact raw request bytes.
- Return a boolean result for invalid key/header formats, stale timestamps, or failed cryptographic verification; never log request content or signature material.
- Add focused tests for valid input, tampered body, missing/malformed headers, stale/future timestamps, and repeated signed requests.

Out of scope: route wiring, payload parsing, owner/guild/channel checks, durable replay prevention, and interaction persistence. T012 handles route and unique interaction-ID deduplication; a repeated fresh signed request remains cryptographically valid until that persistence layer rejects the duplicate.

## Approaches

1. Use Node's built-in Ed25519 verification with a fixed SPKI prefix around Discord's 32-byte application public key. This avoids a dependency and verifies the precise bytes Discord signs.
2. Add a cryptography package. This adds dependency and deployment surface for an operation supported by Node already.
3. Parse and reserialize the JSON before verification. This changes signed bytes and can invalidate legitimate requests, so it is incorrect.

Use approach 1. The existing spec requires raw-body verification and this repository targets Node.js.

## Acceptance

- Valid signature with timestamp within the inclusive five-minute window verifies.
- Altering any raw body byte fails verification.
- Missing or invalid headers, malformed public key/signature hex, unsafe timestamps, and stale/future timestamps fail closed.
- Rechecking the same fresh signed request verifies cryptographically; persistent replay rejection belongs to T012's unique interaction ID record.

## Evidence

- `specs/002-github-discord/tasks.md` T011.
- `specs/002-github-discord/contracts/connectors.md` Discord interaction contract.
- Discord docs: https://docs.discord.com/developers/interactions/overview
