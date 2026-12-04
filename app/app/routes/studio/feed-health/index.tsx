import type { ReactNode } from "react";
import { Link, useLoaderData, type MetaFunction } from "react-router";
import { Activity } from "lucide-react";
import db from "~/lib/Database/supabase";
import { adminUserId } from "~/lib/Security/admin.server";
import { buildPageMeta } from "~/lib/seo";
import { cn } from "~/lib/utils";
import { formatNumber } from "~/lib/utils/formatNumber";
import { EmptyState, ErrorNote, PageBody, PageHeader, Panel, StatTile } from "../components/StudioUI";

export const meta: MetaFunction = () =>
  buildPageMeta({
    title: "Feed health | Memories",
    description: "How the reels feed lands with viewers.",
    canonicalPath: "/brozystudio/feed-health",
    noindex: true,
  });

const RANGES = [7, 14, 30] as const;
type Range = (typeof RANGES)[number];

interface DayRow {
  day: string;
  views: number;
  viewers: number;
  sessions: number;
  session_minutes: number | null;
  skip_rate: number;
  watched_rate: number;
  like_rate: number;
  came_back_rate: number | null;
}

interface PoolRow {
  pool: string;
  views: number;
  avg_seconds: number;
  skip_rate: number;
  watched_rate: number;
  like_rate: number;
}

interface Health {
  since: string;
  days: DayRow[];
  pools: PoolRow[];
  totals: {
    views: number;
    viewers: number;
    session_minutes: number | null;
    skip_rate: number | null;
    watched_rate: number | null;
    like_rate: number | null;
    stored_rows: number;
    stored_size: string;
  };
}

type Problem = "not_migrated" | "failed" | null;

export const loader = async ({ request }: { request: Request }) => {
  // 404 rather than 403: an admin page shouldn't confirm it exists.
  if (!(await adminUserId(request))) throw new Response("Not Found", { status: 404 });

  const asked = Number(new URL(request.url).searchParams.get("days"));
  const days: Range = RANGES.find((r) => r === asked) ?? 14;
  if (!db) return { days, health: null, problem: "failed" as Problem };

  const { data, error } = await db.rpc("feed_health", { p_days: days });
  if (error) {
    const notMigrated = error.code === "PGRST202" || error.code === "42883";
    if (!notMigrated) console.error("[feed-health]", error.message ?? error);
    return { days, health: null, problem: (notMigrated ? "not_migrated" : "failed") as Problem };
  }
  return { days, health: data as Health, problem: null as Problem };
};

/** Where a reel came from, in words. The keys are the pool names the feed SQL writes. */
const POOL_LABELS: Record<string, string> = {
  foryou: "For you",
  trending: "Trending",
  fresh: "Fresh",
  popular: "Popular",
  discovery: "Discovery",
  related: "Related",
  following: "Following",
  profile: "From a profile",
  entry: "Opened directly",
  unknown: "Unlabeled",
};

const pct = (rate: number | null | undefined) =>
  rate == null ? "None" : `${Math.round(rate * 1000) / 10}%`;

// A fixed locale so the server and the browser print the same text.
const dayLabel = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

function RangePicker({ current }: { current: Range }) {
  return (
    <nav
      aria-label="Time range"
      className="inline-flex items-center gap-0.5 rounded-lg border border-border/60 bg-card/40 p-0.5"
    >
      {RANGES.map((r) => (
        <Link
          key={r}
          to={`?days=${r}`}
          preventScrollReset
          aria-current={r === current ? "page" : undefined}
          className={cn(
            "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
            r === current
              ? "bg-accent text-accent-foreground"
              : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
          )}
        >
          {r} days
        </Link>
      ))}
    </nav>
  );
}

