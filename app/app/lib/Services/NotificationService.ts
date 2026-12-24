import db from "~/lib/Database/supabase";
import { startPushFlusher } from "~/lib/Services/PushQueue.server";
import type { NotificationType } from "~/lib/notifications/notifications";

/** Upload notifications, written by uploadNotifications.server, expire after this many days. */
export const NOTIFICATION_EXPIRY_DAYS = 90;

interface Activity {
  userId: string;
  type: NotificationType;
  actorId: string;
  /** What it is about: the video, the comment or the channel. Everyone who acts on it shares one notification. */
  targetId: string;
}

async function callRpc(name: string, args: Record<string, string | null>): Promise<void> {
  if (!db) return;
  try {
    const { error } = await db.rpc(name, args);
    if (error) console.error(`[notifications] ${name}:`, error.message);
  } catch (e) {
    console.error(`[notifications] ${name}:`, e instanceof Error ? e.message : e);
  }
}

/**
 * Tells someone about activity. It joins the unread notification about the same
 * thing if there is one, and the phone alert follows from that row, spaced out
 * by the database (calm_notifications.sql). Never throws.
 */
export async function notify({ userId, type, actorId, targetId, fileId, commentId }: Activity & {
  fileId?: string | null;
  commentId?: string | null;
}): Promise<void> {
  if (userId === actorId) return;
  startPushFlusher();
  await callRpc("add_notification", {
    p_user: userId,
    p_type: type,
    p_actor: actorId,
    p_target: targetId,
    p_file: fileId ?? null,
    p_comment: commentId ?? null,
  });
}

/** Takes an unlike or unsubscribe back out, along with an alert that hasn't gone yet. */
export async function undoNotification({ userId, type, actorId, targetId }: Activity): Promise<void> {
  if (userId === actorId) return;
  await callRpc("remove_notification", { p_user: userId, p_type: type, p_actor: actorId, p_target: targetId });
}
