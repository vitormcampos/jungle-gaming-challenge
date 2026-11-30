# Distributed Wagering Processor

A NestJS/Bun service that processes wagers over HTTP and SQS. PostgreSQL stores wallet balances, the append-only ledger, idempotency keys, Inbox and Outbox. See [ARCHITECTURE.md](ARCHITECTURE.md) for the design and [docs/specs/README.md](docs/specs/README.md) for the implementation plan.

The API has no authentication. Before exposing it publicly, attach an external OIDC/provider identity guard to `WageringController`.

## Run locally

```bash
bun install
cp .env.example .env
docker compose up -d
bun run migration:up
bun run start:dev
```

Requires Bun 1.x and Docker Compose. Compose provides PostgreSQL at `localhost:5432` and MiniStack at `http://localhost:4566` by default. To use your own PostgreSQL container, point `DATABASE_URL` at an existing development database and start only `docker compose up -d ministack`. Migrations live in `db/migrations/`, are registered in `db/postgres.config.ts`, and do not run on startup. Use `docker compose down` to stop services while preserving named volumes; `docker compose down -v` deletes persisted local state. The initial `migration:down` also drops financial tables.

The app creates the command, dead-letter and event queues when configured with a local SQS endpoint. On AWS, provision them before starting the app: `wager-transactions.fifo` (visibility 60s, redrive after 5 receives), `wager-transactions-dlq.fifo` and `wager-events` (standard). Names are configurable in `.env.example`. Use an IAM role or the AWS SDK credential chain for cloud deployments, not the emulator credentials.

## HTTP API

Restrict API and operational endpoints at ingress until provider identity validation is implemented. Health endpoints remain open. Money uses `{ "amount": "25.00", "currency": "BRL" }`; currency codes are checked against Bun's ICU-backed ISO-4217 list.

| Method and path | Purpose |
|---|---|
| `POST /wallets` | Create a wallet (`201`); body has `playerId` and `initialBalance`. Responses expose `id`, `playerId`, `balance` and numeric `version`. |
| `GET /wallets/:walletId` | Read current balance and version. |
| `GET /wallets/:walletId/ledger?limit=50&cursor=…` | Read entries ordered by timestamp and ID. Use the returned `nextCursor` as-is; `null` means the last page. Maximum limit: 100. |
| `POST /wallets/:walletId/reconciliation` | Compare stored balance and ledger in one database snapshot. Returns `storedBalance`, `calculatedBalance`, `difference` (stored minus calculated), `consistent` and numeric `checkedEntries`. Does not repair discrepancies. |
| `POST /wagering/transactions` | Submit a wager; requires `Idempotency-Key`. |
| `GET /wagering/transactions/:transactionId` | Read the transaction's current state. |
| `GET /providers/:providerId/wagering/transactions/:externalTransactionId` | Read current state by provider and external ID. |

```bash
curl -sS http://localhost:3000/wallets \
  -H 'Content-Type: application/json' \
  -d '{"playerId":"player-1","initialBalance":{"amount":"100.00","currency":"BRL"}}'
```

Use the returned wallet `id` as `walletId` in the submission, then query the balance and append-only ledger:

```bash
WALLET_ID='paste-wallet-id-from-create-response'
curl -sS http://localhost:3000/wagering/transactions \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: bet-1' \
  -d "{\"walletId\":\"$WALLET_ID\",\"providerId\":\"provider-1\",\"playerId\":\"player-1\",\"externalTransactionId\":\"bet-1\",\"roundId\":\"round-1\",\"gameId\":\"game-1\",\"kind\":\"BET\",\"money\":{\"amount\":\"25.00\",\"currency\":\"BRL\"}}"
curl -sS "http://localhost:3000/wallets/$WALLET_ID"
curl -sS "http://localhost:3000/wallets/$WALLET_ID/ledger?limit=100"
```

| Status | Meaning |
|---|---|
| `200` | Processed or queried successfully. A replay returns the original status and balance with `idempotentReplay: true`. |
| `202` | Reversal recorded as `PENDING_REFERENCE`; a scheduled task retries it and later exposes its current status through the transaction query. |
| `400` / `404` | Invalid input or resource not found. |
| `409` | Wallet already exists or the idempotency key/external ID conflicts with a different payload. |
| `422` | Persisted business rejection with a `failureCode`, no ledger movement. |
| `500` | Internal error, or audited terminal `FAILED` with `PROCESSING_FAILED`. A persisted FAILED response replays unchanged; it is not a transient business retry. |
| `503` | Transient failure. Retry the same submission with the same key and payload. |

## Observability and health

|Endpoint|Purpose|
|---|---|
|`GET /health/live`|Confirms the process is alive; does not depend on PostgreSQL or SQS.|
|`GET /health/ready`|Checks PostgreSQL and all wagering, DLQ, and event SQS queues with a short timeout. Returns `503` with sanitized dependency status when unavailable.|
|`GET /metrics`|Prometheus text exposition for transaction outcomes, duplicates, retries, lock conflicts, processing duration, reconciliation mismatches, outbox lag/backlog, pending references, and approximate DLQ depth.|

Operational endpoints are unauthenticated, like the challenge API; restrict them at the network/ingress boundary. Metrics use bounded labels and never include wallet, player, provider, or transaction IDs. Gauge collection is best-effort: a failed PostgreSQL/SQS collector is reported by `wager_metrics_collection_success` and does not interrupt financial processing. Structured JSON logs go to stdout and include correlation/message/transaction/wallet/provider IDs when available, but omit full command/event payloads and monetary values.

## Pending reference recovery

A Nest `@nestjs/schedule` task scans PostgreSQL for due `PENDING_REFERENCE` reversals. It claims rows with `FOR UPDATE SKIP LOCKED` and a 60-second lease. Each process runs its own schedule; the database claim prevents concurrent recovery of the same row. The task runs at startup, skips overlapping local ticks and waits for active work during shutdown.

