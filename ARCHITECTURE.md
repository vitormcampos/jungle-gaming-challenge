# Architecture — Distributed Wagering Processor

## Purpose and current scope

The service processes provider wagers across multiple instances. PostgreSQL stores balances, ledger entries, idempotency keys, inbox and outbox. SQS provides at-least-once delivery; database transactions, constraints and locks protect financial state when messages are duplicated, workers race or processes fail.

Specs 00–11 cover the financial service and distributed validation, including real process crash/restart. Spec 12 adds Nest refinements and feature-specific persistence ports without changing schema. Spec 13 aligns pre-release HTTP/SQS contracts with the challenge, moves all test execution to native Bun, and adds audited permanent failures. Local dependencies are defined in `docker-compose.yaml`.

## Technology decisions

- **Runtime, package manager and test runner:** Bun 1.x, ESM and strict TypeScript. All suites run with `bun test` and use Bun's `vi.fn()` compatibility API for mocks. Nest CLI starts application processes with `--exec bun`; production runs Bun directly.
- **HTTP framework:** NestJS 12. Group code by feature. `AppModule` registers the shared MikroORM connection from `db/postgres.config.ts` and `ScheduleModule.forRoot()` once; `WageringModule` wires the financial use cases, HTTP adapter, SQS workers and scheduled task services. The domain has no Nest dependency.
- **ORM:** MikroORM 7.2.13 with PostgreSQL driver and Nest adapter 7.1.0. The challenge prefers its Unit of Work, Identity Map and transaction/lock support; the adapter peer ranges include Nest 12.
- **Entity mapping:** persistence-only MikroORM mappings using `defineEntity`; domain objects remain plain TypeScript. The Nest adapter owns request context/lifecycle once registered with persistence setup.
- **Database:** PostgreSQL 16 in local Compose. Constraints, transactions and row locks are the final guard for financial invariants.
- **Queue emulator:** MiniStack 1.5.45 with SQS enabled. Emulator/FIFO behavior is not relied on for correctness.
- **Local configuration:** `@nestjs/config` plus `validateEnvironment`; errors name the invalid key but never echo its value.

ORM packages are pinned to one MikroORM minor in `package.json`/`bun.lock`; upgrade them together. The persistence setup and migrations are implemented in spec 03, not in the domain. Avoid `schema:update` for durable environments; review and version SQL migrations.

## Boundaries and module layout

```text
db/
  postgres.config.ts              # explicit entity and migration registration
  postgres-transaction.ts         # shared PostgreSQL transaction/retry helper
  migrate.ts                      # migration command entry point
  migrations/                     # shared PostgreSQL schema history
src/
  config/                         # environment parsing/validation
  wagering/
    domain/
      entities/                   # Wallet, WagerTransaction, WalletLedgerEntry (*.entity.ts)
      events/                     # integration event envelope and concrete events
      value-objects/              # Money
    application/                  # financial use cases, recovery, event policy and queries
      ports/                      # transaction scope, read models and pending claims
    infrastructure/
      persistence/                # MikroORM transaction/read adapters and Nest bindings
      persistence/entities/       # MikroORM mappings (spec 03)
      persistence/pending-reference-claim.repository.ts # atomic due-row claim SQL
      sqs/                        # AWS SDK, consumer, and outbox relay
    tasks/                        # Nest scheduled task services
    presentation/http/            # controllers, DTO validation and HTTP error mapping
    observability/                 # Prometheus metrics and scrape endpoint
  health/                          # liveness/readiness probes for PostgreSQL and SQS
```

Unit tests sit beside their source files. Domain contracts (factory options, snapshots, event payloads and their related literal values) live in colocated `*.types.ts` files. Domain `*.entity.ts` files are plain TypeScript, not ORM mappings. Register only persistence mappings with MikroORM; do not scan the feature for all `*.entity.ts` files.

The domain has no NestJS, MikroORM, AWS SDK, HTTP or infrastructure dependencies. HTTP and SQS call the same application use case. Application code accesses persistence through wagering-specific transaction, read and claim ports.

