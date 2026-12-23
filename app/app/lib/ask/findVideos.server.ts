import { searchFiles } from '~/lib/search/searchFiles.server';
import { withoutRestrictedOwners } from '~/lib/search/searchSafety.server';
import { getThumbnailUrl } from '~/lib/utils';
import type { AskVideo } from './types';

/** As many as GoUpload accepts. */
const MAX_VIDEOS = 12;
const MAX_KEYWORDS = 6;

/** Words that say how someone asks, not what they are after. */
const ASKING = new Set(
  `a about an and any are as at be best by can could did do does else feel find for from get give good great had has have
  hello hey hi how i im in is it its know like list looking lot love me more most my need new of off on one ones or other our
  out play please recommend same say see should show similar so some something suggest tell than thanks that the their them then there
  these they thing things this those to top tv us want was watch we were what whats when where which who whom whos why
  will with would you your`.split(/\s+/),
);
/** True of nearly everything here, so only searched for when nothing else is left. */
const COMMON = new Set('clip clips media memories movie movies music photo photos picture pictures post posts reel reels short shorts song songs video videos upload uploads'.split(' '));

/** What to look for in a question, most telling words first come. */
export function keywords(text: string): string[] {
  const words = [...new Set(text.toLowerCase().replace(/['’]/g, '').split(/[^\p{L}\p{N}]+/u))].filter(
    (w) => w.length > 1 && !ASKING.has(w),
  );
  const telling = words.filter((w) => !COMMON.has(w));
  return (telling.length ? telling : words).slice(0, MAX_KEYWORDS);
}

type Row = Record<string, any>;
type Found = { card: AskVideo; description: string };

function toFound(row: Row): Found {
  const kind = row.is_reel
    ? 'short'
    : row.is_series_main
      ? 'series'
      : String(row.file_type ?? '').startsWith('image/')
        ? 'photo'
        : 'video';
  return {
    card: {
      unique_id: String(row.unique_id),
      title: String(row.file_title ?? '').trim().slice(0, 200),
      kind,
      thumb: getThumbnailUrl(row as Parameters<typeof getThumbnailUrl>[0]),
      duration: Math.max(0, Number(row.duration) || 0),
      views: Math.max(0, Math.floor(Number(row.view_count) || 0)),
      created_at: String(row.created_at ?? ''),
      channel: String(row.owner_username ?? ''),
    },
    description: String(row.file_description ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
  };
}

async function run(query: string): Promise<Row[]> {
  if (!query) return [];
  // Searched as a guest on purpose: the answer may be shared with anyone who
  // asks the same thing, so nothing in it may depend on who asked.
  const { data, error } = await searchFiles({ p_query: query, p_user_id: null, p_limit: MAX_VIDEOS });
  if (error) {
    console.error('[ask] search:', error.message ?? error);
    return [];
  }
  return Array.isArray(data) ? data : [];
}

/**
 * Runs the site's own search for a question. The whole sentence finds videos by
 * meaning and the keywords find them by name; the two lists are dealt together.
 * previous is the question before, for follow ups like "any newer ones?".
 */
export async function findVideos(question: string, previous?: string): Promise<Found[]> {
  let words = keywords(question);
  if (previous && words.length < 3) words = [...new Set([...words, ...keywords(previous)])].slice(0, MAX_KEYWORDS);
  const named = words.join(' or ');
  const [byName, byMeaning] = await Promise.all([run(named), run(question.replace(/\s+/g, ' ').slice(0, 200))]);

  const rows = new Map<string, Row>();
  for (let i = 0; i < Math.max(byName.length, byMeaning.length); i++) {
    for (const row of [byName[i], byMeaning[i]]) {
      // The search already keeps these out; an answer shown to anyone checks again.
      if (row?.unique_id && row.is_public === true && row.is_adult === false) rows.set(String(row.unique_id), row);
    }
  }
  const { files } = await withoutRestrictedOwners({
    files: [...rows.values()],
    series: [],
    users: [],
    viewerId: null,
    likedFileIds: [],
    dislikedFileIds: [],
  });
  return files.slice(0, MAX_VIDEOS).map(toFound);
}
