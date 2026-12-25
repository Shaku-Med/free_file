import { isAuthenticated } from "~/lib/Security/Password";
import db from "~/lib/Database/supabase";
import { isValidUUID, validateInteger } from "~/lib/Security/inputValidation";
import { isSameOrigin } from "~/lib/Security/sameOrigin.server";
import { checkNotificationsRateLimit } from "~/routes/Api/fun/personalizationRateLimit";
import {
  NOTIFICATION_KINDS,
  isUploadNotification,
  type NotificationItem,
  type NotificationKind,
  type NotificationPerson,
} from "~/lib/notifications/notifications";

const MAX_PAGE = 50;
const UPLOADS: NotificationKind = "Following";
/** A creator's uploads aren't stored per follower, so their id is the follow and how far it was read. */
const UPLOADS_ID = /^([0-9a-f-]{36})\.(\d{13})$/i;

interface Row {
  id: string;
  type: NotificationItem["type"];
  actor_id: string;
  actors: string[] | null;
  actor_count: number | null;
  comment_id: string | null;
  created_at: string;
  read_at: string | null;
  files: (NonNullable<NotificationItem["file"]> & { owner_id: string; visibility: string | null }) | null;
}

const toJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store" },
  });

async function unreadCountOf(userId: string): Promise<number> {
  const [stored, uploads] = await Promise.all([
    db!.from("notifications").select("id", { count: "exact", head: true }).eq("user_id", userId).is("read_at", null),
    db!.rpc("count_followed_uploads", { p_user: userId }),
  ]);
  const error = stored.error ?? uploads.error;
  if (error) throw new Error(error.message);
  return (stored.count ?? 0) + (Number(uploads.data) || 0);
}

interface UploadsRow {
  follow_id: string;
  latest: string;
  uploads: number;
  unread: boolean;
  username: string;
  profile_pic: string | null;
  file: NotificationItem["file"];
}

async function followedUploads(userId: string, before: string | null, limit: number): Promise<NotificationItem[]> {
  const { data, error } = await db!.rpc("get_followed_uploads", { p_user: userId, p_before: before, p_limit: limit });
  if (error) throw new Error(error.message);
  return ((data ?? []) as UploadsRow[]).map((row) => ({
    id: `${row.follow_id}.${Date.parse(row.latest)}`,
    type: "channel_upload",
    created_at: row.latest,
    read: !row.unread,
    count: 1,
    people: [{ username: row.username, profile_pic: row.profile_pic }],
    uploads: row.uploads,
    comment_id: null,
    file: row.file,
  }));
}

/** Marks uploads read, up to a moment on one follow, or all of them. */
async function markUploadsRead(userId: string, seenAt: Date, followId?: string): Promise<void> {
  const seen = new Date(Math.min(seenAt.getTime(), Date.now())).toISOString();
  let update = db!.from("subscriptions").update({ uploads_seen_at: seen }).eq("subscriber_id", userId).lt("uploads_seen_at", seen);
  if (followId) update = update.eq("id", followId);
  const { error } = await update;
  if (error) throw new Error(error.message);
}

async function markStoredRead(userId: string, ids: string[] | null): Promise<void> {
  let update = db!
    .from("notifications")
    .update({ read_at: new Date().toISOString() })
    .eq("user_id", userId)
    .is("read_at", null);
  if (ids) update = update.in("id", ids);
  const { error } = await update;
  if (error) throw new Error(error.message);
}

async function storedNotifications(userId: string, kind: NotificationKind | null, before: string | null, limit: number) {
  let query = db!
    .from("notifications")
    .select(
      "id, type, actor_id, actors, actor_count, comment_id, created_at, read_at, " +
        "files!file_id(unique_id, file_title, default_thumbnail, file_type, endpoint, created_at, filename, is_adult, owner_id, visibility)",
    )
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (kind) query = query.in("type", NOTIFICATION_KINDS[kind]);
  if (before) query = query.lt("created_at", before);
  const { data, error } = await query;
  if (error) throw new Error(error.message);

  const rows = (data ?? []) as unknown as Row[];
  const people = await peopleById([...new Set(rows.flatMap(actorsOf))]);
  return rows.map((row): NotificationItem => ({
    id: row.id,
    type: row.type,
    created_at: row.created_at,
    read: row.read_at !== null,
    count: row.actor_count ?? 1,
    people: actorsOf(row).flatMap((id) => people.get(id) ?? []),
    comment_id: row.comment_id,
    file: fileFor(row.files, userId),
  }));
}