/** Scrolls sideways inside its panel on phones instead of squeezing the columns. */
function Table({ head, minWidth, children }: { head: string[]; minWidth: string; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className={cn("w-full text-sm", minWidth)}>
        <thead>
          <tr className="text-[11px] uppercase tracking-wide text-muted-foreground">
            {head.map((h, i) => (
              <th
                key={h}
                scope="col"
                className={cn("whitespace-nowrap px-4 py-2.5 font-medium sm:px-5", i === 0 ? "text-left" : "text-right")}
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="[&>tr]:border-t [&>tr]:border-border/50 [&_td:not(:first-child)]:text-right [&_td]:whitespace-nowrap [&_td]:px-4 [&_td]:py-2.5 [&_td]:tabular-nums sm:[&_td]:px-5">
          {children}
        </tbody>
      </table>
    </div>
  );
}

export default function FeedHealth() {
  const { days, health, problem } = useLoaderData<typeof loader>();
  const t = health?.totals;

  return (
    <PageBody>
      <PageHeader
        title="Feed health"
        description="How the reels feed lands with signed in viewers. Days are in UTC."
        actions={<RangePicker current={days} />}
      />

      {problem === "not_migrated" && (
        <ErrorNote>
          Nothing is being collected yet. Run app/database/migrations/feed_signals.sql in the Supabase SQL
          editor to start.
        </ErrorNote>
      )}
      {problem === "failed" && <ErrorNote>Couldn't load feed health right now. The server log has the details.</ErrorNote>}

      {health && t && t.views === 0 && (
        <EmptyState
          variant="panel"
          icon={Activity}
          title="No reel views yet"
          description="Numbers show up here as signed in viewers swipe through reels."
        />
      )}

      {health && t && t.views > 0 && (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 2xl:grid-cols-6">
            <StatTile label="Reel views" value={formatNumber(t.views)} />
            <StatTile label="Viewers" value={formatNumber(t.viewers)} />
            <StatTile label="Minutes a visit" value={t.session_minutes ?? "None"} />
            <StatTile label="Watched through" value={pct(t.watched_rate)} hint="15s, or 80% of a short reel" />
            <StatTile label="Skipped" value={pct(t.skip_rate)} hint="Gone in under 2s" />
            <StatTile label="Liked" value={pct(t.like_rate)} />
          </div>

          <Panel title="Where reels came from" bodyClassName="p-0">
            <Table
              head={["Source", "Views", "Avg time", "Watched through", "Skipped", "Liked"]}
              minWidth="min-w-[40rem]"
            >
              {health.pools.map((p) => (
                <tr key={p.pool}>
                  <td className="text-foreground">{POOL_LABELS[p.pool] ?? p.pool}</td>
                  <td>{formatNumber(p.views)}</td>
                  <td>{p.avg_seconds}s</td>
                  <td>{pct(p.watched_rate)}</td>
                  <td>{pct(p.skip_rate)}</td>
                  <td>{pct(p.like_rate)}</td>
                </tr>
              ))}
            </Table>
          </Panel>

          <Panel title="Day by day" bodyClassName="p-0">
            <Table
              head={["Day", "Views", "Viewers", "Minutes a visit", "Watched through", "Skipped", "Liked", "Back next day"]}
              minWidth="min-w-[52rem]"
            >
              {health.days.map((d) => (
                <tr key={d.day}>
                  <td className="text-foreground">{dayLabel(d.day)}</td>
                  <td>{formatNumber(d.views)}</td>
                  <td>{formatNumber(d.viewers)}</td>
                  <td>{d.session_minutes ?? "None"}</td>
                  <td>{pct(d.watched_rate)}</td>
                  <td>{pct(d.skip_rate)}</td>
                  <td>{pct(d.like_rate)}</td>
                  <td>{d.came_back_rate == null ? "Pending" : pct(d.came_back_rate)}</td>
                </tr>
              ))}
            </Table>
          </Panel>

          <p className="text-xs text-muted-foreground">
            About {formatNumber(t.stored_rows)} events stored ({t.stored_size}). Each is kept for 30 days.
          </p>
        </>
      )}
    </PageBody>
  );
}
