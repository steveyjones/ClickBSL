-- Applied live 14 Dec 2026 (version 20261214211858).
create table if not exists public.countersign_notices (
  document_id text not null,
  signer text not null check (signer in ('george','sally')),
  client_name text,
  agreement text,
  sent_at timestamptz not null default now(),
  primary key (document_id, signer)
);
alter table public.countersign_notices enable row level security;
comment on table public.countersign_notices is 'Agreements whose countersigning link has been emailed to George or Sally by the countersign-digest function (daily 12:00 UK).';

-- Daily at 12:00 UK: the job fires at 11:00 and 12:00 UTC and only runs when it is 12 o'clock in London.
-- select cron.schedule('countersign-digest-noon', '0 11,12 * * *',
--   $$select private.call_fn('countersign-digest','{}') where extract(hour from now() at time zone 'Europe/London') = 12$$);
