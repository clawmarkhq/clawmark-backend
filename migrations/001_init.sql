-- Clawmark backend schema.

-- Console users. Each user authenticates with a bearer token; only its
-- SHA-256 is stored.
create table users (
  id          serial primary key,
  name        text not null unique,
  roles       text[] not null,
  token_hash  text not null unique,
  disabled    boolean not null default false,
  created_at  timestamptz not null default now(),
  constraint roles_known check (roles <@ array['admin','maker','checker','operator','viewer']::text[])
);

-- Every console action that changes something.
create table audit_log (
  id         bigserial primary key,
  user_id    int references users(id),
  action     text not null,
  target     text,
  details    jsonb not null default '{}',
  created_at timestamptz not null default now()
);

-- Assets the desk manages, seeded from the deployment file.
create table assets (
  id           text primary key,              -- short code, e.g. CMUSD
  kind         text not null check (kind in ('StellarAsset','OzRwa')),
  contract_id  text not null unique,          -- SAC or RWA token contract
  code         text,                          -- classic asset code
  issuer       text,                          -- classic issuer account
  decimals     int not null default 7,
  details      jsonb not null default '{}',   -- policy file, compliance, verifier, ...
  created_at   timestamptz not null default now()
);

-- Raw contract events we have indexed (queue, registry, assets).
create table chain_events (
  id           text primary key,              -- RPC event id
  source       text not null,                 -- queue | registry | asset:<id>
  contract_id  text not null,
  name         text not null,                 -- first topic
  ledger       int not null,
  closed_at    timestamptz not null,
  tx_hash      text not null,
  topics       jsonb not null,
  data         jsonb not null,
  created_at   timestamptz not null default now()
);
create index chain_events_source_ledger on chain_events (source, ledger desc);

create table indexer_cursors (
  name        text primary key,
  ledger      int,
  cursor      text,
  updated_at  timestamptz not null default now()
);

-- Mirror of the on-chain redemption requests.
create table redemptions (
  id               bigint primary key,          -- on-chain request id
  asset_contract   text not null,
  holder           text not null,
  amount           numeric(39,0) not null,
  payout_ref       text not null,
  status           text not null,
  requested_at     timestamptz not null,
  ack_deadline     timestamptz not null,
  settle_deadline  timestamptz not null,
  accepted_at      timestamptz,
  closed_at        timestamptz,
  breached         boolean not null default false,
  cash_ref_hash    text,
  rail             text,
  reason           text,
  request_tx       text,
  last_tx          text,
  updated_ledger   int,
  updated_at       timestamptz not null default now()
);
create index redemptions_status on redemptions (status);
create index redemptions_asset on redemptions (asset_contract, requested_at desc);

-- The plain cash payment reference behind each on-chain hash. Private:
-- never served by public endpoints.
create table redemption_cash_refs (
  redemption_id  bigint primary key,
  cash_ref       text not null,
  cash_ref_hash  text not null,
  rail           text not null,
  test_reference boolean not null,
  recorded_by    int references users(id),
  recorded_at    timestamptz not null default now()
);

-- Scripted control tests and their signed evidence packs.
create table control_tests (
  id                  serial primary key,
  asset_id            text not null references assets(id),
  holder              text not null,
  amount              numeric(39,0) not null,
  status              text not null check (status in ('running','passed','failed','error')),
  requested_by        int references users(id),
  started_at          timestamptz not null default now(),
  finished_at         timestamptz,
  registry_run_id     bigint,
  registry_tx         text,
  evidence            jsonb,
  evidence_hash       text unique,
  evidence_signature  text,
  evidence_signer     text,
  evidence_uri        text,
  evidence_attach_tx  text,
  error               text
);

-- Issuer configuration snapshots and the alerts raised when they change.
create table monitor_snapshots (
  id        bigserial primary key,
  target    text not null,
  snapshot  jsonb not null,
  ledger    int,
  taken_at  timestamptz not null default now()
);
create index monitor_snapshots_target on monitor_snapshots (target, id desc);

create table alerts (
  id               bigserial primary key,
  target           text not null,
  kind             text not null,
  severity         text not null check (severity in ('info','warning','critical')),
  summary          text not null,
  details          jsonb not null default '{}',
  ledger           int,
  created_at       timestamptz not null default now(),
  acknowledged_by  int references users(id),
  acknowledged_at  timestamptz
);
create index alerts_created on alerts (created_at desc);

-- Mint and burn requests under four-eyes control.
create table mint_burn_requests (
  id             serial primary key,
  asset_id       text not null references assets(id),
  action         text not null check (action in ('mint','burn')),
  target         text not null,
  amount         numeric(39,0) not null check (amount > 0),
  reason         text not null,
  status         text not null default 'pending'
                 check (status in ('pending','rejected','executing','executed','failed')),
  maker_id       int not null references users(id),
  checker_id     int references users(id),
  decided_at     timestamptz,
  decision_note  text,
  tx_hash        text,
  error          text,
  created_at     timestamptz not null default now(),
  -- The database itself refuses a self-approval.
  constraint four_eyes check (checker_id is null or checker_id <> maker_id)
);

-- Webhooks.
create table webhook_subscriptions (
  id           serial primary key,
  url          text not null,
  secret       text not null,
  event_types  text[] not null,
  active       boolean not null default true,
  created_by   int references users(id),
  created_at   timestamptz not null default now()
);

create table webhook_deliveries (
  id               bigserial primary key,
  subscription_id  int not null references webhook_subscriptions(id) on delete cascade,
  event_id         text not null,
  event_type       text not null,
  payload          jsonb not null,
  status           text not null default 'pending' check (status in ('pending','delivered','failed')),
  attempts         int not null default 0,
  next_attempt_at  timestamptz not null default now(),
  last_status      int,
  last_error       text,
  created_at       timestamptz not null default now(),
  delivered_at     timestamptz,
  unique (subscription_id, event_id)
);
create index webhook_deliveries_due on webhook_deliveries (status, next_attempt_at);
