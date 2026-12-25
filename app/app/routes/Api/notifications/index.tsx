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
  const { count, error } = await db!
    .from("notifications")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .is("read_at", null);
  if (error) throw new Error(error.message);
  return count ?? 0;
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

    let query = db
      .from("notifications")
      .select(
        "id, type, actor_id, actors, actor_count, comment_id, created_at, read_at, " +
          "files!file_id(unique_id, file_title, default_thumbnail, file_type, endpoint, created_at, filename, is_adult, owner_id, visibility)",
      )
      .eq("user_id", user.id)
      .order("created_at", { ascending: false })
      .limit(limit + 1);
    if (kind) query = query.in("type", NOTIFICATION_KINDS[kind as NotificationKind]);
    if (before) query = query.lt("created_at", before);

    const [{ data, error }, unreadCount] = await Promise.all([query, unreadCountOf(user.id)]);
    if (error) throw new Error(error.message);

    const rows = (data ?? []) as unknown as Row[];
    const page = rows.slice(0, limit);
    const people = await peopleById([...new Set(page.flatMap(actorsOf))]);
    const items: NotificationItem[] = page.map((row) => ({
      id: row.id,
      type: row.type,
      created_at: row.created_at,
      read: row.read_at !== null,
      count: row.actor_count ?? 1,
      people: actorsOf(row).flatMap((id) => people.get(id) ?? []),
      comment_id: row.comment_id,
      file: fileFor(row.files, user.id),
    }));
    return toJson({ items, hasMore: rows.length > limit, unreadCount });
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
    let update = db
      .from("notifications")
      .update({ read_at: new Date().toISOString() })
      .eq("user_id", user.id)
      .is("read_at", null);
    if (body?.all !== true) {
      if (!Array.isArray(ids) || !ids.length || ids.length > MAX_PAGE || !ids.every(isValidUUID)) {
        return toJson({ error: "Invalid ids" }, 400);
      }
      update = update.in("id", ids);
    }
    const { error } = await update;
    if (error) throw new Error(error.message);
    return toJson({ unreadCount: await unreadCountOf(user.id) });
  } catch (e) {
    console.error("notifications action:", e instanceof Error ? e.message : e);
    return toJson({ error: "Something went wrong." }, 500);
  }
};
