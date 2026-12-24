-- One notification per thing instead of one per person.
--
-- A like, comment or subscribe adds to the unread notification that is already
-- there ("Ann and 1,204 others liked your video"), so two million likes are one
-- row, not two million. Once it's read, the next one starts a new row.
--
-- Phone alerts come from the same row and slow down by themselves: a minute
-- after the first, then further apart, with a daily limit for each person.
--
-- Run this BEFORE deploying the app that uses it. The app that is live now
-- keeps working after it. Safe to run again.

BEGIN;

ALTER TABLE public.notifications
  ADD COLUMN IF NOT EXISTS target      uuid,                         -- what it is about; null on older rows
  ADD COLUMN IF NOT EXISTS actor_count integer  NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS actors      uuid[]   NOT NULL DEFAULT '{}', -- the latest three, newest first
  ADD COLUMN IF NOT EXISTS push_after  timestamptz,
  ADD COLUMN IF NOT EXISTS pushed_at   timestamptz,
  ADD COLUMN IF NOT EXISTS push_count  smallint NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX IF NOT EXISTS notifications_open_idx
  ON public.notifications (user_id, type, target) WHERE read_at IS NULL AND target IS NOT NULL;
CREATE INDEX IF NOT EXISTS notifications_push_due_idx
  ON public.notifications (push_after) WHERE push_after IS NOT NULL;
