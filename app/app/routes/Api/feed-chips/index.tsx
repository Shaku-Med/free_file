import { isAuthenticated } from "~/lib/Security/Password";
import { FEED_CATEGORIES } from "~/lib/feed/feedCategories";
import { feedChipsFor } from "~/lib/feed/feedChips.server";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// GET /api/feed-chips: the Home tag bar for whoever is signed in. Names only;
// the taste weights behind the order stay on the server.
export const loader = async ({ request }: { request: Request }) => {
  const user = await isAuthenticated(request, ["id"]).catch(() => null);
  const id = user && typeof user !== "boolean" ? user.id : null;
  const userId = typeof id === "string" && UUID_RE.test(id) ? id : null;

  const chips = await feedChipsFor(userId).catch(() => [...FEED_CATEGORIES]);
  return new Response(JSON.stringify({ chips }), {
    headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store" },
  });
};
