import db from "~/lib/Database/supabase";
import { FEED_CATEGORIES } from "./feedCategories";
import { mergeChips, NO_TRENDING, rankTaste, trendingFromRows, type Trending } from "./feedChips";

const TRENDING_SAMPLE = 500;
const TRENDING_TTL_MS = 10 * 60 * 1000;
// Categories, genres and genre families together; genres decide which
// non-fixed categories are real topics.
const TASTE_ROWS = 150;

let trendingCache: { at: number; value: Trending } | null = null;
let trendingInflight: Promise<Trending> | null = null;

// Shared by every viewer, so it is read at most once per TTL per instance.
function trending(): Promise<Trending> {
  if (trendingCache && Date.now() - trendingCache.at < TRENDING_TTL_MS) {
    return Promise.resolve(trendingCache.value);
  }
  trendingInflight ??= (async () => {
    const { data, error } = await db!
      .from("files")
      .select("categories, added:metadata->sound->added_categories")
      .eq("is_public", true)
      .eq("is_adult", false)
      .in("upload_status", ["completed", "complete"])
      .order("created_at", { ascending: false })
      .limit(TRENDING_SAMPLE);
    if (error || !Array.isArray(data)) return trendingCache?.value ?? NO_TRENDING;
    const value = trendingFromRows(data);
    trendingCache = { at: Date.now(), value };
    return value;
  })().finally(() => {
    trendingInflight = null;
  });
  return trendingInflight;
}

async function tasteKeys(userId: string): Promise<string[]> {
  const { data, error } = await db!
    .from("user_taste")
    .select("dimension, value, weight, last_event_at")
    .eq("user_id", userId)
    .in("dimension", ["category", "genre", "genre_family"])
    .gt("weight", 0)
    .order("weight", { ascending: false })
    .limit(TASTE_ROWS);
  if (error || !Array.isArray(data)) return [];
  return rankTaste(data);
}

export async function feedChipsFor(userId: string | null): Promise<string[]> {
  if (!db) return [...FEED_CATEGORIES];
  const [trend, taste] = await Promise.all([
    trending().catch(() => NO_TRENDING),
    userId ? tasteKeys(userId).catch(() => []) : Promise.resolve([]),
  ]);
  return mergeChips(taste, trend);
}