Retries start after one second and use exponential backoff capped at 15 minutes. After 20 attempts or 24 hours, whichever comes first, the transaction is rejected with `REFERENCE_NOT_FOUND`. Changes to the transaction, wallet, ledger and Outbox commit together. Configure polling with `REFERENCE_WORKER_INTERVAL_MS` (default `1000`, range `100`–`60000`) and `REFERENCE_WORKER_BATCH_SIZE` (default `10`, range `1`–`100`).

The original submission replay remains the accepted response snapshot; use the transaction query endpoint to see the recovered terminal status.

## SQS commands and events

Send the challenge request envelope to `wager-transactions.fifo` (`occurredAt` is an ISO-8601 UTC timestamp):

```json
{
  "messageId": "command-1",
  "type": "WagerTransactionRequested",
  "occurredAt": "2026-07-29T15:00:00.000Z",
  "correlationId": "optional-request-id",
  "data": {
    "idempotencyKey": "bet-1",
    "walletId": "00000000-0000-0000-0000-000000000001",
    "providerId": "provider-1",
    "playerId": "player-1",
    "externalTransactionId": "bet-1",
    "roundId": "round-1",
    "gameId": "game-1",
    "kind": "BET",
    "money": { "amount": "25.00", "currency": "BRL" }
  }
}
```

Use the actual wallet ID as `MessageGroupId`, and a stable command ID as the broker `MessageDeduplicationId`. Keep `messageId`, `data.idempotencyKey` and business data stable across retries; transport timestamps/correlation IDs are excluded from the Inbox hash. Broker deduplication is not a substitute for the Inbox.

The relay publishes committed events to `wager-events` at least once; consumers must deduplicate by `eventId`. New integration envelopes use `{ eventId, eventType, version, aggregateId, correlationId, causationId?, occurredAt, data }`. `WalletBalanceChanged.data` includes `walletId`, `transactionId`, `direction`, `money`, `balanceBefore`, `balanceAfter` and numeric `walletVersion`. All Money amounts stay decimal strings. Already committed legacy Outbox envelopes remain publishable unchanged with their original event ID.

### Permanent versus transient failures

After a confirmed rollback, the allowlisted storage error `22001` can produce `FAILED` with `PROCESSING_FAILED`. A fresh transaction rechecks Inbox, replay and the wallet lock. It then records the wager, idempotency key, Inbox (for SQS) and `WagerTransactionFailed` in the Outbox without changing the balance, version or ledger. If another request has already committed, it replays that result. Pending-reference recovery keeps the original accepted snapshot; transaction queries show the current FAILED status.

SQS acknowledges a FAILED result only after this audit commits. If the audit also fails, there is no ACK; permanent failures release visibility for redrive to DLQ after five receives. Transient failures and unknown/internal errors use bounded broker retry/backoff and are never automatically converted into business rejection or terminal FAILED. Unknown database/constraint errors remain internal errors, not allowlisted permanent failures.

## Persistence boundaries

Application use cases depend on the ports in `src/wagering/application/ports/`. `WageringPersistence.transaction()` supplies wallet, wager, Inbox, ledger and Outbox repositories backed by the same transaction-scoped manager. Each repository has its own `*.repository.ts` file under `infrastructure/persistence/`; `WageringModule` binds the ports directly.

The MikroORM/PostgreSQL adapter uses wallet row locks, conditional balance/version updates and database constraints. It retries known uniqueness races, deadlocks and serialization failures up to three times, each in a new transaction. Read/reconciliation and pending-reference claims have separate ports; `RecoverPendingReference` handles recovery separately from submission.

Metrics are mandatory Nest dependencies; missing bindings fail composition. The submit handler returns through Nest's response pipeline while preserving dynamic `200`/`202`/`422`/`500` and `X-Correlation-Id`. Nest Mau is not a deployment target; its scaffold package and `deploy` script were removed.

## Verify

```bash
bun run build
bun run lint
bun run test
bun run test:e2e         # app wiring without external services
bun run test:integration # Docker required; isolated PostgreSQL and MiniStack
```

All test scripts use `bun test`. The suite was last validated with Bun 1.4.4. `bunfig.toml` loads `test/setup.ts`; commands disable automatic `.env` loading, and Nest also ignores `.env` in tests. Integration URLs come exclusively from Testcontainers. `bun run test:cov` uses Bun's native coverage; `bun run test:watch` watches unit tests.

Latest validation: build, lint and TypeScript passed; **155 unit tests, 5 e2e and 36 integration tests passed**. Integration includes migrations up/down/up, exact HTTP/SQS contracts, permanent failure audits/replay, failure of the audit itself with no ACK and eventual DLQ delivery, and reference recovery. The permanent-audit redrive case uses its own real MiniStack FIFO queues to avoid history/receipt interference between scenarios.

For a compiled run, use `bun run build` followed by `bun run start:prod` (`dist/src/main.js`).

Unit tests cover use cases with small repository fakes and no ORM mocks; boundary/composition tests enforce ORM-free application/domain imports, mandatory dependencies and minimal module exports. The submit e2e test verifies that a Nest interceptor can transform the returned payload. The integration suite uses Testcontainers and dynamically assigned URLs. It does not require a local `.env` or running Compose services. The multi-process suite starts three independent Bun/Nest processes and verifies idempotent duplicates, contested wallet balance, independent wallets, and ledger reconciliation. It also kills a consumer process with `SIGKILL` after commit and before ACK, then restarts a process that receives the same envelope/Inbox ID after a shortened five-second visibility timeout. MiniStack is the test broker; validate the corresponding lease behavior against AWS SQS before production.
