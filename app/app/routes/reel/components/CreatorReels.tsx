import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { Loader2, Play } from "~/components/icons";
import { Button } from "~/components/ui/button";
import ImageLoad from "~/routes/Home/components/ImageLoad/ImageLoad";
import { buildReelWatchPath } from "~/lib/reel/reelProfileContext";
import { getThumbnailUrl } from "~/lib/utils";
import { formatNumber } from "~/lib/utils/formatNumber";
import type { FileType } from "~/lib/types";

const PAGE_SIZE = 24;
/** Swiping fast past several creators shouldn't ask for each one's reels. */
const SETTLE_MS = 250;
const GRID = "grid grid-cols-3 gap-1.5";
const noRetry = () => {};

interface CreatorReelsProps {
  ownerId: string;
  ownerUsername?: string;
  /** The reel on screen, marked in the grid. */
  currentUniqueId?: string;
}

/** The creator's own reels, newest first. Picking one plays it and keeps swiping through theirs. */
export function CreatorReels({ ownerId, ownerUsername, currentUniqueId }: CreatorReelsProps) {
  const [files, setFiles] = useState<FileType[]>([]);
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(true);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const requestRef = useRef<AbortController | null>(null);

  const load = useCallback(
    async (next: number) => {
      requestRef.current?.abort();
      const request = new AbortController();
      requestRef.current = request;
      setLoading(true);
      setFailed(false);
      try {
        const params = new URLSearchParams({ userId: ownerId, tab: "shorts", page: String(next), limit: String(PAGE_SIZE) });
        const res = await fetch(`/api/profile-tab?${params}`, { credentials: "include", signal: request.signal });
        if (!res.ok) throw new Error(String(res.status));
        const json = await res.json();
        const rows: FileType[] = Array.isArray(json.data) ? json.data : [];
        setFiles((prev) => {
          const seen = new Set(prev.map((f) => f.unique_id));
          return [...prev, ...rows.filter((f) => f.unique_id && !seen.has(f.unique_id))];
        });
        setPage(next);
        setHasMore(rows.length > 0 && json.pagination?.hasMore === true);
      } catch {
        if (request.signal.aborted) return;
        setFailed(true);
      }
      if (requestRef.current === request) setLoading(false);
    },
    [ownerId],
  );

  useEffect(() => {
    const timer = window.setTimeout(() => void load(1), SETTLE_MS);
    return () => {
      window.clearTimeout(timer);
      requestRef.current?.abort();
    };
  }, [load]);

  useEffect(() => {
    const el = moreRef.current;
    if (!el || loading || failed || !hasMore) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries[0].isIntersecting) void load(page + 1);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [loading, failed, hasMore, page, load]);

  if (failed && files.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
        Couldn't load these.
        <Button variant="outline" size="sm" onClick={() => void load(1)}>
          Try again
        </Button>
      </div>
    );
  }

  if (!loading && files.length === 0) {
    return <p className="flex flex-1 items-center justify-center text-sm text-muted-foreground">No reels yet.</p>;
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3 [scrollbar-width:thin]">
      <div className={GRID}>
        {files.map((file, index) => {
          const playing = file.unique_id === currentUniqueId;
          return (
            <Link
              key={file.unique_id}
              to={buildReelWatchPath(String(file.unique_id), ownerUsername)}
              // Opening a reel from here remounts the page; this keeps the panel where it was.
              state={{ reelPanel: "creator" }}
              aria-current={playing ? "true" : undefined}
              aria-label={file.file_title?.trim() || "Reel"}
              className="group relative block aspect-[9/16] overflow-hidden rounded-lg bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ImageLoad
                link={getThumbnailUrl(file)}
                imageID={`${file.unique_id}_creator_reel`}
                index={index}
                retry={noRetry}
                className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                quality={30}
                hasAdultTag={Boolean(file.is_adult)}
              />
              {playing ? (
                <span className="absolute inset-0 z-[3] flex items-center justify-center bg-black/55 text-xs font-semibold text-white">
                  Playing
                </span>
              ) : (
                <span className="absolute inset-x-0 bottom-0 z-[3] flex items-center gap-1 bg-gradient-to-t from-black/70 to-transparent px-1.5 pb-1.5 pt-5 text-xs font-medium tabular-nums text-white">
                  <Play className="size-3 fill-current" aria-hidden />
                  {formatNumber(Number(file.views ?? file.view_count ?? 0))}
                </span>
              )}
            </Link>
          );
        })}
        {loading && files.length === 0
          ? Array.from({ length: 9 }, (_, i) => (
              <div key={i} className="aspect-[9/16] animate-pulse rounded-lg bg-muted" />
            ))
          : null}
      </div>
      {files.length > 0 && hasMore ? (
        <div ref={moreRef} className="flex h-12 items-center justify-center text-muted-foreground">
          {failed ? (
            <Button variant="ghost" size="sm" onClick={() => void load(page + 1)}>
              Try again
            </Button>
          ) : (
            <Loader2 className="size-4 animate-spin" aria-hidden />
          )}
        </div>
      ) : null}
    </div>
  );
}