async function peopleById(ids: string[]): Promise<Map<string, NotificationPerson>> {
  if (!ids.length) return new Map();
  const { data, error } = await db!.from("users").select("id, username, profile_pic").in("id", ids);
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as (NotificationPerson & { id: string })[];
  return new Map(rows.map(({ id, username, profile_pic }) => [id, { username, profile_pic }]));
}

/** Rows from before calm_notifications.sql only have actor_id. */
const actorsOf = (row: Row) =>
  isUploadNotification(row.type) ? [] : row.actors?.length ? row.actors : [row.actor_id];

/** Someone else's video that has since gone private keeps its title and picture to itself. */
function fileFor(file: Row["files"], viewerId: string): NotificationItem["file"] {
  if (!file) return null;
  const { owner_id, visibility, ...shown } = file;
  return owner_id !== viewerId && visibility === "private" ? null : shown;
}

export const loader = async ({ request }: { request: Request }) => {
  try {
    const user = await isAuthenticated(request, ["id"]).catch(() => null);
    if (!user?.id) return toJson({ error: "Unauthorized" }, 401);
    if (!db) return toJson({ error: "Something went wrong." }, 500);
    if (!(await checkNotificationsRateLimit(user.id, "read")).allowed) {
      return toJson({ error: "Too many requests" }, 429);
    }

    const params = new URL(request.url).searchParams;
    if (params.get("count") === "1") return toJson({ unreadCount: await unreadCountOf(user.id) });

    const kind = params.get("kind");
    if (kind !== null && !Object.hasOwn(NOTIFICATION_KINDS, kind)) return toJson({ error: "Invalid kind" }, 400);
    const before = params.get("before");
    if (before !== null && (before.length > 40 || !/^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/.test(before))) {
      return toJson({ error: "Invalid before" }, 400);
    }
    const limit = validateInteger(params.get("limit"), 1, MAX_PAGE) ?? 20;

    const [stored, uploads, unreadCount] = await Promise.all([
      kind === UPLOADS ? [] : storedNotifications(user.id, kind as NotificationKind | null, before, limit + 1),
      kind && kind !== UPLOADS ? [] : followedUploads(user.id, before, limit + 1),
      unreadCountOf(user.id),
    ]);
    const items = [...stored, ...uploads].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    return toJson({ items: items.slice(0, limit), hasMore: items.length > limit, unreadCount });
  } catch (e) {
    console.error("notifications loader:", e instanceof Error ? e.message : e);
    return toJson({ error: "Something went wrong." }, 500);
  }
};

/** Marks notifications read: { ids: [...] } or { all: true }. */
export const action = async ({ request }: { request: Request }) => {
  try {
    if (request.method !== "PATCH") return toJson({ error: "Method not allowed" }, 405);
    if (!isSameOrigin(request)) return toJson({ error: "Forbidden" }, 403);
    const user = await isAuthenticated(request, ["id"]);
    if (!user?.id) return toJson({ error: "Unauthorized" }, 401);
    if (!db) return toJson({ error: "Something went wrong." }, 500);
    if (!(await checkNotificationsRateLimit(user.id, "write")).allowed) {
      return toJson({ error: "Too many requests" }, 429);
    }

    const body = await request.json().catch(() => null);
    const ids: unknown = body?.ids;
    const all = body?.all === true;
    const valid = (id: unknown) => typeof id === "string" && (isValidUUID(id) || isValidUUID(UPLOADS_ID.exec(id)?.[1]));
    if (!all && (!Array.isArray(ids) || !ids.length || ids.length > MAX_PAGE || !ids.every(valid))) {
      return toJson({ error: "Invalid ids" }, 400);
    }

    const list = all ? [] : (ids as string[]);
    const work: Promise<void>[] = list.flatMap((id) => {
      const match = UPLOADS_ID.exec(id);
      return match ? [markUploadsRead(user.id, new Date(Number(match[2])), match[1])] : [];
    });
    if (all) work.push(markUploadsRead(user.id, new Date()));
    const storedIds = list.filter(isValidUUID);
    if (all || storedIds.length) work.push(markStoredRead(user.id, all ? null : storedIds));
    await Promise.all(work);
    return toJson({ unreadCount: await unreadCountOf(user.id) });
  } catch (e) {
    console.error("notifications action:", e instanceof Error ? e.message : e);
    return toJson({ error: "Something went wrong." }, 500);
  }
};