`WageringPersistence.transaction()` supplies repositories that share one PostgreSQL transaction. The MikroORM adapter opens, commits and retries it with a fresh fork per attempt, passing the callback's EntityManager to each repository. Repositories do not flush or commit independently. Domain decisions, replay/conflict decisions and event construction stay in application/domain; mappings, SQL, row locks and conditional updates stay in infrastructure. There is no generic repository or cross-feature Unit of Work.

The transaction-scoped repositories live in `wallet.repository.ts`, `wager.repository.ts`, `inbox.repository.ts`, `ledger.repository.ts` and `outbox.repository.ts`. The Nest-injected adapter creates a new set inside each transaction callback. Their constructors receive the same callback EntityManager; they do not hold a singleton transaction or root manager.

The adapter retains up to three attempts for deadlocks (`40P01`), serialization failures (`40001`) and known uniqueness races. Wallet uniqueness becomes `WALLET_ALREADY_EXISTS`; remaining driver errors are translated into application persistence errors (transient, explicitly allowlisted permanent, or internal), without leaking ORM exceptions through ports or converting infrastructure failures into business rejection. Read and pending-claim adapters follow the same error boundary.

`WageringModule` owns the HTTP adapter, queries, submission/recovery use cases, SQS consumer, outbox relay and scheduled task. It binds the transaction, read and claim ports directly to their concrete PostgreSQL adapters, without a separate persistence module; `WagerMetricsModule` owns mandatory metrics and their endpoint; `WagerQueuesModule` owns the shared SQS client. Wagering re-exports only the queues module needed by `HealthModule`, not its internal use cases or metrics. No duplicate providers or global feature modules are required.

The task in `wagering/tasks/` depends on `PendingReferenceClaims` and `RecoverPendingReference`, not a concrete repository or submission processor. The infrastructure claim adapter owns the atomic due-row SQL and lease assignment; the task owns scheduling and per-claim orchestration. `appendWagerEvents` shares event policy between submission and recovery without sharing their orchestration or duplicating persistence. HTTP-only tests override background providers to avoid polling. The shared input parser validates both external boundaries without adding framework or ORM dependencies to the domain.

## Money representation

- Public contracts and integration events carry `{ "amount": "25.00", "currency": "BRL" }` only. Amounts must never be represented as JavaScript `number`, float or double.
- `Money` stores signed minor units as arbitrary-precision JavaScript `bigint`; fixed scale is exactly two decimal places. `Money.from` accepts nonnegative decimal strings with exactly two fractional digits and rejects rather than rounds invalid input. Negative values are produced only by explicit arithmetic operations. Currency codes must appear in Bun's ICU-backed `Intl.supportedValuesOf('currency')` list; no hand-maintained registry or extra dependency is needed. Arithmetic and comparison stay in `bigint`.
- PostgreSQL stores exact values as `NUMERIC` with checks requiring scale 2 and a magnitude within the `NUMERIC(20,2)` range. Unlike the typmod alone, these checks reject over-precision rather than round it. MikroORM/driver values are handled as decimal strings and converted directly to/from integer minor units. No path converts a monetary value through `number`.
- The wagering limit is `999999999999999999.99` in any supported currency. Input amounts above it fail with `AMOUNT_OUT_OF_RANGE` before a database transaction; a valid credit that would raise the wallet above the limit is persisted as `REJECTED` with `BALANCE_LIMIT_EXCEEDED`, without a balance change or ledger entry. `Money` itself retains arbitrary precision. The domain rejects cross-currency operations; negative values are reserved for internal arithmetic.

## PostgreSQL transactions and concurrency

