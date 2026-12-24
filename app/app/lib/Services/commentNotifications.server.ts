import db from "~/lib/Database/supabase";
import { notify } from "~/lib/Services/NotificationService";

/** One comment can't be used to ping a crowd. */
const MAX_MENTIONS = 10;

/** Tells whoever a new comment is for, each person once. Never throws. */
export async function notifyAboutComment({ actorId, fileId, commentId, parentId, text }: {
  actorId: string;
  fileId: string;
  commentId: string;
  parentId: string | null;
  text: string;
}): Promise<void> {
  if (!db) return;
  try {
    const told = new Set([actorId]);
    if (parentId) {
      const { data } = await db.from("comments").select("user_id").eq("id", parentId).maybeSingle();
      if (data?.user_id && !told.has(data.user_id)) {
        told.add(data.user_id);
        await notify({ userId: data.user_id, type: "comment_reply", actorId, targetId: parentId, fileId, commentId });
      }
    } else {
      const { data } = await db.from("files").select("owner_id").eq("id", fileId).maybeSingle();
      if (data?.owner_id && !told.has(data.owner_id)) {
        told.add(data.owner_id);
        await notify({ userId: data.owner_id, type: "file_comment", actorId, targetId: fileId, fileId, commentId });
      }
    }

    const names = [...new Set(Array.from(text.matchAll(/@([\w.-]+)/g), (m) => m[1]))].slice(0, MAX_MENTIONS);
    if (!names.length) return;
    const { data: mentioned } = await db.from("users").select("id").in("username", names);
    await Promise.all(
      (mentioned ?? [])
        .filter(({ id }: { id: string }) => !told.has(id))
        .map(({ id }: { id: string }) => notify({ userId: id, type: "comment_mention", actorId, targetId: fileId, fileId, commentId })),
    );
  } catch (e) {
    console.error("[notifications] comment:", e instanceof Error ? e.message : e);
  }
}
