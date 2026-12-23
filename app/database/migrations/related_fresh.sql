-- ============================================================
-- Related videos v8: about this video, picked for this viewer, not a rerun
-- ============================================================
-- v7 showed much the same list on every video: ties were broken by a seed that
-- ignored the video, the viewer's taste outweighed how close a video was, and
-- finished videos were never pushed down.
--
-- Run by hand in the Supabase SQL editor, after taste_vector_recommendations.sql.
-- Safe to run again. Until it runs the app keeps using get_related_v7.
-- Undo: DROP FUNCTION public.get_related_v8;

DROP FUNCTION IF EXISTS public.get_related_v8;

CREATE OR REPLACE FUNCTION public.get_related_v8(
  p_file_id            uuid,
  p_user_id            uuid    DEFAULT NULL,
  p_limit              int     DEFAULT 20,
  p_cursor_pos         int     DEFAULT 0,
  p_exclude_ids        uuid[]  DEFAULT '{}'::uuid[],
  p_session_cats       text[]  DEFAULT '{}'::text[],
  p_session_seed       text    DEFAULT NULL,
  p_seen_creator_ids   uuid[]  DEFAULT '{}'::uuid[],
  p_kind               text    DEFAULT NULL,
  -- How much the viewer's own taste bends the list away from the video. The
  -- sidebar stays about the video (1.0); up next is about what this viewer will
  -- watch next, so it leans further. Clamped to 0..3.
  p_taste_weight       float   DEFAULT 1.0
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
  is_series_main   boolean,
  is_files_series_item boolean,
  file_series_id   uuid,
  file_series_episode_id uuid,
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
  feed_reel_cluster_id bigint,
  owner_username    text,
  owner_profile_pic text,
  owner_verified    boolean,
  owner_about       text,
  user_has_liked    boolean,
  user_has_disliked boolean
)
LANGUAGE plpgsql STABLE
SET search_path = public
AS $$
DECLARE
  v_owner_id   uuid;
  v_tags       jsonb;
  v_categories jsonb;
  v_file_type  text;
  v_embedding  vector(384);
  v_lang       text;
  v_has_lane   boolean;
  v_seed       text;
  v_taste      vector(384);
  v_has_taste  boolean := false;
  v_taste_w    float := LEAST(GREATEST(COALESCE(p_taste_weight, 1.0), 0.0), 3.0);
