-- ============================================================
-- Reel feed v3: taste and the session decide the order
-- ============================================================
-- get_reel_feed (v2) ranked reels on category labels and creators, then gave
-- about two thirds of the final order to a seeded shuffle. It never read the
-- embedding every upload carries, so the Reels tab felt random next to Home.
--
-- v3 ranks on two things the viewer actually did:
--   * their taste vector (user_taste_vector, the same one Home's get_feed_v8 uses)
--   * this session: reels they just watched through pull similar ones forward,
--     and reels they swiped straight past push similar ones back
--
-- About half of each page comes from the "for you" pool. Trending and fresh
-- keep a share, and discovery deliberately shows good reels from outside the
-- viewer's taste so the feed can still learn something new. Pools are woven
-- together by rank instead of shuffled, so the best match leads the page.
--
-- A viewer with no taste and no session gets v2's cold start mix.
--
-- Rollout: the live get_reel_feed is left untouched. The app calls v3 and
-- falls back to it while v3 is missing. Run in the Supabase SQL editor after
-- taste_vector_recommendations.sql (it needs user_taste_vector). Safe to re-run.
-- ============================================================

DROP FUNCTION IF EXISTS public.get_reel_feed_v3;

CREATE OR REPLACE FUNCTION public.get_reel_feed_v3(
  p_user_id         uuid    DEFAULT NULL,
  p_limit           int     DEFAULT 15,
  p_category        text    DEFAULT NULL,
  p_seed            text    DEFAULT 'default',
  p_cursor_pos      int     DEFAULT 0,
  p_exclude_ids     uuid[]  DEFAULT '{}'::uuid[],
  p_max_duration    numeric DEFAULT 600.0,
  p_session_cats    text[]  DEFAULT '{}'::text[],
  p_watched_ids     uuid[]  DEFAULT '{}'::uuid[],
  -- Reels watched through this session, oldest first.
  p_session_liked   uuid[]  DEFAULT '{}'::uuid[],
  -- Reels swiped past within a couple of seconds this session.
  p_session_skipped uuid[]  DEFAULT '{}'::uuid[]
)
RETURNS TABLE (
  id               uuid,
  created_at       timestamptz,
  endpoint         text,
  filename         text,
  unique_id        text,
  file_size        text,
  file_type        text,
  is_adult         boolean,
  owner_id         uuid,
  is_public        boolean,
  file_description text,
  file_title       text,
  default_thumbnail text,
  preview_endpoint text,
  view_count       numeric,
  share_count      numeric,
  is_reel          boolean,
  duration         numeric,
  categories       jsonb,
  tags             jsonb,
  colors           jsonb,
  metadata         jsonb,
  captions         jsonb,
  like_count       bigint,
  dislike_count    bigint,
  comment_count    bigint,
  engagement_score float,
  feed_pool        text,
  owner_username   text,
  owner_profile_pic text,
  owner_verified   boolean,
  owner_about      text,
  user_has_liked   boolean,
  user_has_disliked boolean,
  original_file_id uuid,
  original_unique_id text,
  original_title   text,
  original_filename text,
  original_default_thumbnail text,
  original_created_at timestamptz
)
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
DECLARE
  v_limit      int := LEAST(GREATEST(COALESCE(p_limit, 15), 1), 50);
  v_page_mult  int := 10;
  -- Only the most recent few steer: what someone watched ten minutes ago says
  -- less about the next swipe than what they watched just now.
  v_liked      uuid[] := (COALESCE(p_session_liked, '{}'::uuid[]))[
                   GREATEST(cardinality(COALESCE(p_session_liked, '{}'::uuid[])) - 11, 1)
                   : cardinality(COALESCE(p_session_liked, '{}'::uuid[]))];
  v_skipped    uuid[] := (COALESCE(p_session_skipped, '{}'::uuid[]))[
                   GREATEST(cardinality(COALESCE(p_session_skipped, '{}'::uuid[])) - 19, 1)
                   : cardinality(COALESCE(p_session_skipped, '{}'::uuid[]))];
  v_taste      vector(384);
  v_has_taste  boolean := false;
  v_has_session boolean := false;
  v_skip_count int := 0;
  v_has_skips  boolean := false;
  v_skip_band  float := 0.0;
  v_personal   boolean;
  v_you_lim    int;
  v_trend_lim  int;
  v_fresh_lim  int;
  v_pop_lim    int;
  v_disc_lim   int;
BEGIN
  IF p_user_id IS NOT NULL THEN
    v_taste := user_taste_vector(p_user_id);
    v_has_taste := v_taste IS NOT NULL;
  END IF;

  -- The ids come from the browser, so only public, finished uploads may steer:
  -- a private file's embedding must not shape anyone's feed.
  v_has_session := EXISTS (
    SELECT 1 FROM files f
    WHERE f.id = ANY(v_liked) AND f.embedding IS NOT NULL
      AND f.is_public = true AND f.upload_status = 'complete'
  );
  SELECT COUNT(*) INTO v_skip_count
  FROM files f
  WHERE f.id = ANY(v_skipped) AND f.embedding IS NOT NULL
    AND f.is_public = true AND f.upload_status = 'complete';
  v_has_skips := v_skip_count > 0;
  -- Each skip holds back the tenth of the catalog closest to it, three or more
  -- hold back the closest three tenths. One skip is a weak signal; a run of
  -- them is not.
  v_skip_band := LEAST(0.10 * v_skip_count, 0.30);
  v_personal := v_has_taste OR v_has_session;

  IF v_personal THEN
    v_you_lim   := CEIL(v_limit * 0.50)::int;
    v_trend_lim := GREATEST(ROUND(v_limit * 0.15)::int, 1);
    v_fresh_lim := GREATEST(ROUND(v_limit * 0.15)::int, 1);
    v_pop_lim   := 0;
    v_disc_lim  := GREATEST(v_limit - v_you_lim - v_trend_lim - v_fresh_lim, 1);
  ELSE
    v_you_lim   := 0;
    v_trend_lim := GREATEST(CEIL(v_limit * 0.35)::int, 1);
    v_fresh_lim := GREATEST(CEIL(v_limit * 0.30)::int, 1);
    v_pop_lim   := GREATEST(CEIL(v_limit * 0.20)::int, 1);
    v_disc_lim  := GREATEST(v_limit - v_trend_lim - v_fresh_lim - v_pop_lim, 1);
  END IF;

  RETURN QUERY
  WITH
  user_likes AS (
    SELECT l.file_id FROM likes l
    WHERE l.user_id = p_user_id AND p_user_id IS NOT NULL
  ),
  user_dislikes AS (
    SELECT d.file_id FROM dislike d
    WHERE d.user_id = p_user_id AND p_user_id IS NOT NULL
  ),
  user_seen AS (
    SELECT DISTINCT fi.file_id FROM feed_impressions fi
    WHERE fi.user_id = p_user_id AND p_user_id IS NOT NULL
      AND fi.seen_at > now() - interval '14 days'
  ),
  user_interests AS (
    SELECT uis.category, uis.score AS interest_score
    FROM user_interest_scores uis
    WHERE uis.user_id = p_user_id AND p_user_id IS NOT NULL
    ORDER BY uis.score DESC
    LIMIT 20
  ),
  creator_aff AS (
    SELECT uca.creator_id, uca.affinity_score
    FROM user_creator_affinity uca
    WHERE uca.user_id = p_user_id AND p_user_id IS NOT NULL
    ORDER BY uca.affinity_score DESC
    LIMIT 50
  ),
  neg_files AS (
    SELECT ns.file_id FROM feed_negative_signals ns
    WHERE ns.user_id = p_user_id AND p_user_id IS NOT NULL
      AND ns.signal_type = 'not_interested' AND ns.file_id IS NOT NULL
  ),
  neg_creators AS (
    SELECT ns.creator_id FROM feed_negative_signals ns
    WHERE ns.user_id = p_user_id AND p_user_id IS NOT NULL
      AND ns.signal_type = 'hide_creator' AND ns.creator_id IS NOT NULL
  ),
  neg_categories AS (
    SELECT ns.category FROM feed_negative_signals ns
    WHERE ns.user_id = p_user_id AND p_user_id IS NOT NULL
      AND ns.signal_type = 'hide_category' AND ns.category IS NOT NULL
  ),
  sub_channels AS (
    SELECT s.channel_id FROM subscriptions s
    WHERE s.subscriber_id = p_user_id AND p_user_id IS NOT NULL
  ),
  -- The newest watch counts fully, each one before it a little less. Built
  -- once per call rather than once per candidate reel.
  sess_liked AS MATERIALIZED (
    SELECT f.embedding,
           power(0.85, (cardinality(v_liked) - s.ord)::float8) AS w
    FROM unnest(v_liked) WITH ORDINALITY AS s(file_id, ord)
    JOIN files f ON f.id = s.file_id
    WHERE f.embedding IS NOT NULL
      AND f.is_public = true AND f.upload_status = 'complete'
  ),
  sess_skipped AS MATERIALIZED (
    SELECT f.embedding
    FROM unnest(v_skipped) AS s(file_id)
    JOIN files f ON f.id = s.file_id
    WHERE f.embedding IS NOT NULL
      AND f.is_public = true AND f.upload_status = 'complete'
  ),

  base_raw AS (
    SELECT
      f.id,
      f.created_at,
      f.endpoint,
      f.filename,
      f.unique_id,
      f.file_size,
      f.file_type,
      f.is_adult,
      f.owner_id,
      f.is_public,
      f.file_description,
      f.file_title,
      COALESCE(f.default_thumbnail, (SELECT t #>> '{}' FROM unnest(f.thumbnails) AS t WHERE (t #>> '{}') LIKE '%thumbnail_preview.jpg' LIMIT 1)) AS default_thumbnail,
      f.preview_endpoint,
      f.view_count,
      f.share_count,
      f.is_reel,
      f.original_file_id,
      f.duration,
      f.categories,
      f.tags,
      f.colors,
      f.metadata,
      f.captions,
      COALESCE(es.like_count, 0)    AS _like_count,
      COALESCE(es.dislike_count, 0) AS _dislike_count,
      COALESCE(es.comment_count, 0) AS _comment_count,
      (ul.file_id IS NOT NULL)      AS _user_liked,
      (ud.file_id IS NOT NULL)      AS _user_disliked,
      (us.file_id IS NOT NULL OR f.id = ANY(COALESCE(p_watched_ids, '{}'::uuid[]))) AS _is_seen,
      (sc.channel_id IS NOT NULL)   AS _is_subscribed,

      (COALESCE(es.like_count, 0) + COALESCE(es.comment_count, 0) + f.share_count)::float
        / GREATEST(f.view_count, 1)::float AS _eng_rate,

      (COALESCE(es.like_count, 0) + COALESCE(es.comment_count, 0) + f.share_count + f.view_count)::float
        AS _total_eng,

      CASE WHEN (COALESCE(es.like_count, 0) + COALESCE(es.dislike_count, 0)) > 0 THEN
        COALESCE(es.like_count, 0)::float / (COALESCE(es.like_count, 0) + COALESCE(es.dislike_count, 0))::float
      ELSE 0.5 END AS _like_ratio,

      EXTRACT(EPOCH FROM (now() - f.created_at)) / 3600.0 AS _hours_old,

      COALESCE(
        (
          SELECT SUM(ui.interest_score)::float
          FROM user_interests ui
          WHERE jsonb_typeof(f.categories) = 'array'
            AND EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(f.categories) AS fc(cat)
              WHERE fc.cat = ui.category
            )
        ),
        0.0
      ) AS _interest_score,

      COALESCE(ca.affinity_score, 0.0)::float AS _creator_affinity,

      CASE WHEN cardinality(COALESCE(p_session_cats, '{}'::text[])) > 0
           AND jsonb_typeof(f.categories) = 'array'
           AND EXISTS (
             SELECT 1 FROM jsonb_array_elements_text(f.categories) AS fc(cat)
             WHERE fc.cat = ANY(p_session_cats)
           )
      THEN 1.0 ELSE 0.0 END AS _session_boost,

      ((abs(hashtext(f.id::text || p_seed)::bigint) % 1000000)::float / 1000000.0) AS _shuffle,

      CASE WHEN v_has_taste AND f.embedding IS NOT NULL
           THEN (1.0 - (f.embedding <=> v_taste))::float
      END AS _taste_raw,
      CASE WHEN v_has_session AND f.embedding IS NOT NULL
           THEN (SELECT MAX((1.0 - (f.embedding <=> sl.embedding)) * sl.w) FROM sess_liked sl)::float
      END AS _sess_raw,
      CASE WHEN v_has_skips AND f.embedding IS NOT NULL
           THEN (SELECT MAX(1.0 - (f.embedding <=> sk.embedding)) FROM sess_skipped sk)::float
      END AS _skip_raw

    FROM files f
    LEFT JOIN file_engagement_stats es ON es.file_id = f.id
    LEFT JOIN user_likes ul ON ul.file_id = f.id
    LEFT JOIN user_dislikes ud ON ud.file_id = f.id
    LEFT JOIN user_seen us ON us.file_id = f.id
    LEFT JOIN sub_channels sc ON sc.channel_id = f.owner_id
    LEFT JOIN creator_aff ca ON ca.creator_id = f.owner_id
    WHERE f.is_public = true
      AND f.is_adult = false
      AND f.upload_status = 'complete'
      AND f.is_reel = true
      AND NOT EXISTS (
        SELECT 1 FROM files_series_episode_items esi
        WHERE esi.file_id = f.unique_id
      )
      AND (p_user_id IS NULL OR f.owner_id IS DISTINCT FROM p_user_id)
      AND (p_max_duration IS NULL OR f.duration IS NULL OR f.duration <= p_max_duration)
      AND (p_category IS NULL OR f.categories @> to_jsonb(p_category))
      AND ud.file_id IS NULL
      AND NOT (f.id = ANY(COALESCE(p_exclude_ids, '{}'::uuid[])))
      AND f.id NOT IN (SELECT nf.file_id FROM neg_files nf)
      AND f.owner_id NOT IN (SELECT nc.creator_id FROM neg_creators nc)
      AND NOT EXISTS (
        SELECT 1 FROM neg_categories ngc
        WHERE jsonb_typeof(f.categories) = 'array'
          AND EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(f.categories) AS fc(cat)
            WHERE fc.cat = ngc.category
          )
      )
  ),

  -- Raw cosine values bunch up differently per viewer, so each signal becomes
  -- a percentile in this candidate set: 1.0 is the closest reel, 0.0 the
  -- furthest. A signal the viewer doesn't have is 0 for every row.
  base_pct AS (
    SELECT br.*,
      CASE WHEN v_has_taste
           THEN percent_rank() OVER (ORDER BY br._taste_raw ASC NULLS FIRST) ELSE 0.0 END::float AS _taste,
      CASE WHEN v_has_session
           THEN percent_rank() OVER (ORDER BY br._sess_raw ASC NULLS FIRST) ELSE 0.0 END::float AS _sess,
      CASE WHEN v_has_skips
           THEN percent_rank() OVER (ORDER BY br._skip_raw ASC NULLS FIRST) ELSE 0.0 END::float AS _skip
    FROM base_raw br
  ),

  base AS (
    SELECT bp.*,
      -- The session leads when there is one: it is what they want right now.
      -- Cubed, so only reels really close to what they just watched rise; a
      -- percentile alone lifts unrelated reels nearly as much.
      (CASE
         WHEN v_has_session AND v_has_taste THEN 0.55 * power(bp._sess, 3) + 0.45 * bp._taste
         WHEN v_has_session THEN power(bp._sess, 3)
         ELSE bp._taste
       END)::float AS _affinity,
      -- Anything in the band near a skip loses a quarter, a near copy of it half.
      (CASE WHEN v_has_skips AND bp._skip >= 1.0 - v_skip_band
            THEN 0.25 + (bp._skip - (1.0 - v_skip_band)) / v_skip_band * 0.25
            ELSE 0.0
       END)::float AS _skip_pen
    FROM base_pct bp
  ),

  pool_foryou AS (
    SELECT b.*, 'foryou'::text AS _pool, v_you_lim AS _lim,
      ROW_NUMBER() OVER (
        ORDER BY
          b._is_seen ASC,
          b._affinity * 0.72
          - b._skip_pen
          + b._like_ratio * 0.08
          + LEAST(b._creator_affinity / 20.0, 0.06)
          + (CASE WHEN b._is_subscribed THEN 0.06 ELSE 0.0 END)
          + b._shuffle * 0.08
          DESC
      ) AS _rn
    FROM base b
    WHERE v_you_lim > 0
      AND (b._taste_raw IS NOT NULL OR b._sess_raw IS NOT NULL)
  ),

  pool_trending AS (
    SELECT b.*, 'trending'::text AS _pool, v_trend_lim AS _lim,
      ROW_NUMBER() OVER (
        ORDER BY
          b._is_seen ASC,
          LEAST(b._eng_rate, 1.0) * 0.25
          + b._like_ratio * 0.15
          + b._affinity * 0.30
          - b._skip_pen
          + LEAST(b._interest_score / 20.0, 0.10)
          + b._session_boost * 0.05
          + b._shuffle * 0.15
          DESC
      ) AS _rn
    FROM base b
    WHERE b._total_eng >= 2
      AND b.id NOT IN (SELECT p.id FROM pool_foryou p WHERE p._rn <= v_you_lim * v_page_mult)
  ),

  pool_fresh AS (
    SELECT b.*, 'fresh'::text AS _pool, v_fresh_lim AS _lim,
      ROW_NUMBER() OVER (
        ORDER BY
          b._is_seen ASC,
          (1.0 - LEAST(b._hours_old / 48.0, 1.0)) * 0.35
          + b._affinity * 0.30
          - b._skip_pen
          + LEAST(b._interest_score / 20.0, 0.10)
          + b._session_boost * 0.05
          + b._shuffle * 0.20
          DESC
      ) AS _rn
    FROM base b
    WHERE b._hours_old <= 48
      AND b.id NOT IN (SELECT p.id FROM pool_foryou p WHERE p._rn <= v_you_lim * v_page_mult)
      AND b.id NOT IN (SELECT p.id FROM pool_trending p WHERE p._rn <= v_trend_lim * v_page_mult)
  ),

  -- Only used for a viewer with nothing to go on yet.
  pool_popular AS (
    SELECT b.*, 'popular'::text AS _pool, v_pop_lim AS _lim,
      ROW_NUMBER() OVER (
        ORDER BY
          b._is_seen ASC,
          LN(GREATEST(b._total_eng, 1)) * 0.35
          + b._like_ratio * 0.20
          + LEAST(b._interest_score / 20.0, 0.10)
          + b._shuffle * 0.35
          - b._skip_pen
          DESC
      ) AS _rn
    FROM base b
    WHERE v_pop_lim > 0
      AND b.id NOT IN (SELECT p.id FROM pool_trending p WHERE p._rn <= v_trend_lim * v_page_mult)
      AND b.id NOT IN (SELECT p.id FROM pool_fresh p WHERE p._rn <= v_fresh_lim * v_page_mult)
  ),

  -- Well liked reels from outside the viewer's taste: the one pool meant to
  -- show what they would not have picked, so the feed can learn more.
  pool_discovery AS (
    SELECT b.*, 'discovery'::text AS _pool, v_disc_lim AS _lim,
      ROW_NUMBER() OVER (
        ORDER BY
          b._is_seen ASC,
          b._like_ratio * 0.25
          + LEAST(LN(GREATEST(b._total_eng, 1)) / 10.0, 0.20)
          + b._session_boost * 0.05
          + b._shuffle * 0.50
          DESC
      ) AS _rn
    FROM base b
    -- Outside their taste, but never what they just skipped.
    WHERE b._skip_pen = 0
      AND (NOT v_personal OR b._affinity < 0.5)
      AND b.id NOT IN (SELECT p.id FROM pool_foryou p WHERE p._rn <= v_you_lim * v_page_mult)
      AND b.id NOT IN (SELECT p.id FROM pool_trending p WHERE p._rn <= v_trend_lim * v_page_mult)
      AND b.id NOT IN (SELECT p.id FROM pool_fresh p WHERE p._rn <= v_fresh_lim * v_page_mult)
      AND b.id NOT IN (SELECT p.id FROM pool_popular p WHERE p._rn <= v_pop_lim * v_page_mult)
  ),

  combined AS (
    SELECT * FROM pool_foryou    WHERE _rn <= v_you_lim   * v_page_mult
    UNION ALL
    SELECT * FROM pool_trending  WHERE _rn <= v_trend_lim * v_page_mult
    UNION ALL
    SELECT * FROM pool_fresh     WHERE _rn <= v_fresh_lim * v_page_mult
    UNION ALL
    SELECT * FROM pool_popular   WHERE _rn <= v_pop_lim   * v_page_mult
    UNION ALL
    SELECT * FROM pool_discovery WHERE _rn <= v_disc_lim  * v_page_mult
  ),

  -- Each pool's picks are spread evenly through the page in their own order:
  -- a pool with half the slots fills every other one. A little jitter keeps
  -- the pattern from repeating exactly.
  slotted AS (
    SELECT c.*,
      ((c._rn - 0.5
        + (((abs(hashtext(c.id::text || p_seed || 'slot')::bigint) % 1000000)::float / 1000000.0) - 0.5) * 0.6
       ) / c._lim)::float AS _slot
    FROM combined c
  ),

  -- One uploader can't take over the deck: each creator's reels after the
  -- first two (three for a subscription) wait behind everyone else's.
  creator_capped AS (
    SELECT sl.*,
      ROW_NUMBER() OVER (PARTITION BY sl.owner_id ORDER BY sl._is_seen, sl._slot) AS _creator_rn
    FROM slotted sl
  ),
  positioned AS (
    SELECT cc.*,
      ROW_NUMBER() OVER (
        ORDER BY
          ((cc._creator_rn - 1) / (CASE WHEN cc._is_subscribed THEN 3 ELSE 2 END)) ASC,
          cc._is_seen ASC,
          cc._slot ASC
      ) AS _final_pos
    FROM creator_capped cc
    WHERE cc._creator_rn <= GREATEST(1, CEIL(v_limit * v_page_mult * 0.05)::int)
  )

  SELECT
    s.id,
    s.created_at,
    s.endpoint,
    s.filename,
    s.unique_id,
    s.file_size,
    s.file_type,
    s.is_adult,
    s.owner_id,
    s.is_public,
    s.file_description,
    s.file_title,
    s.default_thumbnail,
    s.preview_endpoint,
    s.view_count,
    s.share_count,
    s.is_reel,
    s.duration,
    s.categories,
    s.tags,
    s.colors,
    s.metadata,
    s.captions,
    s._like_count,
    s._dislike_count,
    s._comment_count,
    (
      (s._affinity - s._skip_pen) * 40.0
      + LEAST(s._interest_score / 5.0, 15.0)
      + LEAST(s._creator_affinity / 3.0, 10.0)
      + LEAST(s._eng_rate, 1.0) * 10.0
      + s._like_ratio * 10.0
      + EXP(-s._hours_old / 168.0)::float * 5.0
      + LN(GREATEST(s._total_eng, 1))::float * 5.0
    )::float AS engagement_score,
    s._pool,
    u.username,
    u.profile_pic,
    u.verified,
    u.about,
    s._user_liked,
    s._user_disliked,
    s.original_file_id,
    orig.unique_id,
    orig.file_title,
    orig.filename,
    COALESCE(orig.default_thumbnail, (SELECT t #>> '{}' FROM unnest(orig.thumbnails) AS t WHERE (t #>> '{}') LIKE '%thumbnail_preview.jpg' LIMIT 1)),
    orig.created_at
  FROM positioned s
  JOIN users u ON u.id = s.owner_id
  -- Sound chip: only a public, finished original is shown.
  LEFT JOIN files orig ON orig.id = s.original_file_id
    AND orig.is_public = true
    AND orig.is_adult = false
    AND orig.upload_status = 'complete'
  WHERE s._final_pos > COALESCE(p_cursor_pos, 0)
  ORDER BY s._final_pos ASC
  LIMIT v_limit;
END;
$$;

-- Server only. It takes the viewer's id as a parameter, so the public roles
-- must not be able to call it with someone else's.
REVOKE ALL ON FUNCTION public.get_reel_feed_v3(uuid, int, text, text, int, uuid[], numeric, text[], uuid[], uuid[], uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_reel_feed_v3(uuid, int, text, text, int, uuid[], numeric, text[], uuid[], uuid[], uuid[]) TO service_role;
