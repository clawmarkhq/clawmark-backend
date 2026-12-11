# clawmark-backend

The backend for Clawmark, an open-source issuer control and redemption desk for regulated assets on Stellar. It:

- **runs control tests.** These are scripted freeze, clawback and authorization tests against a live asset. Each run produces an evidence pack: a signed JSON file listing every transaction hash, ledger and timestamp. Its hash is anchored on chain in the control registry contract.
- **monitors the issuer.** It watches the issuer account's signers, thresholds and auth flags, the SAC admin, RWA token roles and the queue's own configuration, and raises an alert on any change.
- **gates mint and burn with maker-checker.** One person files a request and a different person approves it. Only then does the backend sign the transaction.
- **runs redemption operations.** It indexes the on-chain redemption queue and lets operators accept, reject and settle requests. It records the private reference for the off-chain cash payment and publishes redemption-time statistics per asset.
- **serves a REST API and sends webhooks.** Webhooks are signed with HMAC-SHA256 and retried with backoff.

Clawmark is in two other repositories:

- [clawmark-contracts](https://github.com/clawmarkhq/clawmark-contracts): the Soroban redemption queue and control registry.
- [clawmark-frontend](https://github.com/clawmarkhq/clawmark-frontend): the issuer console and the public redemption-times page.

> **Testnet only.** This backend holds signing keys in environment variables so it can run unattended tests on testnet. It refuses to sign on any other network. A production deployment needs a real key-management setup (HSM, KMS or an external signer). That is not part of this MVP.

## Testnet deployment

The backend reads [config/testnet.json](config/testnet.json), a copy of `deployments/testnet.json` from clawmark-contracts.

| What | Address |
| --- | --- |
| Redemption queue | [`CBE6LJIYLTZMVPOKQW2EXFLEKOYHXE3NMPWPCSH6QWYT7YP2MZV6EYTR`](https://stellar.expert/explorer/testnet/contract/CBE6LJIYLTZMVPOKQW2EXFLEKOYHXE3NMPWPCSH6QWYT7YP2MZV6EYTR) |
| Control registry | [`CAVG2HPDRPMEVT2VN7U3OAA75SIZWNG3RP723RPR5PWL567XRR6UAXY3`](https://stellar.expert/explorer/testnet/contract/CAVG2HPDRPMEVT2VN7U3OAA75SIZWNG3RP723RPR5PWL567XRR6UAXY3) |
| CMUSD (classic asset) SAC | [`CAI2L5F4CTKGRNBUNIKIUOU4YESGRRR7RILVIE4YXVKLR3AQAQ3ZJZOI`](https://stellar.expert/explorer/testnet/contract/CAI2L5F4CTKGRNBUNIKIUOU4YESGRRR7RILVIE4YXVKLR3AQAQ3ZJZOI) |
| CMUSD issuer | [`GDLTMYBU2VYL6XYYJOSXHYVQ43F4GJVEGUF7U6QRPFOIUZPRZAADKK63`](https://stellar.expert/explorer/testnet/account/GDLTMYBU2VYL6XYYJOSXHYVQ43F4GJVEGUF7U6QRPFOIUZPRZAADKK63) |
| CMFUND (OpenZeppelin RWA) token | [`CACWZ5PLTGCSUHUZTSZ6MC3LUZAF6ZUGX3TP7APKK3XKWFAGZBIUBFSU`](https://stellar.expert/explorer/testnet/contract/CACWZ5PLTGCSUHUZTSZ6MC3LUZAF6ZUGX3TP7APKK3XKWFAGZBIUBFSU) |
| Queue admin | `GD3JQM7E3GWU6LX25GASEWL5PFHVQH3ETNTYK6D5FMRLCXSHG3YZKAFZ` |
| Operator | `GCXTDSVY3VYRGLL2GVO3YQFUUIZCGTEAIRXEGXBDQZTZNTAVJ6ND6CWJ` |
| Attester (signs evidence packs) | `GAFUSCZPMRSSTB2ZCZY3WMCV75XFHZONB7O43SNXM5THO7MY32R3WG4R` |
| Control-test holder | `GANMGBNEBL7GP5DF7M3EWR6XIUCBZE4KTSPZFDPKSGLTK3EC22XKXAEQ` |

CMUSD and CMFUND are **test assets with no value**. Every testnet settlement records a cash reference marked as a test reference. No money moves.

## How it works

```
                 ┌──────────────── Stellar testnet ─────────────────┐
                 │  redemption queue   control registry   CMUSD SAC  │
                 │  CMFUND (OZ RWA)    issuer account               │
                 └──────▲──────────────────▲────────────────▲────────┘
          signed txs    │        getEvents │      getLedgerEntries
                 ┌──────┴──────────────────┴────────────────┴────────┐
                 │ clawmark-backend                                  │
                 │  API (Fastify)        worker loops                │
                 │  ├ public routes      ├ event indexer      6 s    │
                 │  └ console routes     ├ issuer monitor    15 s    │
                 │                       ├ overdue sweep     60 s    │
                 │                       └ webhook delivery   5 s    │
                 └──────┬───────────────────────────────┬────────────┘
                        │                               │
                    Postgres                     your webhook URLs
```

- **Event indexer** ([src/services/indexer.ts](src/services/indexer.ts)): one `getEvents` filter covers the queue, the registry and both asset contracts, and a cursor is stored in Postgres. Since CAP-67, classic operations such as `SetTrustLineFlags`, `Clawback` and payments emit the same events as their SAC calls. That means freezes and clawbacks done outside Clawmark are seen too.
- **Issuer monitor** ([src/services/monitor.ts](src/services/monitor.ts)): it takes a snapshot of each target and diffs it with the last one. Losing the ability to freeze or claw back, or any change to signers, thresholds, the SAC admin, token roles or the queue admin, is **critical**. Other changes are **warnings**.
- **Control tests** ([src/services/controlTests.ts](src/services/controlTests.ts)):
  - **CMUSD (classic asset):** the test freezes the holder's trustline, then shows that the frozen holder can't send and an unauthorized holder can't receive. Both are real failing transactions with the expected result codes. It then unfreezes the trustline and shows the holder can send again. Last, the registry runs an atomic freeze, unfreeze and seize check and records the result on chain.
  - **CMFUND (RWA token):** the test freezes the holder, simulates a transfer and expects error `#302`, unfreezes, and simulates a transfer that should succeed. Simulated steps are labelled `"simulated": true` in the pack. The registry run is the on-chain proof for this asset.
- **Redemptions** ([src/services/redemptions.ts](src/services/redemptions.ts)): holders request redemption on chain, so their tokens sit in escrow in the queue contract. Operators accept, reject or settle through this API. Settling burns the escrowed tokens and puts the SHA-256 of the cash reference on chain. The plain reference stays in Postgres, and only operators can see it.
- **Maker-checker** ([src/services/approvals.ts](src/services/approvals.ts)): maker ≠ checker is enforced in code and by a database check constraint. For CMUSD, mint calls SAC `mint` and burn calls SAC `clawback`. For CMFUND, they call the token's `mint` and `burn` with the operator role.

## Evidence packs

A pack is canonical JSON: keys are sorted at every level and bigints are written as strings. The signature covers the SHA-256 of that JSON without the `signature` field, and it is an Ed25519 signature made with the attester's Stellar key. The registry's `attach_evidence(run_id, hash, uri)` writes the hash and URI on chain. It can be written only once per run and only by the run's attester.

```json
{
  "schema": "clawmark.evidence/v1",
  "network": "testnet",
  "test_id": 1,
  "asset": { "id": "CMUSD", "kind": "StellarAsset", "contract": "CAI2…", "issuer": "GDLT…" },
  "steps": [
    { "name": "freeze", "expected": "success", "passed": true, "simulated": false,
      "tx_hash": "ab41…", "ledger": 6101246, "closed_at": "…" }
  ],
  "registry_run": { "contract": "CAVG…", "run_id": "2", "tx_hash": "4246…", "passed": true },
  "summary": { "passed": true, "failed_steps": [] },
  "signature": { "algorithm": "ed25519-sha256", "signer": "GAFU…", "hash": "e16e…", "value": "<base64>" }
}
```

Packs from the testnet runs are committed in [evidence/testnet/](evidence/testnet/):

| Test | Asset | Registry run | Pack | `attach_evidence` tx |
| --- | --- | --- | --- | --- |
| 1 | CMUSD | 2 | [`e16e24b6…`](evidence/testnet/e16e24b633b2348721d01e9cc2c4ed28ca9fb16c8e6117546ae9a578be2c582b.json) | [`4dee26f6…`](https://stellar.expert/explorer/testnet/tx/4dee26f6a63426247f5cb3f3ee30f91ae944c1baa417cdb246fb677d26f9d3a0) |
| 2 | CMFUND | 3 | [`6a277b35…`](evidence/testnet/6a277b35aa47b01062af1911987e10874e2a939eb979e0d46824333228556ef7.json) | [`cb49442f…`](https://stellar.expert/explorer/testnet/tx/cb49442fe54c54c69a01a6f2f1f4cfb52d296c008f148a0bcf02376e5f9f6d7f) |

To verify one:

```sh
npm run evidence:verify -- evidence/testnet/e16e24b633b2348721d01e9cc2c4ed28ca9fb16c8e6117546ae9a578be2c582b.json
```

This recomputes the hash, checks the signature, then looks up every transaction on the network and checks that it succeeded or failed the way the pack says. Stellar RPC keeps about a week of history on testnet. Older transactions are reported as outside RPC retention, so check those on a block explorer.

## Setup

You need Node 22+, Postgres 16 and a funded set of testnet keys. The deploy script in clawmark-contracts creates the keys.

```sh
npm install
cp .env.example .env        # then fill in the testnet secrets

# Postgres on port 54330 (no Docker needed): scripts/dev-db.sh does the next three lines
initdb -D ../.pgdata -U clawmark --auth=trust
pg_ctl -D ../.pgdata -o "-p 54330 -k ../.pgdata -c listen_addresses=localhost" -l ../pg.log start
createdb -h localhost -p 54330 -U clawmark clawmark

npm run migrate
npm run user:create -- ada admin
npm run user:create -- mara maker
npm run user:create -- chidi checker
npm run user:create -- obi operator,viewer

npm run dev                 # API on :4330 plus worker loops
npm test                    # unit tests, plus API tests if a local Postgres is reachable
```

`user:create` prints the user's console token once. Only its SHA-256 is stored.

Ports: the API listens on **4330** and the frontend runs on **3330**. CORS allows `CORS_ORIGINS` (default `http://localhost:3330`).

### Command-line tools

| Command | What it does |
| --- | --- |
| `npm run control:run -- CMUSD [amount]` | Runs one control test and prints the result |
| `npm run evidence:verify -- <file or URL>` | Verifies an evidence pack |
| `npm run testnet:activity -- request <holder#> <asset> <amount>` | Files a redemption from one of Clawmark's own test holders |
| `npm run testnet:activity -- cancel <holder#> <id>` | Cancels a holder's open request |
| `npm run testnet:activity -- balance <holder#>` | Shows a test holder's balances |
| `WEBHOOK_SECRET=… npm run webhook:receive -- [port]` | Local receiver that verifies signatures and prints deliveries |

## API

Machine-readable spec: [docs/openapi.yaml](docs/openapi.yaml) (OpenAPI 3.0). A test fails if a route is added to the code without being added to the spec.

Console routes need `Authorization: Bearer cmk_…`. The `admin` role passes every role check.

### Public (no auth)

| Method | Path | Returns |
| --- | --- | --- |
| GET | `/health` | Network and latest ledger |
| GET | `/public/overview` | Contracts and assets (assets carry `test_asset: true` on testnet) |
| GET | `/public/redemption-times` | Per asset: median, p90 and max settle time, on-time rate, counts, on-chain stats and policy |
| GET | `/public/redemptions?asset=&limit=` | Recently settled redemptions, newest first, limit 100 at most. An unknown `asset` is a 404 |
| GET | `/public/control-tests?asset=` | Finished control tests with evidence links |
| GET | `/public/evidence/:sha256.json` | An evidence pack by hash |

What the public endpoints leave out, and `test/api/public*.test.ts` checks it: the holder's `payout_ref`, plain cash references, alerts, approvals, user names, and control tests that are still running or ended in an error. Only the hash of a cash reference is shown, and it is already on chain.

### Console

| Method | Path | Role |
| --- | --- | --- |
| GET | `/api/me`, `/api/overview`, `/api/assets` | any |
| GET | `/api/redemptions?status=&asset=`, `/api/redemptions/:id` | operator, viewer |
| POST | `/api/redemptions/:id/accept` | operator |
| POST | `/api/redemptions/:id/reject` `{reason}` | operator |
| POST | `/api/redemptions/:id/settle` `{cash_ref, rail}` | operator |
| POST | `/api/redemptions/:id/sync` | operator |
| GET | `/api/control-tests`, `/api/control-tests/:id` | any |
| POST | `/api/control-tests` `{asset, amount?}` | operator |
| GET | `/api/monitor` | any |
| POST | `/api/monitor/poll` | operator |
| GET | `/api/alerts?open=1` | any |
| POST | `/api/alerts/:id/ack` | operator |
| GET | `/api/approvals?status=` | any |
| POST | `/api/approvals` `{asset, action, target, amount, reason}` | maker |
| POST | `/api/approvals/:id/approve` `{note?}`, `/api/approvals/:id/reject` `{note?}` | checker (not the maker) |
| GET/POST | `/api/webhooks` `{url, event_types}` | admin |
| POST | `/api/webhooks/:id/rotate-secret` (new secret shown once; old one also signs for 24 hours) | admin |
| DELETE | `/api/webhooks/:id` | admin |
| GET | `/api/webhooks/:id/deliveries` | admin |
| POST | `/api/webhooks/deliveries/:id/retry` (failed deliveries only) | admin |
| POST | `/api/webhooks/test` | admin |
| GET | `/api/events?source=&before=&limit=` | any |
| GET | `/api/audit?before=&limit=`, `/api/users` | admin |

`/api/events` and `/api/audit` return newest first, 100 rows by default and 200 at most. To get the next page, pass the `id` of the last row you received as `before`.

Amounts in `/api/approvals` are base units: CMUSD and CMFUND both have 7 decimals. A cash reference passed to `settle` is never returned by public routes.

## Webhooks

Event types:

- `redemption.requested`, `.accepted`, `.settled`, `.rejected`, `.cancelled`, `.reclaimed`, `.seized`, `.overdue`
- `control_test.completed`
- `issuer.config_changed`
- `asset.control_event`
- `approval.requested`, `.rejected`, `.executed`, `.failed`

Subscribe with `"*"` for all of them.

Each delivery is a POST:

```
Clawmark-Signature: t=1765000000,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>

{"id":"redemption:3:settled","type":"redemption.settled","created_at":"…","data":{…}}
```

To verify a delivery in Node:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(secret, rawBody, header, toleranceSecs = 300) {
  const pairs = header.split(",").map((p) => p.split("=", 2));
  const t = Number(pairs.find(([k]) => k === "t")?.[1]);
  if (!t || Math.abs(Date.now() / 1000 - t) > toleranceSecs) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  // During a secret rotation the header has two v1 values; accept either.
  return pairs
    .filter(([k]) => k === "v1")
    .some(([, v]) => {
      const given = Buffer.from(v ?? "", "hex");
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
}
```

Verified examples for other languages are in [docs/receivers/](docs/receivers/): [Python](docs/receivers/python.py) (with a small receiver you can run) and [Ruby](docs/receivers/ruby.rb). Each is standard library only and handles the rotation case.

### Rotating a secret

`POST /api/webhooks/:id/rotate-secret` returns a new secret, shown once. For the next 24 hours each delivery carries two `v1` signatures, one per secret. Deploy the new secret to your receiver at any point in that window; a receiver that follows the example above accepts a header signed by either. After 24 hours only the new secret signs.

`id` is stable, so a receiver can drop duplicates. A failed delivery is retried with exponential backoff, up to 8 attempts.

## Layout

```
src/
  index.ts            server + worker entry
  worker.ts           background loops
  config.ts           env and deployment file
  db.ts               Postgres pool, migrations, audit log
  evidence.ts         pack hashing, signing, verification
  stellar/            RPC helpers (invoke, simulate, classic submit), ScVal args
  services/           control tests, monitor, indexer, redemptions, approvals, webhooks
  api/                Fastify server, auth, public and console routes
  cli/                command-line tools
migrations/           SQL schema
evidence/testnet/     signed packs from testnet runs
test/                 unit tests (node:test)
```

## License

MIT. See [LICENSE](LICENSE).
