/**
 * AI key moments (table file_key_moments, filled by GoUpload). Only server code
 * uses this. It isn't named .server.ts because the watch page file, which also
 * ships a component, imports it for its loader.
 */
import db from "~/lib/Database/supabase";
import {
  parseChapters,
  readChapters,
  type Chapter,
} from "~/components/components/hlsplayer/controls/seek/functions/parseChapters";

const TABLE = "file_key_moments";

type WatchedFile = {
  id?: string | null;
  duration?: unknown;
  is_reel?: boolean | null;
  file_description?: string | null;
};

/** Never throws and never blocks the page: a video without key moments is still a video. */
export async function loadKeyMoments(file: WatchedFile): Promise<Chapter[]> {
  const duration = Number(file.duration);
  if (!db || !file.id || file.is_reel || !(duration > 0)) return [];
  // The uploader's own sections win.
  if (parseChapters(file.file_description, duration).length > 0) return [];
  try {
    const { data, error } = await db.from(TABLE).select("moments").eq("file_id", file.id).eq("hidden", false).maybeSingle();
    if (error) {
      console.error("key moments:", error.message);
      return [];
    }
    return readChapters(data?.moments, duration);
  } catch (e) {
    console.error("key moments:", e);
    return [];
  }
}

export async function keyMomentsEnabled(fileId: string): Promise<boolean> {
  if (!db) return true;
  const { data, error } = await db.from(TABLE).select("hidden").eq("file_id", fileId).maybeSingle();
  if (error) console.error("key moments switch:", error.message);
  return data?.hidden !== true;
}

/** The caller has already checked that the file belongs to the person asking. */
export async function setKeyMomentsEnabled(fileId: string, enabled: boolean): Promise<boolean> {
  if (!db) return false;
  const { error } = await db.from(TABLE).upsert({ file_id: fileId, hidden: !enabled }, { onConflict: "file_id" });
  if (error) console.error("key moments switch:", error.message);
  return !error;
}
