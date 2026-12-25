import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { BadgeCheck } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "~/components/ui/avatar";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { toast } from "~/components/ui/sonner";
import { Switch } from "~/components/ui/switch";
import { useFileContext } from "~/lib/Context/Context";
import { getProfilePicUrl } from "~/lib/utils/profilePic";
import type { FollowedCreator } from "~/routes/Api/subscriptions/alerts";

/** Below this there is nothing to search. */
const SEARCH_FROM = 10;
const TYPING_PAUSE_MS = 250;

export function meta() {
  return [{ title: "Upload alerts | Memories" }];
}

async function save(body: { username: string; alerts: boolean } | { all: true; alerts: boolean }) {
  const res = await fetch("/api/subscriptions/alerts", {
    method: "PATCH",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

export default function UploadAlertsPage() {
  const { userId } = useFileContext();
  const navigate = useNavigate();
  const [creators, setCreators] = useState<FollowedCreator[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [hasMore, setHasMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  // An answer for an older search must not replace a newer one.
  const latest = useRef(0);

  const load = useCallback(async (q: string, before?: string) => {
    const turn = ++latest.current;
    const params = new URLSearchParams({ ...(q && { q }), ...(before && { before }) });
    try {
      const res = await fetch(`/api/subscriptions/alerts?${params}`, { credentials: "include" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body: { creators: FollowedCreator[]; hasMore: boolean } = await res.json();
      if (turn !== latest.current) return;
      setCreators((prev) => (before ? [...prev, ...body.creators] : body.creators));
      setHasMore(body.hasMore);
      setStatus("ready");
    } catch {
      if (turn !== latest.current) return;
      if (before) toast.error("Couldn't load more. Try again.");
      else setStatus("error");
    }
  }, []);

  const q = name.trim();
  useEffect(() => {
    if (!userId) {
      navigate("/auth/login?redirect=%2Fsettings%2Fupload-alerts");
      return;
    }
    const id = window.setTimeout(() => void load(q), q ? TYPING_PAUSE_MS : 0);
    return () => window.clearTimeout(id);
  }, [userId, navigate, load, q]);

  const mark = (username: string, alerts: boolean) =>
    setCreators((prev) => prev.map((c) => (c.username === username ? { ...c, alerts } : c)));

  const toggle = async (username: string, alerts: boolean) => {
    mark(username, alerts);
    try {
      await save({ username, alerts });
    } catch {
      mark(username, !alerts);
      toast.error("That didn't save. Try again.");
    }
  };

  const setAll = async (alerts: boolean) => {
    setBusy(true);
    try {
      await save({ all: true, alerts });
      setCreators((prev) => prev.map((c) => ({ ...c, alerts })));
    } catch {
      toast.error("That didn't save. Try again.");
    } finally {
      setBusy(false);
    }
  };

  if (!userId) return null;

  const anyOn = creators.some((c) => c.alerts);

  return (
    <div className="mx-auto min-h-screen w-full max-w-2xl px-3 py-5 sm:px-5 sm:py-6">
      <div className="flex h-9 items-center justify-between">
        <h1 className="text-xl font-semibold tracking-tight text-foreground">Upload alerts</h1>
        {creators.length && !q ? (
          <Button variant="ghost" size="sm" className="-mr-2" disabled={busy} onClick={() => void setAll(!anyOn)}>
            {anyOn ? "Mute all" : "Unmute all"}
          </Button>
        ) : null}
      </div>
      {q || hasMore || creators.length >= SEARCH_FROM ? (
        <Input
          type="search"
          value={name}
          maxLength={80}
          onChange={(e) => setName(e.target.value)}
          placeholder="Search"
          aria-label="Search who you follow"
          className="mt-4 h-10 rounded-full border-transparent bg-muted px-4 shadow-none"
        />
      ) : null}

      {status === "loading" ? (
        <div role="status" aria-label="Loading" className="mt-4 space-y-1">
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="flex items-center gap-3 py-2.5">
              <span className="size-10 animate-pulse rounded-full bg-muted" />
              <span className="h-3.5 w-36 animate-pulse rounded bg-muted" />
            </div>
          ))}
        </div>
      ) : status === "error" ? (
        <div className="py-16 text-center">
          <p className="text-sm text-muted-foreground">Couldn't load who you follow.</p>
          <Button variant="outline" size="sm" className="mt-4" onClick={() => void load(q)}>
            Try again
          </Button>
        </div>
      ) : !creators.length ? (
        <p className="py-16 text-center text-sm text-muted-foreground">
          {q ? "No one by that name." : "You don't follow anyone yet."}
        </p>
      ) : (
        <ul className="mt-4">
          {creators.map(({ username, profile_pic, verified, alerts }) => (
            <li key={username} className="flex items-center gap-3">
              <Link
                to={`/profile/${encodeURIComponent(username)}`}
                className="-ml-2 flex min-w-0 flex-1 items-center gap-3 rounded-xl px-2 py-2.5 transition-colors hover:bg-accent"
              >
                <Avatar className="size-10">
                  <AvatarImage src={profile_pic ? getProfilePicUrl(profile_pic) : undefined} alt="" />
                  <AvatarFallback>{username.charAt(0).toUpperCase()}</AvatarFallback>
                </Avatar>
                <span className="truncate text-sm font-medium text-foreground">{username}</span>
                {verified ? <BadgeCheck className="size-4 shrink-0 text-muted-foreground" aria-label="Verified" /> : null}
              </Link>
              <Switch
                checked={alerts}
                onCheckedChange={(next) => void toggle(username, next)}
                aria-label={`New upload alerts from ${username}`}
              />
            </li>
          ))}
        </ul>
      )}
      {status === "ready" && hasMore ? (
        <div className="mt-6 flex justify-center">
          <Button variant="secondary" size="sm" onClick={() => void load(q, creators.at(-1)?.followed_at)}>
            Show more
          </Button>
        </div>
      ) : null}
    </div>
  );
}
