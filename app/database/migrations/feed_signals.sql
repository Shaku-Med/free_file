-- ============================================================
-- Feed signals: everything the feed learns from as viewers swipe reels.
--
-- get_reel_feed / feed_smart / get_related READ user_interest_scores,
-- user_creator_affinity and feed_impressions; record_feed_signals is the one
-- batched call that writes them. It also appends every reel a viewer left to
-- feed_events, the log a learned ranking needs (and the admin feed health page
-- reads): feed_impressions only remembers the last time each reel was seen.
--
-- Weighting: a fast skip records only an impression and an event; ~3s+ of
-- watching bumps the reel's categories and creator; 10s+ bumps them harder.
-- Scores are capped so no single binge pins a category forever.
--
-- Run in the Supabase SQL editor; safe to run again.
-- ============================================================

create table if not exists public.user_interest_scores (
  user_id           uuid not null,
  category          text not null,
  score             real not null default 0,
  interaction_count int not null default 0,
  last_updated      timestamptz not null default now(),
  constraint user_interest_scores_pkey primary key (user_id, category),
  constraint user_interest_scores_user_fkey foreign key (user_id) references users (id) on delete cascade
);

create index if not exists idx_user_interest_scores_user
  on public.user_interest_scores (user_id, score desc);

create table if not exists public.user_creator_affinity (
  user_id           uuid not null,
  creator_id        uuid not null,
  affinity_score    real not null default 0,
  interaction_count int not null default 0,
  last_interaction  timestamptz not null default now(),
  constraint user_creator_affinity_pkey primary key (user_id, creator_id),
  constraint user_creator_affinity_user_fkey foreign key (user_id) references users (id) on delete cascade,
  constraint user_creator_affinity_creator_fkey foreign key (creator_id) references users (id) on delete cascade
);

create index if not exists idx_user_creator_affinity_user
  on public.user_creator_affinity (user_id, affinity_score desc);

-- One row per reel a signed-in viewer left: where it came from, where it sat
-- in their deck, and how long they stayed. Likes are joined in when reading,
-- so they can't drift from the likes table. No foreign key to files: deleting
-- an upload shouldn't have to scan this log, and its rows age out anyway.
create table if not exists public.feed_events (
  id          bigint generated always as identity primary key,
  user_id     uuid not null references public.users (id) on delete cascade,
  file_id     uuid not null,
  session_id  uuid,
  surface     text not null default 'reels' check (surface in ('reels')),
  pool        text check (pool ~ '^[a-z_]{1,24}$'),
  position    smallint check (position >= 0),
  dwell_ms    integer not null check (dwell_ms between 0 and 900000),
  -- When the event reached the database: within a few minutes of the view.
  shown_at    timestamptz not null default now()
);

create index if not exists feed_events_user_time on public.feed_events (user_id, shown_at);
-- Rows arrive in time order, so a block range index covers the time filters
-- at a sliver of a btree's size.
create index if not exists feed_events_time on public.feed_events using brin (shown_at);

