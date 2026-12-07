-- trench-lab Phase 0: audit trail, positions, filter rejections, kill switch, callout queue.
-- The worker writes with the service-role key. RLS is on with no public policies: the dashboard reads server-side.

create table if not exists orders (
  id bigserial primary key,
  idempotency_key text not null unique,          -- written BEFORE the swap; a duplicate key means "already attempted"
  slot int not null,
  strategy text not null,
  variant text not null,
  mint text not null,
  side text not null check (side in ('buy', 'sell')),
  mode text not null check (mode in ('paper', 'live')),
  status text not null check (status in ('pending', 'filled', 'failed', 'abandoned')),
  requested_sol numeric not null default 0,
  requested_tokens numeric not null default 0,
  reason text,
  created_at timestamptz not null default now(),
  filled_at timestamptz,
  fill_px numeric,
  tokens numeric,
  sol numeric,
  fees_sol numeric,
  fixed_sol numeric,
  slippage_sol numeric,
  signature text,
  error text
);
create index if not exists orders_status_idx on orders (status);
create index if not exists orders_slot_created_idx on orders (slot, created_at desc);

create table if not exists positions (
  id uuid primary key,
  slot int not null,
  strategy text not null,
  variant text not null,
  mint text not null,
  symbol text,
  mode text not null check (mode in ('paper', 'live')),
  status text not null check (status in ('open', 'closed')),
  opened_at timestamptz not null,
  entry_px numeric not null,
  tokens numeric not null,
  cost_sol numeric not null,                     -- SOL in, fees and fixed tx costs included
  entry_progress numeric,
  peak_px numeric,
  entry_reason text,
  entry_data jsonb not null default '{}',
  closed_at timestamptz,
  exit_px numeric,
  proceeds_sol numeric,                          -- SOL back, after fees and fixed tx costs
  pnl_sol numeric,
  pnl_usd numeric,
  exit_reason text,
  sol_usd numeric
);
create index if not exists positions_status_idx on positions (status);
create index if not exists positions_strategy_closed_idx on positions (strategy, closed_at desc);

create table if not exists rejections (
  id bigserial primary key,
  at timestamptz not null,
  slot int not null,
  strategy text not null,
  mint text not null,
  symbol text,
  filter text not null,
  reason text not null,
  data jsonb not null default '{}'
);
create index if not exists rejections_strategy_at_idx on rejections (strategy, at desc);
create index if not exists rejections_filter_idx on rejections (filter);

-- slot 0 = every wallet. The dashboard's kill switch flips these; the worker polls every 5 seconds.
create table if not exists kill_switch (
  slot int primary key,
  engaged boolean not null default false,
  reason text,
  updated_at timestamptz not null default now()
);
insert into kill_switch (slot, engaged) values (0, false) on conflict (slot) do nothing;

create table if not exists callouts (
  id uuid primary key,
  at timestamptz not null,
  slot int not null,
  strategy text not null,
  mint text not null,
  symbol text,
  text text not null,
  posted boolean not null default false,
  channel text
);
create index if not exists callouts_at_idx on callouts (at desc);

-- Per-strategy scoreboard after costs (the Phase 2 dashboard reads this).
create or replace view strategy_scores as
select strategy, variant, mode,
  count(*) filter (where status = 'closed') as trades,
  count(*) filter (where status = 'closed' and pnl_sol > 0) as wins,
  round(avg(pnl_sol) filter (where status = 'closed'), 6) as expectancy_sol,
  round(avg(pnl_sol) filter (where status = 'closed' and pnl_sol > 0), 6) as avg_win_sol,
  round(avg(pnl_sol) filter (where status = 'closed' and pnl_sol <= 0), 6) as avg_loss_sol,
  round(sum(pnl_sol) filter (where status = 'closed'), 6) as pnl_sol,
  round(sum(pnl_usd) filter (where status = 'closed'), 2) as pnl_usd,
  max(pnl_sol) as best_sol, min(pnl_sol) as worst_sol,
  count(*) filter (where status = 'open') as open_now
from positions group by strategy, variant, mode;

alter table orders enable row level security;
alter table positions enable row level security;
alter table rejections enable row level security;
alter table kill_switch enable row level security;
alter table callouts enable row level security;