BEGIN
  SELECT f.owner_id, f.tags, f.categories, f.file_type, f.embedding, f.content_language
  INTO v_owner_id, v_tags, v_categories, v_file_type, v_embedding, v_lang
  FROM files f
  WHERE f.id = p_file_id AND f.is_public = true;

  IF v_owner_id IS NULL THEN RETURN; END IF;

  IF p_user_id IS NOT NULL AND v_taste_w > 0 THEN
    v_taste := user_taste_vector(p_user_id);
    v_has_taste := v_taste IS NOT NULL;
  END IF;

  v_has_lane := v_categories IS NOT NULL
    AND jsonb_typeof(v_categories) = 'array'
    AND jsonb_array_length(v_categories) > 0;

  -- The video is part of the seed, so ties fall differently on every page.
  -- Without it the same few videos won them everywhere.
  v_seed := COALESCE(NULLIF(p_session_seed, ''),
    COALESCE(p_user_id::text, 'anon') || ':' ||
    (EXTRACT(EPOCH FROM now())::bigint / 21600)::text) || ':' || p_file_id::text;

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
  subscribed_creators AS (
    SELECT s.channel_id AS creator_id
    FROM subscriptions s
    WHERE s.subscriber_id = p_user_id AND p_user_id IS NOT NULL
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
  -- What this viewer already finished, and how fresh that is: 1 just now, half
  -- that every 180 days, so an old favourite can come back.
  finished AS MATERIALIZED (
    SELECT x.file_id,
           power(0.5, GREATEST(EXTRACT(EPOCH FROM (now() - MAX(x.at))), 0) / 86400.0 / 180.0)::float AS fresh
    FROM (
      SELECT * FROM (
        SELECT wt.file_id, wt.created_at AS at
        FROM file_watch_time wt
        WHERE wt.user_id = p_user_id AND p_user_id IS NOT NULL AND wt.watch_percentage >= 0.8
        ORDER BY wt.created_at DESC LIMIT 1000
      ) w1
      UNION ALL
      SELECT * FROM (
        SELECT wp.file_id, wp.updated_at
        FROM user_watch_progress wp
        WHERE wp.user_id = p_user_id AND p_user_id IS NOT NULL
          AND wp.duration_s > 0 AND wp.current_time_s >= wp.duration_s * 0.8
        ORDER BY wp.updated_at DESC LIMIT 1000
      ) w2
    ) x
    GROUP BY x.file_id
  ),

  candidates_raw AS (
    SELECT
      f.id, f.created_at, f.endpoint, f.filename, f.unique_id, f.file_size,
      f.file_type, f.is_adult, f.owner_id, f.is_public, f.file_description, f.file_title,
      COALESCE(f.default_thumbnail, (SELECT t #>> '{}' FROM unnest(f.thumbnails) AS t WHERE (t #>> '{}') LIKE '%thumbnail_preview.jpg' LIMIT 1)) AS default_thumbnail,
      f.preview_endpoint,
      f.view_count, f.share_count, f.is_reel, f.is_series_main, f.is_files_series_item,
      f.file_series_id, f.file_series_episode_id, f.duration, f.categories, f.tags, f.colors, f.metadata, f.captions,
      COALESCE(es.like_count, 0)    AS _like_count,
      COALESCE(es.dislike_count, 0) AS _dislike_count,
      COALESCE(es.comment_count, 0) AS _comment_count,
      (ul.file_id IS NOT NULL)      AS _user_liked,
      (ud.file_id IS NOT NULL)      AS _user_disliked,
      (COALESCE(es.like_count, 0) + COALESCE(es.comment_count, 0) + f.share_count + f.view_count)::float AS _total_eng,

      -- 0 shares a category with this video and comes first. Something watched
      -- in the last months gives that place up to a video still unseen.
      CASE
        WHEN COALESCE(fin.fresh, 0.0) > 0.4 THEN 1
        WHEN NOT v_has_lane THEN 0
        WHEN f.categories IS NOT NULL AND jsonb_typeof(f.categories) = 'array'
             AND EXISTS (
               SELECT 1 FROM jsonb_array_elements_text(v_categories) AS vc(cat)
               JOIN jsonb_array_elements_text(f.categories) AS fc(cat) ON vc.cat = fc.cat
             )
        THEN 0 ELSE 1
      END AS _lane,

      CASE WHEN v_embedding IS NOT NULL AND f.embedding IS NOT NULL
           THEN (f.embedding <=> v_embedding)::float
      END AS _distance,

      (
        CASE WHEN f.owner_id = v_owner_id THEN 60.0 ELSE 0.0 END
        + CASE
            WHEN v_tags IS NOT NULL AND f.tags IS NOT NULL
                 AND EXISTS (
                   SELECT 1 FROM jsonb_array_elements_text(COALESCE(v_tags, '[]'::jsonb)) AS vt(tag)
                   JOIN jsonb_array_elements_text(COALESCE(f.tags, '[]'::jsonb)) AS ft(tag) ON vt.tag = ft.tag
                 )
            THEN 50.0 ELSE 0.0 END
        + CASE
            WHEN v_categories IS NOT NULL AND f.categories IS NOT NULL
                 AND EXISTS (
                   SELECT 1 FROM jsonb_array_elements_text(COALESCE(v_categories, '[]'::jsonb)) AS vc(cat)
                   JOIN jsonb_array_elements_text(COALESCE(f.categories, '[]'::jsonb)) AS fc(cat) ON vc.cat = fc.cat
                 )
            THEN 25.0 ELSE 0.0 END
        + CASE
            WHEN v_file_type IS NOT NULL AND f.file_type IS NOT NULL
                 AND split_part(f.file_type, '/', 1) = split_part(v_file_type, '/', 1)
            THEN 20.0 ELSE 0.0 END
        + CASE
            WHEN v_lang IS NOT NULL AND f.content_language = v_lang
            THEN 15.0 ELSE 0.0 END
      )::float AS _rel_score,

      COALESCE(
        (
          SELECT SUM(ui.interest_score)::float
          FROM user_interests ui
          WHERE f.categories IS NOT NULL
            AND jsonb_typeof(f.categories) = 'array'
            AND EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(COALESCE(f.categories, '[]'::jsonb)) AS fc(cat)
              WHERE fc.cat = ui.category
            )
        ), 0.0
      ) AS _interest_score,

      COALESCE(ca.affinity_score, 0.0)::float AS _creator_affinity,

      CASE WHEN p_session_cats IS NOT NULL AND array_length(p_session_cats, 1) > 0
           AND f.categories IS NOT NULL AND jsonb_typeof(f.categories) = 'array'
           AND EXISTS (
             SELECT 1 FROM jsonb_array_elements_text(COALESCE(f.categories, '[]'::jsonb)) AS fc(cat)
             WHERE fc.cat = ANY(p_session_cats)
           )
      THEN 15.0 ELSE 0.0 END AS _session_boost,

      CASE WHEN sc.creator_id IS NOT NULL THEN 35.0 ELSE 0.0 END AS _sub_boost,

      CASE
        WHEN sc.creator_id IS NOT NULL
         AND f.created_at > now() - interval '30 days'
        THEN 25.0 * (1.0 - EXTRACT(EPOCH FROM (now() - f.created_at)) / EXTRACT(EPOCH FROM interval '30 days'))
        ELSE 0.0
      END::float AS _sub_recency,

      CASE WHEN p_seen_creator_ids IS NOT NULL
            AND array_length(p_seen_creator_ids, 1) > 0
            AND f.owner_id = ANY(p_seen_creator_ids)
           THEN -30.0 ELSE 0.0 END::float AS _seen_penalty,

      COALESCE(es.action_depth_score, 0)::float AS _action_depth,

      (sc.creator_id IS NOT NULL) AS _is_subscribed,

      -- Songs get replayed far more than anything else, so they sink less.
      COALESCE(fin.fresh, 0.0) * CASE WHEN f.is_music IS TRUE THEN 0.7 ELSE 1.0 END AS _finished,

      CASE WHEN v_has_taste AND f.embedding IS NOT NULL
           THEN (1.0 - (f.embedding <=> v_taste))::float
      END AS _taste_raw

    FROM files f
    LEFT JOIN file_engagement_stats es ON es.file_id = f.id
    LEFT JOIN user_likes ul ON ul.file_id = f.id
    LEFT JOIN user_dislikes ud ON ud.file_id = f.id
    LEFT JOIN creator_aff ca ON ca.creator_id = f.owner_id
    LEFT JOIN subscribed_creators sc ON sc.creator_id = f.owner_id
    LEFT JOIN finished fin ON fin.file_id = f.id
    WHERE f.id != p_file_id
      AND f.is_public = true
      AND f.is_adult = false
      AND f.upload_status = 'complete'
      AND (p_user_id IS NULL OR f.owner_id IS DISTINCT FROM p_user_id)
      AND (f.is_series_main OR COALESCE(f.is_files_series_item, false) IS NOT TRUE)
      AND (p_user_id IS NULL OR ud.file_id IS NULL)
      AND (p_exclude_ids = '{}'::uuid[] OR f.id != ALL(p_exclude_ids))
      AND f.id NOT IN (SELECT nf.file_id FROM neg_files nf)
      AND f.owner_id NOT IN (SELECT nc.creator_id FROM neg_creators nc)
      AND (
        p_kind IS NULL
        OR (p_kind = 'image' AND f.file_type ILIKE 'image/%')
        OR (p_kind = 'video' AND (f.file_type IS NULL OR f.file_type NOT ILIKE 'image/%'))
      )
  ),

  -- Raw closeness barely differs between videos, so it is ranked instead: the
  -- nearest scores 1 and it falls to about a third by the 40th. That keeps each
  -- list about its own video. Taste stays a percentile, 0 without a vector.
  candidates AS (
    SELECT cr.*,
      CASE WHEN v_has_taste
           THEN percent_rank() OVER (ORDER BY cr._taste_raw ASC NULLS FIRST)
           ELSE 0.0
      END::float AS _taste,
      CASE WHEN cr._distance IS NULL THEN 0.0
           ELSE exp(-(ROW_NUMBER() OVER (ORDER BY cr._distance ASC NULLS LAST) - 1) / 40.0)
      END::float AS _closeness
    FROM candidates_raw cr
  ),

  scored AS (
    SELECT c.*,
      (
          c._rel_score        * 0.50
        + c._closeness        * 36.0
        + (LEAST(c._interest_score / 10.0, 15.0)
           + LEAST(c._creator_affinity / 10.0, 10.0)
           + c._session_boost
           + c._sub_boost
           + c._sub_recency
           + c._seen_penalty)  * 0.25
        + LN(GREATEST(c._total_eng, 1)) * 0.10
        + LEAST(GREATEST(c._action_depth, 0.0) / 4.0, 1.0) * 0.15
        -- Taste picks between videos that fit, it doesn't replace the fit.
        + c._taste * 9.0 * v_taste_w
        - c._finished * 60.0
      )::float AS _score,
      hashtext(v_seed || ':' || c.id::text) AS _shuffle
    FROM candidates c
  ),

  capped AS (
    SELECT s.*,
      ROW_NUMBER() OVER (
        PARTITION BY s.owner_id
        ORDER BY s._lane ASC, s._score DESC, s._shuffle, s.created_at DESC, s.id
      ) AS _per_creator_rn
    FROM scored s
  ),

  ranked AS (
    SELECT c.*,
      ROW_NUMBER() OVER (
        ORDER BY
          c._lane ASC,
          -- Each further video by the same creator costs a little more. A hard cap
          -- let channels with only a couple of videos fill every list.
          FLOOR((c._score - 2.5 * GREATEST(c._per_creator_rn - 3, 0)) / 5.0) DESC,
          c._shuffle,
          c.created_at DESC,
          c.id
      ) AS _rn
    FROM capped c
  ),

  -- Shorts become shelves of up to five, as in the feed. Shelves stay inside
  -- their lane so videos sharing a category with this one still come first.
  shelf_numbered AS (
    SELECT r.*,
      CASE WHEN r.is_reel IS TRUE
           THEN ROW_NUMBER() OVER (PARTITION BY r._lane, r.is_reel IS TRUE ORDER BY r._rn)
      END AS _reel_rn
    FROM ranked r
  ),
  shelf_anchored AS (
    SELECT sn.*,
      CASE WHEN sn._reel_rn IS NULL THEN sn._rn
           ELSE MIN(sn._rn) OVER (PARTITION BY sn._lane, (sn._reel_rn - 1) / 5)
      END AS _shelf_anchor
    FROM shelf_numbered sn
  ),
  shelved AS (
    SELECT sa.*,
      ROW_NUMBER() OVER (ORDER BY sa._shelf_anchor, sa._rn) AS _pos
    FROM shelf_anchored sa
  )

  SELECT
    r.id, r.created_at, r.endpoint, r.filename, r.unique_id, r.file_size,
    r.file_type, r.is_adult, r.owner_id, r.is_public, r.file_description, r.file_title,
    r.default_thumbnail, r.preview_endpoint, r.view_count, r.share_count, r.is_reel, r.is_series_main,
    r.is_files_series_item, r.file_series_id, r.file_series_episode_id, r.duration,
    r.categories, r.tags, r.colors, r.metadata, r.captions,
    r._like_count, r._dislike_count, r._comment_count,
    r._score AS engagement_score,
    CASE WHEN r._is_subscribed THEN 'subscription' ELSE 'related' END::text AS feed_pool,
    CASE WHEN r._reel_rn IS NOT NULL THEN sh.start END AS feed_reel_cluster_id,
    u.username, u.profile_pic, u.verified, u.about,
    r._user_liked, r._user_disliked
  FROM shelved r
  CROSS JOIN LATERAL (SELECT r._pos - COALESCE((r._reel_rn - 1) % 5, 0) AS start) sh
  JOIN users u ON u.id = r.owner_id
  WHERE r._pos > p_cursor_pos
    AND sh.start <= p_cursor_pos + p_limit
  ORDER BY r._pos ASC;
END;
$$;

-- The server is the only caller, and it connects as service_role.
REVOKE ALL ON FUNCTION public.get_related_v8(uuid, uuid, int, int, uuid[], text[], text, uuid[], text, float) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_related_v8(uuid, uuid, int, int, uuid[], text[], text, uuid[], text, float) TO service_role;

NOTIFY pgrst, 'reload schema';
