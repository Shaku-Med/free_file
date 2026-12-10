import { displayLabel, SOUND_LABEL_RE } from "../music/sound";
import { FEED_CATEGORIES } from "./feedCategories";

/**
 * Picks the Home tag bar: the viewer's strongest recent interests first, then
 * what is being posted now, then the fixed categories. A chip is the exact
 * category string stored on files, since the feed matches it exactly.
 *
 * Older uploads carry image labels as categories ("Facial expression",
 * "Mountain"), so only two kinds become chips: the fixed categories, and the
 * genres the music listener added (listed in metadata.sound.added_categories).
 */

export const MAX_CHIPS = 12;
const MAX_TASTE_CHIPS = 8;
// An interest last touched a month ago counts half as much as one from today.
const TASTE_HALF_LIFE_DAYS = 30;
const DAY_MS = 86_400_000;

/** Chip text the client accepts: stored categories are this shape. */
export const CHIP_RE = /^[A-Za-z0-9&' -]{1,40}$/;

export type Trending = { labels: string[]; spelling: Map<string, string> };
export const NO_TRENDING: Trending = { labels: [], spelling: new Map() };

type TasteRow = { dimension?: unknown; value?: unknown; weight?: unknown; last_event_at?: unknown };

const keyOf = (raw: string) => raw.toLowerCase();
const usableKey = (key: string) => SOUND_LABEL_RE.test(key);
const CANONICAL = new Set<string>(FEED_CATEGORIES.map(keyOf));

const strings = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];

/** Recent public files' categories, most common first, in their stored spelling. */
export function trendingFromRows(rows: readonly { categories?: unknown; added?: unknown }[]): Trending {
  const counts = new Map<string, { n: number; spellings: Map<string, number> }>();
  for (const row of rows) {
    const byListener = new Set(strings(row.added));
    for (const c of new Set(strings(row.categories))) {
      if (c !== c.trim() || !CHIP_RE.test(c)) continue;
      const key = keyOf(c);
      if (!usableKey(key) || !(CANONICAL.has(key) || byListener.has(c))) continue;
      const entry = counts.get(key) ?? { n: 0, spellings: new Map<string, number>() };
      entry.n++;
      entry.spellings.set(c, (entry.spellings.get(c) ?? 0) + 1);
      counts.set(key, entry);
    }
  }
  const spelling = new Map<string, string>();
  for (const [key, entry] of counts) {
    spelling.set(key, [...entry.spellings].sort((a, b) => b[1] - a[1])[0][0]);
  }
  const labels = [...counts]
    .sort((a, b) => b[1].n - a[1].n)
    .map(([key]) => spelling.get(key) as string);
  return { labels, spelling };
}

/**
 * The viewer's category interests, strongest first after fading old ones. A
 * category that isn't one of the fixed ones counts only if it is also among
 * their genre interests, which only the music listener writes.
 */
export function rankTaste(rows: readonly TasteRow[], now = Date.now()): string[] {
  const keyOfRow = (r: TasteRow) => (typeof r.value === "string" ? keyOf(r.value.trim()) : "");
  const genres = new Set(
    rows.filter((r) => r.dimension === "genre" || r.dimension === "genre_family").map(keyOfRow),
  );
  return rows
    .filter((r) => r.dimension === "category")
    .map((r) => {
      const key = keyOfRow(r);
      const weight = Number(r.weight);
      const at = Date.parse(String(r.last_event_at));
      const ageDays = Number.isFinite(at) ? Math.max(0, (now - at) / DAY_MS) : TASTE_HALF_LIFE_DAYS;
      return { key, score: weight * 0.5 ** (ageDays / TASTE_HALF_LIFE_DAYS) };
    })
    .filter((t) => usableKey(t.key) && (CANONICAL.has(t.key) || genres.has(t.key)))
    .filter((t) => Number.isFinite(t.score) && t.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((t) => t.key);
}

export function mergeChips(tasteKeys: readonly string[], trending: Trending): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (label: string) => {
    const key = keyOf(label);
    if (out.length >= MAX_CHIPS || seen.has(key) || !CHIP_RE.test(label)) return;
    seen.add(key);
    out.push(label);
  };
  for (const key of tasteKeys.slice(0, MAX_TASTE_CHIPS)) add(trending.spelling.get(key) ?? displayLabel(key));
  for (const label of trending.labels) add(label);
  for (const label of FEED_CATEGORIES) add(label);
  return out;
}
