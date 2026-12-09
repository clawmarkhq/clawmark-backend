# Contributing to clawmark-backend

Thanks for helping. This is the Clawmark API and worker: control tests with signed evidence packs, the issuer monitor, maker-checker mint and burn, redemption operations and webhooks. The [README](README.md) explains each part and lists the API.

## Setup

Node 22+ and Postgres 16 (no Docker needed).

```bash
npm install
cp .env.example .env
scripts/dev-db.sh          # Postgres on port 54330
npm run migrate
npm run user:create -- you admin
npm run dev                # API on :4330 and the worker loops
```

Most work needs no Stellar keys: leave the `*_SECRET` variables empty and the features that sign report "not configured". To run control tests or settle redemptions you need your own funded **testnet** keys. Never use mainnet keys; the backend refuses to sign on any other network.

## Checks

```bash
npm run typecheck
npm test                   # node:test; no network needed
```

Unit tests need nothing. The API tests in `test/api/` create a throwaway database on a local Postgres (the one from `scripts/dev-db.sh`, or any server named by `TEST_DATABASE_ADMIN_URL`) and drop it afterwards. If no Postgres is reachable they are skipped, and the output says so. CI runs both on every push, with a Postgres service.

## Picking up an issue

1. Comment on the issue before you start.
2. Branch from `main`. One issue per pull request.
3. Keep the change to what the issue asks; open new issues for anything else.

## What a pull request needs

- **Tests** for new logic. Pure functions go in `test/*.test.ts`. Routes and anything that touches the database go in `test/api/`, using the helpers in `test/helpers/`. No test may call the network or sign a transaction.
- **Validation.** Every route parses its input with zod. Errors the caller can fix are `HttpError` with a 4xx status and a plain-English message.
- **Audit.** Anything that changes state on behalf of a user writes to the audit log with `audit()`.
- **Schema changes** go in a new numbered file in `migrations/`. Never edit a migration that has shipped.
- **Webhooks.** New event types go in `EVENT_TYPES` and the README list. Event ids must be stable, so receivers can drop duplicates.
- **Private data.** Cash references, alerts and approvals never go on `/public/*` routes.
- **API changes** update the tables in the README.

## Never commit

`.env`, secret keys, console tokens or database dumps. `.env` is in `.gitignore`; keep it that way.

## Security issues

Don't open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md).
