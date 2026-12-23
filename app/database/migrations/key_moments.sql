-- AI key moments: a few times and short titles per video, about half a KB each.
-- Run after most_replayed.sql. Safe to run more than once, and safe to run
-- before or after the deploy: without it the job waits and the page shows none.

BEGIN;

CREATE TABLE IF NOT EXISTS public.file_key_moments (
  file_id    uuid PRIMARY KEY REFERENCES public.files(id) ON DELETE CASCADE,
  -- [{"start": 75, "title": "..."}], empty when nothing was clear enough to show.
  moments    jsonb NOT NULL DEFAULT '[]',
  -- What the moments were picked from. The video is done again when it changes.
  source     text,
  checked_at timestamptz,
  -- The owner's off switch.
  hidden     boolean NOT NULL DEFAULT false,
  CONSTRAINT file_key_moments_small CHECK (
    jsonb_typeof(moments) = 'array' AND jsonb_array_length(moments) <= 12 AND length(moments::text) <= 4000
  )
);

CREATE INDEX IF NOT EXISTS file_key_moments_checked_at ON public.file_key_moments (checked_at);

-- No policies: only the servers read or write it.
ALTER TABLE public.file_key_moments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.file_key_moments FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.file_key_moments TO service_role;

-- Videos still to do, newest first. Returns none once p_per_day were done in the
-- last 24 hours, so a restart can't start the count over.
CREATE OR REPLACE FUNCTION public.get_key_moment_queue(p_per_day integer, p_limit integer)
RETURNS TABLE (file_id uuid, unique_id text, source text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT f.id, f.unique_id::text, seen.source
  FROM files f
  LEFT JOIN file_key_moments k ON k.file_id = f.id
  CROSS JOIN LATERAL (
    -- New or edited captions count as a change, and so does the first time
    -- enough people rewound the video to show where.
    SELECT md5(concat_ws('|', f.captions::text, f.duration::text,
      EXISTS (SELECT 1 FROM get_most_replayed(f.id) r WHERE r.peak IS NOT NULL)::text)) AS source
  ) seen
  WHERE f.visibility = 'public' AND f.is_public AND f.is_adult = false AND f.visibility_locked = false
    AND f.upload_status IN ('complete', 'completed')
    AND (f.moderation_flag IS NULL OR f.moderation_flag = 'adult' OR f.moderation_reviewed_at IS NOT NULL)
    AND f.storage_backend = 'r2'
    AND f.is_reel IS NOT TRUE
    AND f.duration >= 180
    AND f.created_at < now() - interval '1 hour'   -- captions come a little after the upload
    AND k.hidden IS NOT TRUE
    AND k.source IS DISTINCT FROM seen.source
    AND (SELECT count(*) FROM file_key_moments WHERE checked_at > now() - interval '24 hours') < p_per_day
  ORDER BY k.checked_at NULLS FIRST, f.created_at DESC
  LIMIT LEAST(GREATEST(p_limit, 0), 200);
$$;

-- Leaves the owner's switch alone.
CREATE OR REPLACE FUNCTION public.save_key_moments(p_file_id uuid, p_moments jsonb, p_source text)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  INSERT INTO file_key_moments AS k (file_id, moments, source, checked_at)
  VALUES (p_file_id, p_moments, left(p_source, 64), now())
  ON CONFLICT (file_id) DO UPDATE
    SET moments = EXCLUDED.moments, source = EXCLUDED.source, checked_at = EXCLUDED.checked_at
  RETURNING true;
$$;

REVOKE ALL ON FUNCTION public.get_key_moment_queue(integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.save_key_moments(uuid, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_key_moment_queue(integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.save_key_moments(uuid, jsonb, text) TO service_role;

COMMIT;
