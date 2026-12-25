import { data } from "react-router";
import db from "~/lib/Database/supabase";
import { isAuthenticated } from "~/lib/Security/Password";
import { isSameOrigin } from "~/lib/Security/sameOrigin.server";
import { escapeLikePattern } from "~/lib/search/searchSafety.server";
import { setUploadAlerts } from "~/lib/Services/uploadAlerts.server";
import { checkInteractionRateLimit, checkNotificationsRateLimit } from "~/routes/Api/fun/personalizationRateLimit";

const PAGE_SIZE = 50;
const MAX_NAME = 80;
const TIME = /^\d{4}-\d{2}-\d{2}T[\d:.]{8,15}(Z|[+-]\d{2}:\d{2})$/;

export interface FollowedCreator {
  username: string;
  profile_pic: string | null;
  verified: boolean;
  alerts: boolean;
  followed_at: string;
}

interface Row {
  notify: boolean;
  created_at: string;
  channel: { username: string; profile_pic: string | null; verified: boolean | null };
}

const reply = (body: unknown, status = 200) =>
  data(body, { status, headers: { "Cache-Control": "private, no-store" } });

/** Everyone the viewer follows and whether their uploads alert, newest follow first. */
export const loader = async ({ request }: { request: Request }) => {
  try {
    const user = await isAuthenticated(request, ["id"]).catch(() => null);
    if (!user?.id) return reply({ error: "Unauthorized" }, 401);
    if (!db) return reply({ error: "Something went wrong." }, 503);
    if (!(await checkNotificationsRateLimit(user.id, "read")).allowed) {
      return reply({ error: "Too many requests" }, 429);
    }

    const params = new URL(request.url).searchParams;
    const name = (params.get("q") ?? "").trim().slice(0, MAX_NAME);
    const before = params.get("before");
    if (before !== null && !TIME.test(before)) {
      return reply({ error: "Invalid request" }, 400);
    }

    let query = db
      .from("subscriptions")
      .select("notify, created_at, channel:users!subscriptions_channel_fkey!inner(username, profile_pic, verified)")
      .eq("subscriber_id", user.id)
      .order("created_at", { ascending: false })
      .limit(PAGE_SIZE + 1);
    if (name) query = query.ilike("channel.username", `%${escapeLikePattern(name)}%`);
    if (before) query = query.lt("created_at", before);
    const { data: found, error } = await query;
    if (error) throw new Error(error.message);

    const rows = (found ?? []) as unknown as Row[];
    const creators: FollowedCreator[] = rows.slice(0, PAGE_SIZE).map(({ notify, created_at, channel }) => ({
      username: channel.username,
      profile_pic: channel.profile_pic,
      verified: channel.verified === true,
      alerts: notify,
      followed_at: created_at,
    }));
    return reply({ creators, hasMore: rows.length > PAGE_SIZE });
  } catch (e) {
    console.error("subscriptions/alerts loader:", e instanceof Error ? e.message : e);
    return reply({ error: "Something went wrong." }, 500);
  }
};

/** { username, alerts } for one creator, { all: true, alerts } for everyone. */
export const action = async ({ request }: { request: Request }) => {
  try {
    if (request.method !== "PATCH") return reply({ error: "Method not allowed" }, 405);
    if (!isSameOrigin(request)) return reply({ error: "Forbidden" }, 403);
    const user = await isAuthenticated(request, ["id"]);
    if (!user?.id) return reply({ error: "Unauthorized" }, 401);
    if (!db) return reply({ error: "Something went wrong." }, 503);
    if (!(await checkInteractionRateLimit(request, user.id)).allowed) {
      return reply({ error: "Too many requests" }, 429);
    }

    const body = await request.json().catch(() => null);
    const { username, alerts, all } = body ?? {};
    const one = typeof username === "string" && username.length > 0 && username.length <= MAX_NAME;
    if (typeof alerts !== "boolean" || (all === true ? username !== undefined : !one)) {
      return reply({ error: "Invalid request" }, 400);
    }

    let channelId: string | null = null;
    if (one) {
      const { data: channel, error } = await db.from("users").select("id").eq("username", username).maybeSingle();
      if (error) throw new Error(error.message);
      if (!channel) return reply({ error: "Not subscribed" }, 404);
      channelId = channel.id;
    }
    if (!(await setUploadAlerts(user.id, alerts, channelId))) return reply({ error: "Not subscribed" }, 404);
    return reply({ alerts });
  } catch (e) {
    console.error("subscriptions/alerts action:", e instanceof Error ? e.message : e);
    return reply({ error: "Something went wrong." }, 500);
  }
};