- The concurrency unit is `walletId`. A financial command locks the wallet row with a PostgreSQL row-level `SELECT ... FOR UPDATE` inside the transaction-scoped EntityManager. Different wallets remain parallel; a hot wallet is serialized.
- Balance changes issue a conditional update matching the locked wallet's previous balance and version. PostgreSQL also rejects negative balances with a schema check.
- The same SQL transaction writes wager, idempotency binding, wallet balance/version when changed, ledger and outbox. For SQS, an Inbox reservation joins this transaction before any wallet lock. PostgreSQL uniqueness arbitrates duplicate Inbox inserts, and a rollback removes the reservation so the command remains eligible for redelivery.
- The persistence adapter uses `db/postgres-transaction.ts` to retry the entire callback in a fresh EntityManager fork up to **3 attempts** for `40P01`/`40001`, or known uniqueness races for keys, external IDs and active reversals. Only recognized domain failures become `REJECTED`. Unexpected database errors abort and become sanitized application `PersistenceError`s. The allowlisted `22001` may trigger a separate FAILED audit after rollback, as described under [HTTP and event contracts](#http-and-event-contracts); unknown/internal and transient errors do not.
- `wallet.version` starts at 1 and increments only when balance changes. `LOSS`, rejection and zero-opening do not increment it.
- The SQL migration is authoritative for checks, foreign keys and indexes. `wallets` is unique by `(player_id, currency)`. `wager_transactions` holds amount/currency, state, hash, first response, both reference IDs and reference scheduling/lease fields. A partial unique index reserves `(provider_id, wallet_id, reference_external_transaction_id, kind)` for active and processed reversals, so a pending request on another wallet cannot reserve the legitimate reversal. `wallet_ledger_entries` is unique by `(wallet_id, transaction_id)`; composite FKs enforce wallet/currency and wager/wallet/currency/amount, a check enforces arithmetic, and a trigger blocks UPDATE, DELETE and TRUNCATE. Another trigger blocks changes to terminal wagers. `inbox_messages` is unique by consumer/message. `outbox_messages` uses event ID as primary key with payload, attempts, availability, lease and publication timestamps.
- Migrations live in the shared `db/migrations/` directory and are registered explicitly in `db/postgres.config.ts`. They run on demand, not on Nest startup. The initial `down` drops financial tables and is for disposable databases only; use forward migrations or restore a backup in durable environments.

## Idempotency and canonical payload

- `Idempotency-Key` is mandatory for HTTP submission. A provider chooses one key per business operation and sends the same key and payload on every retry, including after a timeout with an unknown outcome. The key is unique per provider, not globally: `(provider_id, idempotency_key)`.
- The provider-scoped external ID `(provider_id, external_transaction_id)` is independently unique.
- Compute `payloadHash` with SHA-256 over canonical JSON with lexicographically ordered keys for these business fields: `providerId`, `externalTransactionId`, `playerId`, `walletId`, `roundId`, `gameId`, `kind`, `money.amount`, `money.currency`, and `referenceExternalTransactionId` when present. Exclude the idempotency header itself and transport metadata.
- The first response is stored in `wager_transactions.response_snapshot`. The `wager_idempotency_keys` table binds `(provider_id, idempotency_key)` to a transaction of that provider. Same key and hash replay the original response; a new key with the same external ID/hash binds to that same response. A different hash conflicts. Wallet UUID and Money are normalized before hashing. The balance snapshot is `null` for a player mismatch to avoid leaking another player's balance.

Idempotency and wallet locking address different races:

- **Same operation:** the use case checks for replay before locking the wallet, and checks again after acquiring the lock in case another request committed while it waited. If requests race across different wallets, PostgreSQL uniqueness constraints on the key and external ID still arbitrate the collision. The losing transaction rolls back in full, including any balance change, ledger entry and outbox record. A bounded retry in a fresh transaction reads the winner's hash and returns either a replay or `TRANSACTION_ID_CONFLICT`. For example, a bet that originally left `80.00` replays `80.00` with `idempotentReplay: true`, even if the current balance is `85.00`.
- **Different operations on the same wallet:** different keys do not prevent two bets from competing for funds. `SELECT ... FOR UPDATE` serializes those balance decisions. With a balance of `100.00` and two distinct bets of `80.00`, one succeeds and the other sees `20.00` and is rejected with `INSUFFICIENT_FUNDS`. Wallets with different IDs can continue in parallel.

## Domain rules and state transitions

Kinds are `OPENING` (internal only), `BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`.

- `OPENING`: credits a positive initial balance with one CREDIT; zero opening creates no ledger row.
- `BET`: debits with one DEBIT entry when processed.
- `WIN`: credits with one CREDIT entry.
- `LOSS`: records the outcome without balance movement or ledger entry.
- `REFUND`: credits and reverses a processed BET with one CREDIT entry.
- `ROLLBACK`: applies the inverse of a processed BET/WIN/REFUND with one inverse entry.

`WIN` may optionally reference a BET in the same round. Refund/rollback require a reference from the same provider, player, wallet, currency and round, and exact full-value reversal. REFUND only reverses BET; ROLLBACK reverses BET, WIN or REFUND. The same referenced transaction cannot be reversed twice by the same kind. A reversal that would make balance negative is rejected with its own failure code.

Allowed transitions:

```text
PENDING          -> PROCESSED | REJECTED | FAILED | PENDING_REFERENCE
PENDING_REFERENCE -> PROCESSED | REJECTED | FAILED
PROCESSED         -> terminal
REJECTED          -> terminal
FAILED            -> terminal
```

Attempting to transition a terminal state is a programming error. A `REFUND`/`ROLLBACK` target that is absent or exists in a compatible nonterminal state leads to durable `PENDING_REFERENCE`, not an infrastructure failure. An existing target with mismatched identity, kind or amount is rejected immediately; a `REJECTED`/`FAILED` target cannot be reversed. Other transaction kinds cannot enter `PENDING_REFERENCE`. A provider cannot submit `OPENING` through HTTP or SQS.

`Wallet.apply()` marks a successful provider transaction as `PROCESSED`, including `LOSS` without a ledger entry or version increment. Validation failures leave both domain objects unchanged; the application records business rejections separately. This only prevents reapplying the same object; PostgreSQL still enforces durable idempotency. `WagerTransaction.rehydrate()` checks snapshot invariants without enforcing the current provider creation rules.

Stable business failure codes include `INSUFFICIENT_FUNDS`, `BALANCE_LIMIT_EXCEEDED`, `REVERSAL_WOULD_OVERDRAW`, `REFERENCE_NOT_FOUND`, `INVALID_REFERENCE`, `REVERSAL_ALREADY_APPLIED`, `REVERSAL_AMOUNT_MISMATCH`, `CURRENCY_MISMATCH`, `WALLET_PLAYER_MISMATCH` and `TRANSACTION_ID_CONFLICT`. `PROCESSING_FAILED` identifies persisted terminal failures. The exact enum is owned by the domain spec; never make clients parse the error message.

## HTTP and event contracts

HTTP contracts follow the challenge: creation accepts `initialBalance`; wallet responses expose `id` and a numeric `version`; external lookup uses `/providers/:providerId/wagering/transactions/:externalTransactionId`; reconciliation exposes numeric `checkedEntries`. Domain/persistence keep bigint versions and decimal Money strings. Nonmonetary integer serialization must reject unsafe integers rather than silently lose precision. Internal application commands may retain their existing names. This is an intentional correction of pre-release public contracts, not a database migration.

SQS accepts `{ messageId, type: 'WagerTransactionRequested', occurredAt, data }`, with `idempotencyKey` inside `data`. A valid ISO timestamp is required but excluded from the business/Inbox hash. New integration events put their domain data under `data`; balance changes include the ledger transaction, direction, amount, before/after balances and wallet version.

The relay also publishes already committed legacy Outbox envelopes containing `payload` unchanged, preserving their event IDs and financial strings. External consumers must support the new contract before a real rollout.

After a confirmed rollback caused by storage error `22001` (value too long), a fresh transaction may record `FAILED` with `PROCESSING_FAILED`. It reserves the Inbox, checks replay before and after the wallet lock, and writes the wager, key and Outbox event without changing balance or ledger. If a concurrent request committed first, the new transaction replays its result. If the audit cannot commit, the consumer does not acknowledge the message. Pending-reference recovery uses the same policy and keeps its original accepted snapshot.

`WagerTransactionFailed` reports this audited outcome. Transient and unknown/internal errors do not become terminal automatically. Constraint and invariant violations remain internal errors rather than business rejections. SQS releases permanent failures for bounded redrive and applies backoff to transient/internal errors.

Test scripts use `bun --no-env-file test`, with `bunfig.toml` and `test/setup.ts`. Unit, e2e and integration suites have separate commands; integration tests receive URLs from Testcontainers. Nest also ignores `.env` when `NODE_ENV=test`.

Bun 1.4.4 provides `vi.fn()`, spies and fake timers. A bounded polling helper replaces `vi.waitFor`, which is unavailable in that version. The `await-thenable` lint rule is disabled only for tests because Bun types its async matchers as returning void; the assertions still await `resolves` and `rejects`.

## HTTP response policy

- Invalid/missing/unsupported input: **400**, with no financial transaction/effect.
- Wallet already exists or idempotency payload conflicts: **409**, with no second financial effect.
- Business rule rejection: **422**, with `REJECTED` and failure code persisted; no ledger.
- Processed transaction: **200**, with result and original balance snapshot persisted.
- Waiting for reference: **202**, with `PENDING_REFERENCE` persisted for worker retry.
- Transient database/dependency failure: **503**, never converted to a business rejection; retry semantics are documented.
- Audited permanent transaction failure: **500**, with terminal `FAILED`/`PROCESSING_FAILED` and its response snapshot persisted. Replays preserve this result. Unknown internal errors also return sanitized 500, but do not create a financial outcome.
- Resource not found on query: **404**, with no mutation.

Submit sets dynamic status and `X-Correlation-Id` via `@Res({ passthrough: true })`, then returns the result through Nest serialization/interceptors instead of calling Express `.json()`. The HTTP filter consumes application `PersistenceError`, not MikroORM exceptions.

The [project README](./README.md) documents routes and payloads. Ledger pagination uses a wallet-scoped keyset cursor over `(created_at, id)`; it is not a snapshot across requests. Reconciliation reads the wallet and exact SQL ledger sum in a single statement, logs/counts discrepancies without logging balance values, and never updates the wallet. `/health/live` is process-only; `/health/ready` checks PostgreSQL and all configured SQS queues with a one-second timeout and sanitized failures.

## SQS, Inbox and failure handling

- Command queue: `wager-transactions.fifo`; DLQ: `wager-transactions-dlq.fifo`. Local names are configured through environment and provisioned by the SQS adapter. Configure `maxReceiveCount: 5`; the DLQ is diagnostic/operational, not a replacement for persistent idempotency.
- The consumer uses `wager-transactions-v1` and the stable envelope `messageId` as the Inbox key. The Inbox hashes `[businessPayloadHash, idempotencyKey]` as SHA-256 over JSON; correlation metadata does not affect the hash. A changed command under the same message ID is `INBOX_PAYLOAD_CONFLICT`, not a replay.
- Terminal business results, audited FAILED results and durably accepted pending commands are acknowledged after commit. Transient failures are not acknowledged and use receive-count backoff from 2 to 60 seconds. Permanent errors release visibility for broker redrive after five receives. Two long-poll lanes run per instance. Shutdown cancels new receives and drains in-flight work before closing SQS/PostgreSQL; on forced termination the 60-second visibility window handles redelivery.
- FIFO, message group IDs and broker deduplication are optimizations only. PostgreSQL constraints and transaction locks guarantee correctness across instances.

## Transactional outbox

- Events are written into PostgreSQL in the financial transaction. The relay publishes to the standard SQS integration queue `wager-events`; change the name only with a documented compatibility decision.
- Spec 07 relays claim unpublished rows due by `available_at` with no live lease. In one short transaction, select ordered by `(available_at, event_id)` using `FOR UPDATE SKIP LOCKED`, then set a unique `lease_token`, `lease_until` (30 seconds) and increment attempts. Release locks before calling SQS; complete only while the claim token still matches and the lease is live.
- Mark an event published only after SQS accepts it. A crash after publish but before marking can redeliver the same `eventId`; delivery is at-least-once, and downstream consumers deduplicate by ID.
- Retry with exponential backoff starting at 1 second, capped at 15 minutes. Confirmed events, including invalid stored payloads, stay durable on failure. Inspect structured `outbox_publish_retry` logs for event ID, attempts and lag; fix the event/broker issue and let the relay retry. `/metrics` exports publish lag, unpublished backlog and oldest-event age.
- Required events: `WagerTransactionProcessed` including LOSS; `WagerTransactionRejected`; `WalletBalanceChanged` only for changed balance; `WagerTransactionPendingReference`. Envelope includes `eventId`, type/version, aggregate/correlation/causation IDs, timestamp and Money strings under `data`. `WagerTransactionFailed` additionally reports audited permanent failure. `WalletBalanceChanged.data` carries the ledger transaction/direction/amount, before/after balances and numeric wallet version, only when balance changes.

## Out-of-order references

- `PENDING_REFERENCE` items persist attempts, `reference_next_attempt_at` and a 24-hour expiry. Initial retry is scheduled after 1 second; after each unresolved attempt the delay doubles, capped at 15 minutes. The terminal policy is **20 attempts or 24 hours**, whichever comes first. `REFERENCE_WORKER_INTERVAL_MS` (default 1000, range 100–60000) and `REFERENCE_WORKER_BATCH_SIZE` (default 10, range 1–100) configure polling.
- `PendingReferenceRecoveryService` in `src/wagering/tasks/` registers a runtime-configured interval through Nest's `SchedulerRegistry` (`@nestjs/schedule`) and performs an initial pass during application bootstrap. The interval is local to each process; the scheduler is not a distributed lock. It delegates the atomic `FOR UPDATE SKIP LOCKED` claim and 60-second lease assignment through `PendingReferenceClaims`, implemented by `PendingReferenceClaimRepository` in `infrastructure/persistence/`. Claiming does not increment the business-attempt count. The task calls the separate `RecoverPendingReference` use case; recovery locks the pending wager and then its wallet, checks the lease token, and applies the existing domain validation and wallet operation through `WageringPersistence.transaction()` (implemented with a fresh MikroORM transaction).
- A successful recovery writes wager status, wallet balance/version, ledger and processed/balance-changed events atomically. An incompatible reference, overdraw or exhausted retry policy writes a terminal rejection and `WagerTransactionRejected` through the same Outbox transaction. The original `response_snapshot` remains unchanged for idempotent replay; transaction queries expose the current status.
- The task skips a local tick while its prior pass is running, clears its registered interval and awaits in-flight work during shutdown. A transient database failure rolls back the financial transaction and attempt increment; the lease expires and another process can retry. Crashes after claim similarly recover after lease expiry. No schema migration was needed because the lease, attempt and scheduling columns/index were introduced in spec 03.

## Authentication decision

Authentication is omitted for this challenge because it is explicitly unscored. There is no local user/password table, Keycloak container or pass-through guard. Before exposing the API, connect a real external OIDC/provider identity guard to `WageringController` with `@UseGuards` and bind verified provider identity to the command. Health remains open. SQS is an internal channel, but provider identity and transaction data are still domain-validated. Nest Mau is not a deployment target (confirmed for spec 12); its scaffold dependency and deploy script are removed.

## Configuration and local development

`src/config/environment.ts` validates `NODE_ENV`, `PORT`, `DATABASE_URL`, AWS region/optional endpoint/credentials, queue names, `REFERENCE_WORKER_INTERVAL_MS` and `REFERENCE_WORKER_BATCH_SIZE`. Only development receives a local PostgreSQL URL default; test and production require an explicit URL, and production requires an AWS region. Integration tests inject the URL from their Testcontainers PostgreSQL instance. Error messages identify the invalid setting but never echo credentials.

- Host-run API connects to `localhost:5432` and MiniStack at `http://localhost:4566`.
- A containerized API should use Compose service names (`postgres`, `ministack`) rather than host `localhost`.
- `docker compose down` preserves named volumes; `docker compose down -v` deletes local database/emulator state.
- The Nest CLI uses `--exec bun` for application execution; the build emits `dist/src/` and `dist/db/`; `bun run start:prod` runs `dist/src/main.js`.

## Observability and validation

Nest `ConsoleLogger` emits flattened JSON logs to stdout and redacts fields named `authorization`, `accessKeyId`, `awsAccessKeyId`, `secretAccessKey`, `awsSecretAccessKey`, `token`, `money`, `amount`, `payload` and `data`. Financial use cases log status and available correlation/message/transaction/wallet/provider IDs, never the full command, event or monetary values. The HTTP exception filter logs stable failure codes and correlation ID when the controller has set one; SQS and outbox paths log their durable event/message context.

`GET /metrics` uses `@prometheus-io/client` and bounded labels only (`status`, `source`, `component`, `sqlstate`). It exports transaction outcomes, duplicate deliveries, retries, deadlock/serialization conflicts, processing latency, reconciliation mismatches, outbox publish lag/backlog/age, pending-reference count/age, and approximate DLQ depth. PostgreSQL gauge collection is a short read-only query on a forked EntityManager; SQS metrics use `GetQueueAttributes`. Both are best effort with a one-second timeout, and expose collector success/error metrics without affecting the financial path. Health endpoints are open and should be network-restricted with the unauthenticated API; liveness has no remote dependency, readiness checks PostgreSQL `SELECT 1` and all three queues.

Use-case unit tests use small port/repository fakes without ORM mocks; real database integration remains the evidence for atomicity and concurrency. Boundary tests reject ORM/mapping/SQL-helper imports in application/domain and assert minimal exports. Negative Nest composition tests require persistence and metrics bindings; an e2e response interceptor verifies submit remains in Nest's response pipeline. Spec 12 originally passed build, lint, 133 unit tests, 5 e2e and 31 integration tests. After spec 13, native Bun validation passed build, lint, full TypeScript, **155 unit tests, 5 e2e and 36 integration tests**; PostgreSQL up/down/up and constraints passed without schema/migration edits. New real-service tests prove HTTP FAILED/replay, atomic SQS FAILED/Inbox/Outbox without balance movement, no ACK and eventual DLQ when the audit cannot commit, permanent failure during reference recovery, and publication of legacy committed envelopes. The audit-redrive case uses dedicated FIFO/DLQ queues and bounded polling rather than relying on shared queue receipt history.

The integration suites start isolated PostgreSQL and MiniStack with Testcontainers and inject dynamic URLs; they do not use the developer `.env` or Compose services. Spec 10's `test/wagering-processes.integration-spec.ts` runs three independent Bun/Nest application processes and covers 50 duplicate submissions, competing bets against one balance, parallel distinct wallets, and a real `SIGKILL` after commit but before SQS ACK. The restarted process receives the same command envelope and Inbox `messageId`; the test uses a five-second visibility timeout in its fixture and verifies one debit, one Inbox row, and `wallet.balance == balance reconstructed from ledger`. Existing SQS tests exercise same-queue visibility redelivery; outbox tests exercise competing relay instances and recovery after publish/mark failure.

## Known limitations

- Authentication and provider OIDC identity enforcement are not implemented.
- MiniStack is a local emulator; cloud AWS behavior still requires environment-specific validation.
- `/metrics` exposes approximate SQS DLQ depth and is intentionally unauthenticated; restrict access at ingress. The process-crash integration test uses MiniStack and a shortened visibility timeout; validate the corresponding lease behavior against AWS SQS before production deployment.
