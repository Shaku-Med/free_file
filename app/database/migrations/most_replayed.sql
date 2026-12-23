-- Most replayed: counts real rewinds and gives the player a curve to draw.
-- Run after playback_heatmap.sql. Safe to run more than once, and safe to run
-- before the app deploy: the running app's two argument call keeps working.

BEGIN;

-- samples = every tick spent in a slice, replays = the ticks that were not the
-- viewer's first time through it.
ALTER TABLE public.file_playback_heat
  ADD COLUMN IF NOT EXISTS replays bigint NOT NULL DEFAULT 0;

DROP FUNCTION IF EXISTS public.record_playback_heat(uuid, integer[]);

-- p_buckets and p_replays are flat arrays of [bucket, count, bucket, count, ...].
-- Both are clamped again here even though the API already validates them.
CREATE OR REPLACE FUNCTION public.record_playback_heat(
  p_file_id   uuid,
  p_buckets   integer[],
  p_replays   integer[] DEFAULT '{}',
  p_viewer_id uuid      DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_slices    integer := playback_heat_buckets();
  v_max_slice integer := 60;    -- 30s in one slice at 2 samples a second
  v_max_total integer := 120;   -- a 15s heartbeat honestly sends about 30
BEGIN
  IF GREATEST(cardinality(p_buckets), cardinality(p_replays)) > v_slices * 2 THEN
    RETURN;
  END IF;

  -- Owners don't count, so nobody can draw a peak on their own video.
  IF NOT EXISTS (
    SELECT 1 FROM files
    WHERE id = p_file_id AND owner_id IS DISTINCT FROM p_viewer_id
  ) THEN
    RETURN;
  END IF;

  INSERT INTO file_playback_heat AS heat (file_id, bucket, samples, replays)
  SELECT p_file_id,
         capped.slice,
         COALESCE(SUM(capped.ticks) FILTER (WHERE NOT capped.is_replay), 0),
         COALESCE(SUM(capped.ticks) FILTER (WHERE capped.is_replay), 0)
  FROM (
    SELECT pair.slice,
           pair.is_replay,
           LEAST(pair.ticks, v_max_slice) AS ticks,
           SUM(LEAST(pair.ticks, v_max_slice)) OVER (PARTITION BY pair.is_replay ORDER BY pair.i) AS running
    FROM (
      SELECT report.is_replay,
             i,
             report.pairs[i] AS slice,
             report.pairs[i + 1] AS ticks
      FROM (VALUES (p_buckets, false), (p_replays, true)) AS report(pairs, is_replay)
      CROSS JOIN LATERAL generate_series(1, COALESCE(cardinality(report.pairs), 0) - 1, 2) AS i
    ) pair
    WHERE pair.slice >= 0 AND pair.slice < v_slices AND pair.ticks > 0
  ) capped
  WHERE capped.running <= v_max_total
  GROUP BY capped.slice
  ORDER BY capped.slice   -- one lock order, so concurrent viewers can't deadlock
  ON CONFLICT (file_id, bucket) DO UPDATE
    SET samples = heat.samples + EXCLUDED.samples,
        replays = heat.replays + EXCLUDED.replays;
END;
$$;

-- Replaced by get_most_replayed. Nothing ever called it.
DROP FUNCTION IF EXISTS public.get_playback_heat(uuid);

-- One row, or none while there is too little to show:
--   curve  100 values from 0 to 100, smoothed
--   peak   the slice replayed the most, NULL until there are enough replays
--
-- Held back until 3 people other than the owner have watched, so a curve can
-- never expose what one person rewound.
CREATE OR REPLACE FUNCTION public.get_most_replayed(p_file_id uuid)
RETURNS TABLE (curve smallint[], peak smallint)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH slices AS (
    SELECT s.slice,
           COALESCE(h.samples, 0) AS samples,
           COALESCE(h.replays, 0) AS replays
    FROM generate_series(0, playback_heat_buckets() - 1) AS s(slice)
    LEFT JOIN file_playback_heat h ON h.file_id = p_file_id AND h.bucket = s.slice
  ),
  smooth AS (
    -- A replay says more than a first watch, which mostly shows where people quit.
    SELECT slice,
           AVG(samples + replays * 3) OVER near AS heat,
           AVG(replays) OVER near AS replays
    FROM slices
    WINDOW near AS (ORDER BY slice ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING)
  ),
  totals AS (
    SELECT SUM(samples) AS samples, SUM(replays) AS replays FROM slices
  ),
  bounds AS (
    SELECT MIN(heat) AS low, MAX(heat) AS high FROM smooth
  ),
  viewers AS (
    SELECT COUNT(*) AS total FROM (
      SELECT DISTINCT w.user_id
      FROM file_watch_time w
      JOIN files f ON f.id = w.file_id
      WHERE w.file_id = p_file_id
        AND w.user_id IS DISTINCT FROM f.owner_id
        AND w.watch_duration_s >= 10
      LIMIT 3
    ) enough
  )
  SELECT array_agg(ROUND(100 * (smooth.heat - bounds.low) / (bounds.high - bounds.low))::smallint
                   ORDER BY smooth.slice),
         CASE WHEN totals.replays >= 20 THEN
           (SELECT top.slice FROM smooth top ORDER BY top.replays DESC, top.slice LIMIT 1)::smallint
         END
  FROM smooth, bounds, totals, viewers
  WHERE viewers.total >= 3
    AND totals.samples >= 300
    AND bounds.high > bounds.low
  GROUP BY totals.replays;
$$;

-- Only the app server calls these.
REVOKE ALL ON FUNCTION public.record_playback_heat(uuid, integer[], integer[], uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_most_replayed(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_playback_heat(uuid, integer[], integer[], uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_most_replayed(uuid) TO service_role;

COMMIT;
