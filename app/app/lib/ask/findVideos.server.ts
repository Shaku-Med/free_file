import db from '~/lib/Database/supabase';
import { searchFiles } from '~/lib/search/searchFiles.server';
import { withoutRestrictedOwners } from '~/lib/search/searchSafety.server';
import { getThumbnailUrl } from '~/lib/utils';
import type { AskVideo } from './types';

/** As many as GoUpload accepts. */
const MAX_VIDEOS = 12;
const MAX_KEYWORDS = 6;
/** As many as GoUpload's caption search accepts. */
const MAX_SPOKEN_FOUND = 24;
/** What stays on the list from earlier answers when the question isn't clearly about them. */
const KEEP_SHOWN = 4;
const SPEECH_TIMEOUT_MS = 3000;
/** As GoUpload writes them. */
const MAX_SEARCHES = 3;
const MAX_SEARCH_CHARS = 60;
const PLAN_TIMEOUT_MS = 5000;
export const UNIQUE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const CARD_COLUMNS =
  'id, unique_id, created_at, filename, file_type, is_adult, owner_id, is_public, file_title, file_description, view_count, ' +
  'is_reel, is_series_main, is_files_series_item, duration, metadata, default_thumbnail, preview_endpoint, thumbnails';
/** What the classifier writes when it saw nothing it could describe. */
const EMPTY_DESCRIPTION = /^content featuring\b/i;

/** Words that say how someone asks, not what they are after. */
const ASKING = new Set(
  `a about an and any anybody anyone are as at be best by can could did do does else feel find for from get give good great had has have
  hello hey hi how i im in is it its know like list looking lot love me more most my need new of off on one ones or other our
  out play please recommend same say see should show similar so some somebody someone something suggest tell than thanks that the their them then there
  these they thing things this those to top tv us want was watch we were what whats when where which who whom whos why
  will with would you your`.split(/\s+/),
);
/** True of nearly everything here, so only searched for when nothing else is left. */
const COMMON = new Set('clip clips media memories movie movies music photo photos picture pictures post posts reel reels short shorts song songs video videos upload uploads'.split(' '));

/** Points back at the last answer, like "why those?". Only decides what is listed first. */
const POINTS_BACK = /\b(them|they|their|those|these|this|that|it|its|ones?|both|others?|your|did you|you (already|just|said))\b/i;

