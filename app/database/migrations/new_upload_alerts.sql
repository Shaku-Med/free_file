-- Tells followers when a creator they follow posts something.
--
-- One row per upload, not one per follower: what a follower sees is worked out
-- from who they follow, and what they have read is kept on the follow itself.
-- The bell beside Subscribed (subscriptions.notify) turns it off per creator.
--
-- Run this BEFORE deploying the app that uses it. The app that is live now
-- keeps working after it. Safe to run again.

BEGIN;

ALTER TABLE public.subscriptions
  ADD COLUMN IF NOT EXISTS uploads_seen_at  timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS upload_pushed_at timestamptz;

CREATE INDEX IF NOT EXISTS subscriptions_channel_id_idx ON public.subscriptions (channel_id, id);

CREATE TABLE IF NOT EXISTS public.upload_announcements (
  file_id      uuid PRIMARY KEY REFERENCES public.files (id) ON DELETE CASCADE,
  channel_id   uuid NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  announced_at timestamptz(3) NOT NULL DEFAULT now(),  -- milliseconds, so JavaScript can hand it back exactly
  push_after   timestamptz,                            -- null once every follower has been handled
  push_cursor  uuid                                    -- the last follow handled
);
CREATE INDEX IF NOT EXISTS upload_announcements_channel_idx
  ON public.upload_announcements (channel_id, announced_at DESC);
CREATE INDEX IF NOT EXISTS upload_announcements_due_idx
  ON public.upload_announcements (push_after) WHERE push_after IS NOT NULL;
ALTER TABLE public.upload_announcements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.upload_announcements FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.upload_announcements TO service_role;

-- Ready, public and allowed in feeds.
CREATE OR REPLACE FUNCTION public.upload_is_open(f public.files)
RETURNS boolean
LANGUAGE sql STABLE
AS $$
  SELECT f.visibility = 'public' AND f.is_public AND f.is_adult = false AND f.visibility_locked = false
    AND f.upload_status IN ('complete', 'completed')
    AND (f.moderation_flag IS NULL OR f.moderation_flag = 'adult' OR f.moderation_reviewed_at IS NOT NULL);
$$;

-- What is already out counts as announced, so turning this on alerts nobody.
INSERT INTO public.upload_announcements (file_id, channel_id, announced_at)
SELECT f.id, f.owner_id, f.created_at
FROM public.files f
WHERE f.created_at > now() - interval '30 days' AND f.owner_id IS NOT NULL AND public.upload_is_open(f)
ON CONFLICT DO NOTHING;

-- A follower's new uploads, one line per creator per day, newest first.
CREATE OR REPLACE FUNCTION public.get_followed_uploads(p_user uuid, p_before timestamptz DEFAULT NULL, p_limit integer DEFAULT 20)
RETURNS TABLE (follow_id uuid, latest timestamptz, uploads integer, unread boolean, username text, profile_pic text, file jsonb)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH days AS (
    SELECT s.id, s.channel_id, max(a.announced_at) AS latest, count(*)::int AS uploads,
      bool_or(a.announced_at > s.uploads_seen_at) AS unread,
      (array_agg(a.file_id ORDER BY a.announced_at DESC, a.file_id))[1] AS file_id
    FROM subscriptions s
    JOIN upload_announcements a ON a.channel_id = s.channel_id AND a.announced_at > s.created_at
    JOIN files f ON f.id = a.file_id AND upload_is_open(f)
    WHERE s.subscriber_id = p_user AND s.notify
    GROUP BY s.id, s.channel_id, (a.announced_at AT TIME ZONE 'UTC')::date
  )
  SELECT d.id, d.latest, d.uploads, d.unread, u.username::text, u.profile_pic::text,
    jsonb_build_object('unique_id', f.unique_id, 'file_title', f.file_title, 'default_thumbnail', f.default_thumbnail,
      'file_type', f.file_type, 'endpoint', f.endpoint, 'created_at', f.created_at, 'filename', f.filename, 'is_adult', f.is_adult)
  FROM days d
  JOIN users u ON u.id = d.channel_id AND u.account_status = 'active'
  JOIN files f ON f.id = d.file_id
  WHERE p_before IS NULL OR d.latest < p_before
  ORDER BY d.latest DESC
  LIMIT LEAST(GREATEST(p_limit, 0), 100);
$$;

