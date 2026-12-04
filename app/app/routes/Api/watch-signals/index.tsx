import { data } from "react-router";
import type { ActionFunctionArgs } from "react-router";
import { isAuthenticated } from "~/lib/Security/Password";
import db from "~/lib/Database/supabase";
import { isValidUUID } from "~/lib/Security/inputValidation";
import { isSameOrigin } from "~/lib/Security/sameOrigin.server";
import { checkWatchSignalsRateLimit } from "~/routes/Api/fun/personalizationRateLimit";

/**
 * POST /api/watch-signals — batched watch signals from the reel deck
 * (counterpart to /api/feed-signals for negative ones).
 * Body: { sessionId?, items: [{ fileId, ownerId?, categories?, dwellMs?, pool?, position? }, ...] }
 *
 * Feeds record_feed_signals (feed_impressions, feed_events,
 * user_interest_scores, user_creator_affinity). User id always comes from the
 * session. Fire-and-forget on the client; errors here must never break playback.
 * ownerId and categories only matter to the older SQL: the current one reads
 * both from the file row. Drop them once feed_signals.sql is live everywhere.
 */

const MAX_ITEMS = 50;
const MAX_CATEGORIES = 8;
const MAX_DWELL_MS = 15 * 60 * 1000;
const POOL = /^[a-z_]{1,24}$/;

// Write-only: stray GETs (prefetch, probe) get 405 — not the router "no loader" error.
export const loader = async () => new Response(null, { status: 405 });

export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  if (!isSameOrigin(request)) return new Response(null, { status: 403 });

  const user = await isAuthenticated(request, ["id"]);
  if (!user?.id) return new Response(null, { status: 401 });
  if (!db) return new Response(null, { status: 500 });

  const limit = await checkWatchSignalsRateLimit(request, user.id);
  if (!limit.allowed) return new Response(null, { status: 429 });

  let body: { items?: unknown; sessionId?: unknown };
  try {
    body = (await request.json()) as { items?: unknown; sessionId?: unknown };
  } catch {
    return new Response(null, { status: 400 });
  }

  const sessionId =
    typeof body.sessionId === "string" && isValidUUID(body.sessionId) ? body.sessionId : null;

  const rawItems = Array.isArray(body.items) ? body.items.slice(0, MAX_ITEMS) : [];
  const items = rawItems
    .map((it) => {
      const o = (it ?? {}) as Record<string, unknown>;
      const fileId = typeof o.fileId === "string" ? o.fileId.trim() : "";
      if (!isValidUUID(fileId)) return null;
      const ownerId =
        typeof o.ownerId === "string" && isValidUUID(o.ownerId.trim()) ? o.ownerId.trim() : null;
      const dwellMs = Number(o.dwellMs);
      const position = Number(o.position);
      const categories = Array.isArray(o.categories)
        ? o.categories
            .filter((c): c is string => typeof c === "string" && c.trim().length > 0 && c.length <= 100)
            .slice(0, MAX_CATEGORIES)
        : [];
      return {
        file_id: fileId,
        owner_id: ownerId,
        categories,
        dwell_ms: Number.isFinite(dwellMs) && dwellMs > 0 ? Math.min(Math.round(dwellMs), MAX_DWELL_MS) : 0,
        session_id: sessionId,
        pool: typeof o.pool === "string" && POOL.test(o.pool) ? o.pool : null,
        position: Number.isInteger(position) && position >= 0 && position <= 9999 ? position : null,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  if (items.length === 0) return data({ success: true, recorded: 0 }, { status: 200 });

  const { error } = await db.rpc("record_feed_signals", {
    p_user_id: user.id,
    p_items: items,
  });
  if (error) {
    console.error("[watch-signals] rpc:", error.message ?? error);
    return new Response(null, { status: 500 });
  }

  return data({ success: true, recorded: items.length }, { status: 200 });
};
