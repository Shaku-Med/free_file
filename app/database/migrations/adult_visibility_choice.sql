-- Let owners choose private for a file flagged adult. Safe to re-run.
--
-- Until now any moderation lock froze visibility outright, so an adult video
-- had to stay unlisted even when its owner wanted it private. The rules are now:
--
--   adult    the owner may pick unlisted or private, never public
--   harmful  frozen as private until a human clears it (unchanged)
--
-- An adult flag also never opens up a file its owner had already made private.
-- The upload webhook writes the flag columns directly and sets unlisted, which
-- used to turn a private upload into one anyone with the link could watch.
--
-- Only files_visibility_guard changes. It is the same function as in
-- file_visibility_and_moderation_lock.sql apart from the two marked blocks.

create or replace function public.files_visibility_guard()
returns trigger
language plpgsql
as $$
begin
  if TG_OP = 'INSERT' then
    -- Accept whichever side the caller supplied; visibility wins if both.
    if new.visibility is null then
      new.visibility := case when coalesce(new.is_public, true)
                             then 'public'::public.file_visibility
                             else 'private'::public.file_visibility end;
    end if;
    new.is_public := (new.visibility = 'public');
    return new;
  end if;

  -- A legacy caller that only knows is_public still works: translate its write
  -- into a visibility change, then apply the same lock rule to it.
  if new.visibility is not distinct from old.visibility
     and new.is_public is distinct from old.is_public then
    new.visibility := case when new.is_public
                           then 'public'::public.file_visibility
                           else 'private'::public.file_visibility end;
  end if;

  -- New: an adult flag caps the audience at unlisted and never widens it. A
  -- fresh flag (moderation_flagged_at changes) on a private file keeps it
  -- private, whichever path set the flag.
  if new.moderation_flag = 'adult'
     and new.moderation_flagged_at is distinct from old.moderation_flagged_at
     and old.visibility = 'private'
     and new.visibility = 'unlisted' then
    new.visibility := 'private'::public.file_visibility;
  end if;

  -- While a file is locked its visibility is frozen for the OWNER. Two things
  -- are still allowed, and both are moderation actions rather than edits:
  --   * clearing the lock (new.visibility_locked = false), i.e. review passed
  --   * re-flagging, which restamps moderation_flagged_at. Without this an
  --     'adult' file later found to be harmful could not be tightened to
  --     private, because its own lock would block the escalation.
  -- New: an adult file may also move between unlisted and private. Never to
  -- public, and only while it is still adult on both sides of the write. The
  -- coalesce makes a missing flag count as "not allowed" rather than null.
  if old.visibility_locked
     and new.visibility_locked
     and new.visibility is distinct from old.visibility
     and new.moderation_flagged_at is not distinct from old.moderation_flagged_at
     and not coalesce(old.moderation_flag = 'adult'
                      and new.moderation_flag = 'adult'
                      and new.visibility in ('unlisted'::public.file_visibility,
                                             'private'::public.file_visibility), false) then
    raise exception
      'file % visibility is locked by moderation (%)',
      old.id, coalesce(old.moderation_flag, 'unspecified')
      using errcode = 'check_violation';
  end if;

  -- is_public is derived, never authoritative. This also repairs any direct
  -- write that tried to set the two inconsistently.
  new.is_public := (new.visibility = 'public');
  return new;
end;
$$;