-- Batched signal recording. p_items: [{ "file_id": uuid, "dwell_ms": 5400,
-- "session_id": uuid|null, "pool": "trending"|null, "position": 3|null }, ...].
-- Caller (the app, service role) passes the AUTHENTICATED user id - never a
-- client-supplied one. The reel's owner and categories come from its files
-- row, so a scripted client can't invent categories or creators, or log reels
-- that don't exist; owner_id and categories in the items are ignored.
create or replace function record_feed_signals(
  p_user_id uuid,
  p_items   jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  itm          jsonb;
  v_file_id    uuid;
  v_owner_id   uuid;
  v_categories jsonb;
  v_dwell_ms   numeric;
  v_weight     double precision;
  v_cat        text;
  v_room       int;
begin
  if p_user_id is null or p_items is null or jsonb_typeof(p_items) <> 'array' then
    return;
  end if;

  -- Thirty days is plenty to learn from and keeps the log small on the free
  -- tier. Clearing a few hundred expired rows per call keeps up with the
  -- inserts without needing a scheduler.
  delete from feed_events
  where id in (
    select id from feed_events
    where shown_at < now() - interval '30 days'
    limit 500
  );

  -- A reel every four seconds for a whole hour still fits; this only stops
  -- one account from filling the log.
  select 1000 - count(*) into v_room
  from (
    select 1 from feed_events
    where user_id = p_user_id and shown_at > now() - interval '1 hour'
    limit 1000
  ) recent;

  for itm in select * from jsonb_array_elements(p_items) limit 50
  loop
    begin
      v_file_id := (itm ->> 'file_id')::uuid;
    exception when others then
      continue;
    end;
    if v_file_id is null then
      continue;
    end if;

    select f.owner_id, f.categories into v_owner_id, v_categories
    from files f where f.id = v_file_id;
    if not found then
      continue;
    end if;

    -- Impression: this reel was on screen; the feed's seen-window keys off it.
    insert into feed_impressions (user_id, file_id)
    values (p_user_id, v_file_id)
    on conflict (user_id, file_id) do update set seen_at = now();

    v_dwell_ms := least(greatest(coalesce((itm ->> 'dwell_ms')::numeric, 0), 0), 900000);

    if v_room > 0 then
      insert into feed_events (user_id, file_id, session_id, pool, position, dwell_ms)
      values (
        p_user_id,
        v_file_id,
        case when itm ->> 'session_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
             then (itm ->> 'session_id')::uuid end,
        case when itm ->> 'pool' ~ '^[a-z_]{1,24}$' then itm ->> 'pool' end,
        case when itm ->> 'position' ~ '^[0-9]{1,4}$' then (itm ->> 'position')::smallint end,
        v_dwell_ms::int
      );
      v_room := v_room - 1;
    end if;

    -- Interest/affinity only when the viewer actually watched a bit: a fast
    -- swipe-away is not taste, it is the opposite.
    if v_dwell_ms < 3000 then
      continue;
    end if;
    v_weight := case when v_dwell_ms >= 10000 then 2.0 else 1.0 end;

    for v_cat in
      select value from jsonb_array_elements_text(
        case when jsonb_typeof(v_categories) = 'array' then v_categories else '[]'::jsonb end
      ) limit 8
    loop
      if v_cat is null or length(trim(v_cat)) = 0 or length(v_cat) > 100 then
        continue;
      end if;
      insert into user_interest_scores (user_id, category, score, interaction_count, last_updated)
      values (p_user_id, trim(v_cat), v_weight::real, 1, now())
      on conflict (user_id, category) do update
        set score = least(user_interest_scores.score + excluded.score, 100),
            interaction_count = user_interest_scores.interaction_count + 1,
            last_updated = now();
    end loop;

    if v_owner_id is not null and v_owner_id <> p_user_id then
      insert into user_creator_affinity (user_id, creator_id, affinity_score, interaction_count, last_interaction)
      values (p_user_id, v_owner_id, v_weight::real, 1, now())
      on conflict (user_id, creator_id) do update
        set affinity_score = least(user_creator_affinity.affinity_score + excluded.affinity_score, 100),
            interaction_count = user_creator_affinity.interaction_count + 1,
            last_interaction = now();
    end if;
  end loop;
end;
$$;

revoke all on function record_feed_signals(uuid, jsonb) from public, anon, authenticated;
grant execute on function record_feed_signals(uuid, jsonb) to service_role;

-- How the reels feed is doing over the last p_days (UTC days, at most 30), for
-- the admin feed health page. A reel counts as watched through at 15s or 80%
-- of a shorter one, as skipped under 2s, and as liked when the like landed
-- while it was on screen (the event is written as the viewer leaves it).
create or replace function feed_health(p_days int default 14)
returns jsonb
language sql
stable
set search_path = public
as $$
  with span as (
    select current_date - (greatest(1, least(coalesce(p_days, 14), 30)) - 1) as since
  ),
  ev as (
    select
      e.user_id,
      e.session_id,
      coalesce(e.pool, 'unknown') as pool,
      e.dwell_ms,
      e.shown_at::date as day,
      e.dwell_ms < 2000 as skipped,
      e.dwell_ms >= case when f.duration > 0 then least(15000, f.duration * 800) else 15000 end as watched,
      exists (
        select 1 from likes l
        where l.user_id = e.user_id
          and l.file_id = e.file_id
          and l.created_at between e.shown_at - make_interval(secs => e.dwell_ms / 1000.0) - interval '10 minutes'
                               and e.shown_at + interval '10 minutes'
      ) as liked
    from feed_events e
    left join files f on f.id = e.file_id
    where e.shown_at >= (select since from span)
  ),
  per_session as (
    select day, sum(dwell_ms) as ms
    from ev
    where session_id is not null
    group by day, session_id
  ),
  active as (
    select distinct user_id, day from ev
  ),
  came_back as (
    select a.day,
           avg((exists (select 1 from active b where b.user_id = a.user_id and b.day = a.day + 1))::int) as rate
    from active a
    where a.day < current_date
    group by a.day
  ),
  daily as (
    select
      ev.day,
      count(*) as views,
      count(distinct ev.user_id) as viewers,
      count(distinct ev.session_id) as sessions,
      round(avg(ev.skipped::int), 3) as skip_rate,
      round(avg(ev.watched::int), 3) as watched_rate,
      round(avg(ev.liked::int), 3) as like_rate
    from ev
    group by ev.day
  ),
  pools as (
    select
      pool,
      count(*) as views,
      round(avg(dwell_ms) / 1000.0, 1) as avg_seconds,
      round(avg(skipped::int), 3) as skip_rate,
      round(avg(watched::int), 3) as watched_rate,
      round(avg(liked::int), 3) as like_rate
    from ev
    group by pool
  )
  select jsonb_build_object(
    'since', (select since from span),
    'days', coalesce((
      select jsonb_agg(jsonb_build_object(
        'day', d.day,
        'views', d.views,
        'viewers', d.viewers,
        'sessions', d.sessions,
        'session_minutes', (select round(avg(s.ms) / 60000.0, 1) from per_session s where s.day = d.day),
        'skip_rate', d.skip_rate,
        'watched_rate', d.watched_rate,
        'like_rate', d.like_rate,
        'came_back_rate', (select round(c.rate, 3) from came_back c where c.day = d.day)
      ) order by d.day desc)
      from daily d
    ), '[]'::jsonb),
    'pools', coalesce((
      select jsonb_agg(to_jsonb(p) order by p.views desc) from pools p
    ), '[]'::jsonb),
    'totals', jsonb_build_object(
      'views', (select count(*) from ev),
      'viewers', (select count(distinct user_id) from ev),
      'session_minutes', (select round(avg(ms) / 60000.0, 1) from per_session),
      'skip_rate', (select round(avg(skipped::int), 3) from ev),
      'watched_rate', (select round(avg(watched::int), 3) from ev),
      'like_rate', (select round(avg(liked::int), 3) from ev),
      'stored_rows', (select greatest(reltuples, 0)::bigint from pg_class where oid = 'public.feed_events'::regclass),
      'stored_size', pg_size_pretty(pg_total_relation_size('public.feed_events'))
    )
  );
$$;

revoke all on function feed_health(int) from public, anon, authenticated;
grant execute on function feed_health(int) to service_role;

-- RLS: app uses the service role (bypasses RLS); enabling with owner-only
-- policies locks these tables for the anon/auth keys (custom auth -> denied).
alter table public.user_interest_scores enable row level security;
drop policy if exists user_interest_scores_owner on public.user_interest_scores;
create policy user_interest_scores_owner on public.user_interest_scores
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

alter table public.user_creator_affinity enable row level security;
drop policy if exists user_creator_affinity_owner on public.user_creator_affinity;
create policy user_creator_affinity_owner on public.user_creator_affinity
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

alter table public.feed_impressions enable row level security;
drop policy if exists feed_impressions_owner on public.feed_impressions;
create policy feed_impressions_owner on public.feed_impressions
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- No policies at all: only the service role reads or writes the event log.
alter table public.feed_events enable row level security;
revoke all on public.feed_events from anon, authenticated;
