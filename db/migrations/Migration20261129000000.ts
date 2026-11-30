import { Migration } from '@mikro-orm/migrations';

// Unconstrained NUMERIC plus checks rejects excess scale instead of silently rounding it.
const money = (column: string, minimum = '0') =>
  `numeric NOT NULL CHECK (scale(${column}) = 2 AND ${column} >= ${minimum} AND ${column} < 1000000000000000000)`;
const currency = (column: string) =>
  `char(3) NOT NULL CHECK (${column} ~ '^[A-Z]{3}$')`;

export class Migration20261129000000 extends Migration {
  override up(): void {
    this.addSql(`CREATE TABLE wallets (
      id uuid PRIMARY KEY,
      player_id text NOT NULL CHECK (btrim(player_id) <> ''),
      currency ${currency('currency')},
      balance ${money('balance')},
      version bigint NOT NULL CHECK (version >= 1),
      created_at timestamptz NOT NULL,
      updated_at timestamptz NOT NULL,
      CONSTRAINT wallets_player_currency_unique UNIQUE (player_id, currency),
      UNIQUE (id, currency)
    );`);

    this.addSql(`CREATE TABLE wager_transactions (
      id uuid PRIMARY KEY,
      wallet_id uuid NOT NULL REFERENCES wallets(id),
      player_id text NOT NULL CHECK (btrim(player_id) <> ''),
      provider_id text,
      external_transaction_id text,
      round_id text,
      game_id text,
      kind text NOT NULL CHECK (kind IN ('OPENING','BET','WIN','LOSS','REFUND','ROLLBACK')),
      status text NOT NULL CHECK (status IN ('PENDING','PENDING_REFERENCE','PROCESSED','REJECTED','FAILED')),
      currency ${currency('currency')},
      amount ${money('amount', '0.01')},
      reference_external_transaction_id text,
      reference_transaction_id uuid REFERENCES wager_transactions(id),
      failure_code text,
      payload_hash text CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
      response_snapshot jsonb,
      reference_attempts integer NOT NULL DEFAULT 0 CHECK (reference_attempts >= 0),
      reference_next_attempt_at timestamptz,
      reference_expires_at timestamptz,
      reference_lease_until timestamptz,
      reference_lease_token uuid,
      created_at timestamptz NOT NULL,
      updated_at timestamptz NOT NULL,
      CONSTRAINT wagers_provider_external_unique UNIQUE (provider_id, external_transaction_id),
      UNIQUE (provider_id, id),
      UNIQUE (wallet_id, id, currency, amount),
      CHECK ((status IN ('REJECTED', 'FAILED')) = (failure_code IS NOT NULL)),
      CHECK ((kind = 'OPENING' AND provider_id IS NULL AND external_transaction_id IS NULL
          AND round_id IS NULL AND game_id IS NULL AND payload_hash IS NULL)
        OR (kind <> 'OPENING' AND provider_id IS NOT NULL AND btrim(provider_id) <> ''
          AND external_transaction_id IS NOT NULL AND btrim(external_transaction_id) <> ''
          AND round_id IS NOT NULL AND game_id IS NOT NULL AND payload_hash IS NOT NULL
          AND response_snapshot IS NOT NULL AND jsonb_typeof(response_snapshot) = 'object')),
      CHECK ((kind IN ('REFUND','ROLLBACK') AND reference_external_transaction_id IS NOT NULL)
        OR (kind NOT IN ('REFUND','ROLLBACK') AND (kind = 'WIN' OR reference_external_transaction_id IS NULL))),
      CHECK (reference_external_transaction_id IS NULL OR btrim(reference_external_transaction_id) <> ''),
      CHECK (status <> 'PENDING_REFERENCE' OR (kind IN ('REFUND','ROLLBACK')
        AND reference_next_attempt_at IS NOT NULL AND reference_expires_at IS NOT NULL))
    );`);
    this.addSql(`CREATE UNIQUE INDEX wagers_active_reversal_unique
      ON wager_transactions (provider_id, wallet_id, reference_external_transaction_id, kind)
      WHERE kind IN ('REFUND','ROLLBACK') AND status IN ('PENDING','PENDING_REFERENCE','PROCESSED');`);
    this.addSql(
      `CREATE UNIQUE INDEX wagers_wallet_opening_unique ON wager_transactions (wallet_id) WHERE kind = 'OPENING';`,
    );
    this.addSql(
      `CREATE INDEX wagers_wallet_created_idx ON wager_transactions (wallet_id, created_at, id);`,
    );
    this.addSql(
      `CREATE INDEX wagers_reference_idx ON wager_transactions (reference_transaction_id);`,
    );
    this.addSql(
      `CREATE INDEX wagers_pending_idx ON wager_transactions (reference_next_attempt_at, id) WHERE status = 'PENDING_REFERENCE';`,
    );

    this.addSql(`CREATE TABLE wager_idempotency_keys (
      provider_id text NOT NULL,
      idempotency_key text NOT NULL CHECK (btrim(idempotency_key) <> ''),
      transaction_id uuid NOT NULL,
      CONSTRAINT wager_idempotency_keys_pkey PRIMARY KEY (provider_id, idempotency_key),
      FOREIGN KEY (provider_id, transaction_id) REFERENCES wager_transactions(provider_id, id)
    );`);
    this.addSql(
      'CREATE INDEX wager_idempotency_transaction_idx ON wager_idempotency_keys (transaction_id);',
    );

    this.addSql(`CREATE TABLE wallet_ledger_entries (
      id uuid PRIMARY KEY,
      wallet_id uuid NOT NULL,
      transaction_id uuid NOT NULL,
      direction text NOT NULL CHECK (direction IN ('CREDIT','DEBIT')),
      currency ${currency('currency')},
      amount ${money('amount', '0.01')},
      balance_before ${money('balance_before')},
      balance_after ${money('balance_after')},
      created_at timestamptz NOT NULL,
      UNIQUE (wallet_id, transaction_id),
      FOREIGN KEY (wallet_id, currency) REFERENCES wallets(id, currency),
      FOREIGN KEY (wallet_id, transaction_id, currency, amount) REFERENCES wager_transactions(wallet_id, id, currency, amount),
      CHECK (balance_after = balance_before + CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END)
    );`);
    this.addSql(
      'CREATE INDEX ledger_cursor_idx ON wallet_ledger_entries (wallet_id, created_at, id);',
    );

    this
      .addSql(`CREATE FUNCTION reject_ledger_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Ledger is append-only' USING ERRCODE = '23514'; END;
    $$;`);
    this
      .addSql(`CREATE TRIGGER ledger_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON wallet_ledger_entries
      FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();`);

    this
      .addSql(`CREATE FUNCTION reject_terminal_wager_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.status IN ('PROCESSED','REJECTED','FAILED') THEN
          RAISE EXCEPTION 'Terminal wager cannot change' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END;
    $$;`);
    this
      .addSql(`CREATE TRIGGER wagers_terminal_immutable BEFORE UPDATE ON wager_transactions
      FOR EACH ROW EXECUTE FUNCTION reject_terminal_wager_update();`);

    this.addSql(`CREATE TABLE inbox_messages (
      consumer_name text NOT NULL,
      message_id text NOT NULL,
      payload_hash text NOT NULL CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
      received_at timestamptz NOT NULL,
      processed_at timestamptz NOT NULL,
      PRIMARY KEY (consumer_name, message_id)
    );`);

    this.addSql(`CREATE TABLE outbox_messages (
      event_id uuid PRIMARY KEY,
      aggregate_id uuid NOT NULL,
      event_type text NOT NULL,
      version integer NOT NULL CHECK (version >= 1),
      payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
      attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      created_at timestamptz NOT NULL,
      available_at timestamptz NOT NULL,
      lease_until timestamptz,
      lease_token uuid,
      published_at timestamptz,
      CHECK ((lease_until IS NULL) = (lease_token IS NULL))
    );`);
    this.addSql(
      `CREATE INDEX outbox_pending_idx ON outbox_messages (available_at, event_id) WHERE published_at IS NULL;`,
    );
  }

  override down(): void {
    this.addSql(
      'DROP TABLE outbox_messages, inbox_messages, wallet_ledger_entries, wager_idempotency_keys, wager_transactions, wallets;',
    );
    this.addSql(
      'DROP FUNCTION reject_ledger_mutation(), reject_terminal_wager_update();',
    );
  }
}
