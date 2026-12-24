import { isAuthenticated } from "~/lib/Security/Password";
import db from "~/lib/Database/supabase";
import { isSameOrigin } from "~/lib/Security/sameOrigin.server";
import { checkNotificationsRateLimit } from "~/routes/Api/fun/personalizationRateLimit";

/**
 * The browsers' own push services. Our server sends requests to the address it
 * is given here, so it can't be just any address.
 */
const PUSH_HOSTS = /^(fcm\.googleapis\.com|jmt17\.google\.com|([a-z0-9-]+\.)+(push\.services\.mozilla\.com|notify\.windows\.com|push\.apple\.com))$/;
const KEY = /^[A-Za-z0-9_-]{16,200}={0,2}$/;

function isPushEndpoint(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 1024 || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && !url.port && !url.username && !url.password && PUSH_HOSTS.test(url.hostname);
}

const toJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

export const action = async ({ request }: { request: Request }) => {
  try {
    if (!isSameOrigin(request)) return toJson({ error: "Forbidden" }, 403);
    const user = await isAuthenticated(request, ["id"]);
    if (!user?.id) return toJson({ error: "Unauthorized" }, 401);
    if (!db) return toJson({ error: "Something went wrong." }, 500);
    if (!(await checkNotificationsRateLimit(user.id, "write")).allowed) {
      return toJson({ error: "Too many requests" }, 429);
    }

    if (request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const endpoint = body?.endpoint;
      const keys = body?.keys;
      if (!isPushEndpoint(endpoint)) {
        return toJson({ error: "Something went wrong." }, 400);
      }
      if (typeof keys?.p256dh !== "string" || !KEY.test(keys.p256dh) || typeof keys.auth !== "string" || !KEY.test(keys.auth)) {
        return toJson({ error: "Something went wrong." }, 400);
      }

      const { error } = await db.from("push_subscriptions").upsert(
        {
          user_id: user.id,
          endpoint,
          p256dh: keys.p256dh,
          auth: keys.auth,
        },
        { onConflict: "endpoint" }
      );

      if (error) {
        console.error("push-subscribe error:", error.message);
        return toJson({ error: "Something went wrong." }, 500);
      }
      return toJson({ success: true });
    }

    if (request.method === "DELETE") {
      const body = await request.json().catch(() => ({}));
      const endpoint = body?.endpoint;
      if (typeof endpoint !== "string" || !endpoint || endpoint.length > 1024) {
        return toJson({ error: "Something went wrong." }, 400);
      }

      const { error } = await db
        .from("push_subscriptions")
        .delete()
        .eq("user_id", user.id)
        .eq("endpoint", endpoint);

      if (error) {
        console.error("push-unsubscribe error:", error.message);
        return toJson({ error: "Something went wrong." }, 500);
      }
      return toJson({ success: true });
    }

    return toJson({ error: "Something went wrong." }, 405);
  } catch (e) {
    console.error("push-subscribe action:", e);
    return toJson({ error: "Something went wrong." }, 500);
  }
};