-- How many of those lines are unread, for the number on the bell.
CREATE OR REPLACE FUNCTION public.count_followed_uploads(p_user uuid)
RETURNS integer
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT count(DISTINCT (s.id, (a.announced_at AT TIME ZONE 'UTC')::date))::int
  FROM subscriptions s
  JOIN users u ON u.id = s.channel_id AND u.account_status = 'active'
  JOIN upload_announcements a ON a.channel_id = s.channel_id AND a.announced_at > GREATEST(s.created_at, s.uploads_seen_at)
  JOIN files f ON f.id = a.file_id AND upload_is_open(f)
  WHERE s.subscriber_id = p_user AND s.notify;
$$;

-- Notices uploads that just became public, then hands out phone alerts for
-- them, p_limit followers at a time. A creator alerts someone at most once in
-- six hours, and nobody hears from more than ten creators a day this way.
CREATE OR REPLACE FUNCTION public.claim_upload_pushes(p_limit integer DEFAULT 500)
RETURNS TABLE (recipient uuid, username text, title text, slug text, is_photo boolean, uploads integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_left integer := LEAST(GREATEST(p_limit, 0), 1000);
  v_got integer;
  v_last uuid;
  v_file files%ROWTYPE;
  v_username text;
  a upload_announcements%ROWTYPE;
BEGIN
  DELETE FROM upload_announcements x WHERE x.announced_at < now() - interval '90 days';

  -- The wait lets a run of uploads, or a change of mind, settle first.
  INSERT INTO upload_announcements (file_id, channel_id, push_after)
  SELECT f.id, f.owner_id, now() + interval '3 minutes'
  FROM files f
  JOIN users u ON u.id = f.owner_id AND u.account_status = 'active'
  WHERE f.created_at > now() - interval '30 days' AND upload_is_open(f)
    AND NOT EXISTS (SELECT 1 FROM upload_announcements x WHERE x.file_id = f.id)
  ON CONFLICT DO NOTHING;

  WHILE v_left > 0 LOOP
    SELECT * INTO a FROM upload_announcements x
    WHERE x.push_after <= now()
    ORDER BY x.push_after, x.file_id
    LIMIT 1
    FOR UPDATE SKIP LOCKED;
    EXIT WHEN NOT FOUND;

    SELECT * INTO v_file FROM files f WHERE f.id = a.file_id;
    SELECT u.username INTO v_username FROM users u WHERE u.id = a.channel_id AND u.account_status = 'active';
    IF v_username IS NULL OR NOT COALESCE(upload_is_open(v_file), false) THEN
      UPDATE upload_announcements x SET push_after = NULL WHERE x.file_id = a.file_id;
      CONTINUE;
    END IF;

    v_got := 0;
    v_last := NULL;
    FOR recipient, v_last, uploads IN
      WITH picked AS (
        SELECT s.id, s.subscriber_id, GREATEST(s.created_at, s.uploads_seen_at, s.upload_pushed_at) AS since
        FROM subscriptions s
        WHERE s.channel_id = a.channel_id AND s.notify
          AND (a.push_cursor IS NULL OR s.id > a.push_cursor)
          AND GREATEST(s.created_at, s.uploads_seen_at) < a.announced_at
          AND (s.upload_pushed_at IS NULL OR s.upload_pushed_at < now() - interval '6 hours')
          AND EXISTS (SELECT 1 FROM push_subscriptions p WHERE p.user_id = s.subscriber_id)
          AND (SELECT count(*) FROM subscriptions o
               WHERE o.subscriber_id = s.subscriber_id AND o.upload_pushed_at > now() - interval '24 hours') < 10
        ORDER BY s.id
        LIMIT v_left
      ), marked AS (
        UPDATE subscriptions s SET upload_pushed_at = now() FROM picked WHERE s.id = picked.id
      )
      SELECT picked.subscriber_id, picked.id,
        (SELECT count(*)::int FROM upload_announcements n JOIN files f ON f.id = n.file_id AND upload_is_open(f)
         WHERE n.channel_id = a.channel_id AND n.announced_at > picked.since)
      FROM picked
      ORDER BY picked.id
    LOOP
      v_got := v_got + 1;
      username := v_username;
      title := left(v_file.file_title, 120);
      slug := v_file.unique_id;
      is_photo := COALESCE(v_file.file_type LIKE 'image/%', false);
      RETURN NEXT;
    END LOOP;

    UPDATE upload_announcements x
    SET push_after = CASE WHEN v_got < v_left THEN NULL ELSE x.push_after END,
        push_cursor = COALESCE(v_last, x.push_cursor)
    WHERE x.file_id = a.file_id;
    v_left := v_left - v_got;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.upload_is_open(public.files) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_followed_uploads(uuid, timestamptz, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.count_followed_uploads(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_upload_pushes(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upload_is_open(public.files) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_followed_uploads(uuid, timestamptz, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.count_followed_uploads(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_upload_pushes(integer) TO service_role;

COMMIT;
