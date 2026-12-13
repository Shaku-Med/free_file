/**
 * File visibility, in one place.
 *
 * Three states, matching the `file_visibility` enum:
 *
 *   public    listed everywhere, reachable by anyone
 *   unlisted  NEVER listed, reachable by anyone holding the link
 *   private   never listed, reachable only by the owner
 *
 * Listing is enforced in SQL rather than here: `files.is_public` is kept as
 * (visibility = 'public') by a database trigger, and every feed, search and RPC
 * already filters on it. So unlisted and private fall out of listings for free.
 * What this module decides is DIRECT access, which is the part SQL can't do.
 *
 * Moderation forces two of these and locks them (see the migration):
 *   adult   -> unlisted
 *   harmful -> private, until a human clears it
 */

export type FileVisibility = 'public' | 'unlisted' | 'private';

export const VISIBILITY_VALUES: readonly FileVisibility[] = [
  'public',
  'unlisted',
  'private',
] as const;

export function isFileVisibility(value: unknown): value is FileVisibility {
  return (
    value === 'public' || value === 'unlisted' || value === 'private'
  );
}

/**
 * Read a row's visibility.
 *
 * Falls back to the legacy boolean for any row or code path that predates the
 * column. Note the fallback resolves to 'private', never 'unlisted': if we
 * cannot tell what a row is, the safe reading of `is_public = false` is the
 * more restrictive one.
 */
export function visibilityOf(file: {
  visibility?: unknown;
  is_public?: unknown;
}): FileVisibility {
  if (isFileVisibility(file?.visibility)) return file.visibility;
  return file?.is_public === false || file?.is_public === 'false'
    ? 'private'
    : 'public';
}

/** Whether this visibility may be reached by someone who is not the owner. */
export function allowsDirectAccess(v: FileVisibility): boolean {
  return v === 'public' || v === 'unlisted';
}

/** Whether a row may appear in feeds, search, related lists and so on. */
export function allowsListing(v: FileVisibility): boolean {
  return v === 'public';
}

const ADULT_CHOICES: readonly FileVisibility[] = ['unlisted', 'private'];
const NO_CHOICES: readonly FileVisibility[] = [];

/**
 * The visibilities the OWNER may pick for this file.
 *
 * Locked is set by moderation and cleared only by review. An adult file may
 * move between unlisted and private but never be public; anything else locked
 * (harmful) is frozen. This is the app side check; the database trigger
 * enforces the same rule, so an API bug that forwards a client supplied field
 * still cannot flip a locked file.
 */
export function ownerVisibilityChoices(file: {
  visibility_locked?: unknown;
  moderation_flag?: unknown;
}): readonly FileVisibility[] {
  if (file?.visibility_locked !== true) return VISIBILITY_VALUES;
  return file.moderation_flag === 'adult' ? ADULT_CHOICES : NO_CHOICES;
}

export function canOwnerSetVisibility(
  file: { visibility_locked?: unknown; moderation_flag?: unknown },
  next: FileVisibility,
): boolean {
  return ownerVisibilityChoices(file).includes(next);
}

/** Why the owner can't pick `next`, in their words. */
export function visibilityRefusal(file: { moderation_flag?: unknown }): string {
  return file?.moderation_flag === 'adult'
    ? 'Adult videos can be unlisted or private, not public.'
    : 'Visibility is locked pending review.';
}