CREATE INDEX IF NOT EXISTS notifications_user_recent_idx
  ON public.notifications (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.notification_push_budget (
  user_id uuid PRIMARY KEY REFERENCES public.users (id) ON DELETE CASCADE,
  day     date     NOT NULL DEFAULT current_date,
  quiet   smallint NOT NULL DEFAULT 0,  -- likes and subscribers
  direct  smallint NOT NULL DEFAULT 0   -- comments, replies and mentions
);
ALTER TABLE public.notification_push_budget ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.notification_push_budget FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.notification_push_budget TO service_role;

CREATE OR REPLACE FUNCTION public.notification_is_quiet(p_type text)
RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = public
AS $$ SELECT p_type IN ('file_like', 'comment_like', 'new_subscriber') $$;

-- When the next alert for a notification may go out. The first minute lets a
-- quick undo cancel it.
CREATE OR REPLACE FUNCTION public.next_push_at(p_quiet boolean, p_pushed_at timestamptz, p_push_count integer)
RETURNS timestamptz
LANGUAGE sql STABLE
SET search_path = public
AS $$
  SELECT GREATEST(
    now() + interval '1 minute',
    p_pushed_at + CASE
      WHEN p_push_count <= 1 THEN CASE WHEN p_quiet THEN interval '15 minutes' ELSE interval '5 minutes' END
      WHEN p_push_count = 2 THEN CASE WHEN p_quiet THEN interval '1 hour' ELSE interval '15 minutes' END
      WHEN p_push_count = 3 THEN CASE WHEN p_quiet THEN interval '6 hours' ELSE interval '1 hour' END
      ELSE CASE WHEN p_quiet THEN interval '24 hours' ELSE interval '3 hours' END
    END
  );
$$;

CREATE OR REPLACE FUNCTION public.add_notification(
  p_user uuid, p_type text, p_actor uuid, p_target uuid, p_file uuid DEFAULT NULL, p_comment uuid DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_quiet boolean := notification_is_quiet(p_type);
  v_pushed_at timestamptz;
  v_push_count smallint;
BEGIN
  IF p_user IS NULL OR p_actor IS NULL OR p_target IS NULL OR p_user = p_actor THEN
    RETURN;
  END IF;

  -- Reading a notification starts a new row, which must not restart the alerts.
  SELECT n.pushed_at, n.push_count INTO v_pushed_at, v_push_count
  FROM notifications n
  WHERE n.user_id = p_user AND n.type = p_type AND n.target = p_target
    AND n.pushed_at > now() - interval '24 hours'
  ORDER BY n.pushed_at DESC
  LIMIT 1;

  INSERT INTO notifications AS n
    (user_id, type, actor_id, target, file_id, comment_id, actors, expires_at, pushed_at, push_count, push_after)
  VALUES
    (p_user, p_type, p_actor, p_target, p_file, p_comment, ARRAY[p_actor], now() + interval '90 days',
     v_pushed_at, COALESCE(v_push_count, 0), next_push_at(v_quiet, v_pushed_at, COALESCE(v_push_count, 0)))
  ON CONFLICT (user_id, type, target) WHERE read_at IS NULL AND target IS NOT NULL
  DO UPDATE SET
    actor_count = n.actor_count + CASE WHEN p_actor = ANY (n.actors) THEN 0 ELSE 1 END,
    actors      = (array_prepend(p_actor, array_remove(n.actors, p_actor)))[1:3],
    actor_id    = p_actor,
    comment_id  = COALESCE(p_comment, n.comment_id),
    -- Indexed, so a flood of likes only touches it once a minute.
    created_at  = CASE WHEN n.created_at < now() - interval '1 minute' THEN now() ELSE n.created_at END,
    expires_at  = CASE WHEN n.created_at < now() - interval '1 minute' THEN now() + interval '90 days' ELSE n.expires_at END,
    push_after  = CASE
      WHEN n.push_after IS NOT NULL OR (v_quiet AND p_actor = ANY (n.actors)) THEN n.push_after
      ELSE next_push_at(v_quiet, n.pushed_at, n.push_count)
    END;
END;
$$;

-- Unlike or unsubscribe. A notification left with nobody in it goes away, and
-- its waiting alert with it.
CREATE OR REPLACE FUNCTION public.remove_notification(p_user uuid, p_type text, p_actor uuid, p_target uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v notifications%ROWTYPE;
  v_actors uuid[];
BEGIN
  SELECT * INTO v FROM notifications n
  WHERE n.user_id = p_user AND n.type = p_type AND n.target = p_target AND n.read_at IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- Everyone counted is listed and this one isn't, so they were in an older, read row.
  IF NOT p_actor = ANY (v.actors) AND v.actor_count <= cardinality(v.actors) THEN
    RETURN;
  END IF;
  IF v.actor_count <= 1 THEN
    DELETE FROM notifications WHERE id = v.id;
    RETURN;
  END IF;
  v_actors := array_remove(v.actors, p_actor);
  UPDATE notifications
  SET actor_count = v.actor_count - 1, actors = v_actors, actor_id = COALESCE(v_actors[1], v.actor_id)
  WHERE id = v.id;
END;
$$;

-- Hands out the alerts that are due, each only once. Read ones, people without a
-- device and people over their daily limit are passed over here.
CREATE OR REPLACE FUNCTION public.claim_due_pushes(p_limit integer DEFAULT 100)
RETURNS TABLE (recipient uuid, kind text, quiet boolean, people integer, actor_name text, slug text, comment uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT n.id, n.user_id, n.type, n.file_id, n.comment_id, n.actor_count, n.actors, n.read_at
    FROM notifications n
    WHERE n.push_after <= now()
    ORDER BY n.push_after
    LIMIT LEAST(GREATEST(p_limit, 0), 500)
    FOR UPDATE SKIP LOCKED
  LOOP
    quiet := notification_is_quiet(r.type);

    IF r.read_at IS NOT NULL THEN
      UPDATE notifications SET push_after = NULL WHERE id = r.id;
      CONTINUE;
    END IF;
    -- Counted even when it isn't sent, so a limited one also slows down.
    UPDATE notifications
    SET push_after = NULL, pushed_at = now(), push_count = LEAST(push_count + 1, 100)
    WHERE id = r.id;

    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM push_subscriptions s WHERE s.user_id = r.user_id);

    INSERT INTO notification_push_budget AS b (user_id, day, quiet, direct)
    VALUES (r.user_id, current_date, claim_due_pushes.quiet::int, (NOT claim_due_pushes.quiet)::int)
    ON CONFLICT (user_id) DO UPDATE SET
      quiet  = CASE WHEN b.day = current_date THEN b.quiet  ELSE 0 END + EXCLUDED.quiet,
      direct = CASE WHEN b.day = current_date THEN b.direct ELSE 0 END + EXCLUDED.direct,
      day    = current_date
    WHERE b.day <> current_date OR (EXCLUDED.quiet = 1 AND b.quiet < 10) OR (EXCLUDED.direct = 1 AND b.direct < 30);
    CONTINUE WHEN NOT FOUND;

    recipient := r.user_id;
    kind := r.type;
    people := r.actor_count;
    comment := r.comment_id;
    SELECT u.username INTO actor_name FROM users u WHERE u.id = r.actors[1];
    SELECT f.unique_id INTO slug FROM files f WHERE f.id = r.file_id;
    RETURN NEXT;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.notification_is_quiet(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.next_push_at(boolean, timestamptz, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.add_notification(uuid, text, uuid, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.remove_notification(uuid, text, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_due_pushes(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.notification_is_quiet(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.next_push_at(boolean, timestamptz, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.add_notification(uuid, text, uuid, uuid, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.remove_notification(uuid, text, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_due_pushes(integer) TO service_role;

COMMIT;
