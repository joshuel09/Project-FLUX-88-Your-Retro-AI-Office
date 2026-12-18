# Project FLUX-88 — Your Retro AI Office

FLUX-88 is a self-hosted, single-owner AI office with a retro dashboard. It is built as a spec-driven pnpm monorepo. See the [platform specification](specs/001-flux-88-platform/) and [technical plan](specs/001-flux-88-platform/plan.md).

## Status

FLUX-88 is **mock-first, with opt-in Claude execution and guarded live connector paths**. It includes a dashboard with nine office areas, 18 configured agent profiles, DOC task delegation, a Memory Vault, and an owner approval inbox. The worker uses the deterministic mock LLM by default; setting the Claude environment variables enables bounded live model calls through the same provider interface.

GitHub feedback sync is currently fixture-backed; the bounded GitHub read client is not wired into a live polling worker. The live GitHub path only posts an exact, owner-approved comment through the grant-bound outbox. That writer also requires the GitHub connector account to be `write_enabled`, but the app has no owner-facing control for changing that mode yet, so live GitHub comments remain unavailable through the supported UI. Discord can deliver exact owner-approved notifications when live mode is configured. Discord interactions use a separate signed endpoint. Trello remains mock-only, and agents have no direct external-action tools. See the [Phase 3 setup and validation guide](specs/002-github-discord/quickstart.md) for requirements and limits.

See the [release gate](docs/release-gate.md) for verified scenarios and limits, and the [Phase 1 demo script](docs/demo-phase-1.md) for a guided walkthrough.

## Run locally

Requirements: Node.js 22+, pnpm 10.18.3, Docker with Compose, and a POSIX shell. No paid credentials are needed for the mock-first demo.

```sh
git clone https://github.com/joshuel09/Project-FLUX-88-Your-Retro-AI-Office.git
cd Project-FLUX-88-Your-Retro-AI-Office
cp env.example .env
set -a
. ./.env
set +a
pnpm install --frozen-lockfile
pnpm db:up
pnpm --filter @flux88/db db:migrate
pnpm --filter @flux88/db db:provision-worker-role
pnpm --filter @flux88/db db:seed
pnpm dev
```

Open [http://localhost:3000](http://localhost:3000). On first run, enter your email and a password with at least 12 characters; that creates the single owner account. The seed adds the 18 agent profiles, budgets, mock connectors, and sample tasks. The default service ports are web `3000`, API `3001`, Postgres `5488`, and Redis `6388`.

`env.example` lists local demo defaults, including a separate worker login. Copying a `.env` file alone does not load overrides into the processes; the commands above export those values in the shell. The worker refuses to start until its login is provisioned after migrations. Before exposing a deployment beyond local demo use, set unique database credentials and generate a new `SESSION_SECRET`. Do not add real credentials to the repository.

To opt into Claude, put `MOCK_LLM=false`, `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, and the model's input/output cost rates in your local `.env`, then restart the app. Cost rates are cents per million tokens and are configured explicitly to avoid stale built-in pricing. The runner reports the resulting estimate rounded up to whole cents. Keep `.env` private; no live key is needed for mock mode.

GitHub and Discord credentials are separate from Claude model credentials. Keep both connectors in mock mode unless you have reviewed the [Phase 3 setup guide](specs/002-github-discord/quickstart.md); live GitHub comment delivery currently has an additional connector-mode enablement gap.

Stop the app with `Ctrl+C`; stop the database services with `pnpm db:down`. Compose keeps its named data volumes unless you remove them separately.

## Checks

```sh
pnpm typecheck
pnpm build
pnpm test
```

Integration tests use the database in `DATABASE_URL` and clear mutable test tables. Point them at a disposable database, not a database with data you need to keep:

```sh
pnpm -r --workspace-concurrency=1 --if-present test:integration
```

Browser tests need the app stack running. Install Chromium and run the release gate with:

```sh
pnpm --dir e2e exec playwright install chromium
pnpm --dir e2e exec playwright test tests/us2-approval-inbox.spec.ts tests/us3-memory-vault.spec.ts tests/us5-dashboard.spec.ts tests/release-gate.spec.ts
```

The complete browser and failure-harness commands, scenario scope, and limits are in the [quickstart guide](specs/001-flux-88-platform/quickstart.md). CI runs those checks on pull requests and pushes to `main`.

## Repository layout

- `apps/web` — Next.js dashboard
- `apps/api` — Hono API, owner sessions, policy and approvals
- `apps/worker` — task orchestration and mock agent runs
- `packages/` — shared core, database, agent profiles, memory, LLM, connector and config code
- `specs/001-flux-88-platform` — product spec, architecture plan, data model and tasks
- `docs/` — implementation notes and demo guides

## Development flow

Start work with a GitHub issue, use a feature branch, and send changes through a pull request that closes the issue. Keep `main` protected; do not commit directly to it.

Codex and Claude Code use the same workflow from
[`.agents/skills/michelle-ai-office-workflow/SKILL.md`](.agents/skills/michelle-ai-office-workflow/SKILL.md).
Claude's generated copy lives at `.claude/skills/michelle-ai-office-workflow/SKILL.md`;
edit the canonical Codex copy and run `python3 scripts/sync-agent-skills.py`.

### Codex and Claude Code quickstart

1. Open this repository in Codex or Claude Code and read `AGENTS.md` and the issue you are
   working on.
2. Load the shared workflow skill: in Codex, select `$michelle-ai-office-workflow`; in
   Claude Code, use `/michelle-ai-office-workflow` or select it from `/skills`.
3. Use the shared issue, feature branch, and pull request workflow. For Spec Kit work, read
   `.specify/agent-compatibility.md` and use the same `specs/` artifacts with the
   agent-specific integration described there.
4. Run checks appropriate to the change and report their results in the pull request. Follow
   the shared skill for review and merge handling.

The skill in `.agents/skills/` is canonical; Claude's `.claude/skills/` copy is generated.
See [`docs/agent-workflows.md`](docs/agent-workflows.md) for discovery behavior and fallback
steps, and the [platform quickstart](specs/001-flux-88-platform/quickstart.md) for detailed
local setup and validation.
