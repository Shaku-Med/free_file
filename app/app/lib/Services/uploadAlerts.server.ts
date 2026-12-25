import db from "~/lib/Database/supabase";

/**
 * Turns new upload alerts on or off for one creator, or for everyone the user
 * follows. Returns false when they don't follow that creator.
 */
export async function setUploadAlerts(userId: string, alerts: boolean, channelId: string | null): Promise<boolean> {
  let update = db!
    .from("subscriptions")
    // Whatever was posted while it was off counts as read, so turning it back on isn't a pile of old news.
    .update(alerts ? { notify: true, uploads_seen_at: new Date().toISOString() } : { notify: false })
    .eq("subscriber_id", userId);
  update = channelId ? update.eq("channel_id", channelId) : update.neq("notify", alerts);
  const { data, error } = await update.select("notify");
  if (error) throw new Error(error.message);
  return !channelId || Boolean(data?.length);
}