/** What to look for in a question, most telling words first come. */
export function keywords(text: string): string[] {
  const words = [...new Set(text.toLowerCase().replace(/['’]/g, '').split(/[^\p{L}\p{N}]+/u))].filter(
    (w) => w.length > 1 && !ASKING.has(w),
  );
  const telling = words.filter((w) => !COMMON.has(w));
  return (telling.length ? telling : words).slice(0, MAX_KEYWORDS);
}

type Row = Record<string, any>;
type Said = { said: string; at: number };
type Found = { card: AskVideo; description: string } & Partial<Said>;

const oneLine = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').trim();

/** What the owner wrote, then what the AI saw in it. */
function describe(row: Row): string {
  const seen = oneLine(row.metadata?.description);
  return [oneLine(row.file_description), EMPTY_DESCRIPTION.test(seen) ? '' : seen].filter(Boolean).join(' ').slice(0, 200);
}

function toFound(row: Row, spoken?: Said): Found {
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
    description: describe(row),
    ...spoken,
  };
}

/** Asks GoUpload, on the private side. null whenever it can't answer. */
async function askGoUpload(path: string, body: Record<string, unknown>, timeout: number): Promise<Row | null> {
  const base = (process.env.UPLOAD_SERVER_URL || process.env.GO_UPLOAD_URL || '').replace(/\/$/, '');
  const secret = process.env.UPLOAD_WEBHOOK_SECRET;
  if (!base || !secret) return null;
  try {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': secret },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    return res.ok ? ((await res.json()) as Row) : null;
  } catch (e) {
    console.warn(`[ask] ${path}:`, e instanceof Error ? e.message : e);
    return null;
  }
}

/**
 * What to search for, as the model reads the message and the chat: typos fixed
 * and "another one like that" spelled out. Empty when it needs no new search,
 * null when there is no plan and the message's own words have to do.
 */
export async function planSearches(userId: string, question: string, conversationId?: string): Promise<string[] | null> {
  const plan = await askGoUpload('/internal/ask/plan', { userId, question, conversationId }, PLAN_TIMEOUT_MS);
  if (!Array.isArray(plan?.searches)) return null;
  return plan.searches
    .filter((q: unknown): q is string => typeof q === 'string')
    .map((q: string) => oneLine(q))
    .filter((q: string) => q && q.length <= MAX_SEARCH_CHARS)
    .slice(0, MAX_SEARCHES);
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
 * What is said in the videos already found, closest part first, and in others
 * nobody would find by title. The captions are searched on GoUpload, out of the
 * database. Without them answers go by titles, so this never fails.
 */
async function searchSpeech(question: string, words: string[], found: string[]): Promise<Map<string, Said>> {
  const said = new Map<string, Said>();
  const answer = await askGoUpload(
    '/internal/ask/captions',
    { question, words: words.map((w) => w.slice(0, 40)), found },
    SPEECH_TIMEOUT_MS,
  );
  for (const v of Array.isArray(answer?.videos) ? answer.videos : []) {
    if (typeof v?.id === 'string' && UNIQUE_ID_RE.test(v.id) && typeof v.said === 'string') {
      said.set(v.id, { said: v.said, at: Math.max(0, Number(v.at) || 0) });
    }
  }
  return said;
}

/** Cards for videos only their captions brought up, held to the search's own rules. */
async function loadPublic(ids: string[]): Promise<Row[]> {
  if (!db || !ids.length) return [];
  const { data, error } = await db
    .from('files')
    .select(CARD_COLUMNS)
    .in('unique_id', ids)
    .eq('visibility', 'public')
    .eq('is_public', true)
    .eq('is_adult', false)
    .eq('visibility_locked', false)
    .eq('upload_status', 'complete');
  if (error) console.error('[ask] caption results:', error.message);
  const rows = ((data ?? []) as unknown as Row[]).filter((row) => row.is_series_main || !row.is_files_series_item);
  if (!rows.length) return [];
  const { data: owners } = await db.from('users').select('id, username').in('id', [...new Set(rows.map((row) => row.owner_id))]);
  const names = new Map(((owners ?? []) as Row[]).map((owner) => [owner.id, owner.username]));
  return rows
    .map((row) => ({ ...row, owner_username: names.get(row.owner_id) }) as Row)
    .sort((a, b) => ids.indexOf(a.unique_id) - ids.indexOf(b.unique_id));
}

/**
 * Runs the site's own search for a question. The whole sentence finds videos by
 * meaning, the keywords find them by name and the captions by what is said; the
 * lists are dealt together. previous is the question before and shown the videos
 * already on screen, for follow ups like "any newer ones?" and "why those?".
 * plan is what planSearches said to search for in place of the message's own
 * words; an empty one leaves just the videos on screen.
 */
export async function findVideos(
  question: string,
  previous?: string,
  shown: string[] = [],
  plan: string[] | null = null,
): Promise<Found[]> {
  const planned = !!plan?.length;
  const onlyShown = plan?.length === 0 && shown.length > 0;
  let words = keywords(planned ? plan.join(' ') : question);
  const pointsBack = !planned && (words.length < 3 || POINTS_BACK.test(question));
  if (previous && pointsBack) words = [...new Set([...words, ...keywords(previous)])].slice(0, MAX_KEYWORDS);
  const sentence = planned ? plan[0] : oneLine(question).slice(0, 200);
  // Each search runs by itself, since a typo or another ending is only forgiven
  // when every word fits the title.
  const queries = onlyShown ? [] : [...new Set([words.join(' or '), ...(planned ? plan : [sentence])])];
  const [onScreen, ...lists] = await Promise.all([loadPublic(shown), ...queries.map(run)]);
  const known = new Set([...onScreen, ...lists.flat()].map((row) => String(row.unique_id)));
  const said = await searchSpeech(sentence, words, [...known].slice(0, MAX_SPOKEN_FOUND));
  if (!onlyShown) lists.splice(1, 0, await loadPublic([...said.keys()].filter((id) => !known.has(id))));

  const rows = new Map<string, Row>();
  const add = (row?: Row) => {
    // The search already keeps these out; an answer shown to anyone checks again.
    if (row?.unique_id && row.is_public === true && row.is_adult === false && !rows.has(String(row.unique_id))) {
      rows.set(String(row.unique_id), row);
    }
  };
  if (pointsBack) onScreen.forEach(add);
  for (let i = 0; i < Math.max(0, ...lists.map((list) => list.length)); i++) {
    lists.forEach((list) => add(list[i]));
  }
  const last = new Set(pointsBack ? [] : onScreen.slice(0, KEEP_SHOWN).map((row) => row.unique_id));
  onScreen.forEach(add);
  const { files } = await withoutRestrictedOwners({
    files: [...rows.values()],
    series: [],
    users: [],
    viewerId: null,
    likedFileIds: [],
    dislikedFileIds: [],
  });
  const kept = files.filter((row: Row) => last.has(row.unique_id));
  const fresh = files.filter((row: Row) => !last.has(row.unique_id)).slice(0, MAX_VIDEOS - kept.length);
  return [...fresh, ...kept].map((row: Row) => toFound(row, said.get(String(row.unique_id))));
}
