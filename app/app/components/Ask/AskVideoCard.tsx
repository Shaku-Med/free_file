import type { AskVideo } from "~/lib/ask/types";
import WatchLink from "~/components/WatchLink";
import ImageLoad from "~/routes/Home/components/ImageLoad/ImageLoad";
import { formatTimeAgo } from "~/lib/formatTimeAgo";
import { fileWatchPath } from "~/lib/types";

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

function clock(seconds: number): string {
  const s = Math.floor(seconds);
  const pad = (n: number) => String(n).padStart(2, "0");
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

/** A video in an Ask answer: a large thumbnail with its title over the bottom. */
export default function AskVideoCard({ video, index }: { video: AskVideo; index: number }) {
  const views = video.views === 1 ? "1 view" : `${compact.format(video.views)} views`;
  const badge = video.kind === "short" ? "Short" : video.kind === "series" ? "Series" : video.duration >= 1 && video.kind === "video" ? clock(video.duration) : "";
  return (
    <WatchLink
      to={fileWatchPath({ is_reel: video.kind === "short", id: video.unique_id, unique_id: video.unique_id })}
      className="group relative block aspect-video overflow-hidden rounded-xl bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      <ImageLoad
        link={video.thumb}
        imageID={video.unique_id}
        index={index}
        retry={() => {}}
        quality={60}
        hasAdultTag={false}
        className="size-full object-cover transition-transform duration-300 ease-out group-hover:scale-[1.02] motion-reduce:transition-none"
      />
      <div aria-hidden className="absolute inset-x-0 bottom-0 z-[2] h-3/4 bg-gradient-to-t from-black/85 via-black/45 to-transparent" />
      {badge && (
        <span className="absolute right-2.5 top-2.5 z-[3] rounded-md bg-black/75 px-1.5 py-0.5 text-xs font-medium tabular-nums text-white">
          {badge}
        </span>
      )}
      <div className="absolute inset-x-0 bottom-0 z-[3] p-3.5 text-white sm:p-4">
        <h3 className="line-clamp-2 text-[15px] font-semibold leading-snug sm:text-base">{video.title || "Untitled"}</h3>
        <p className="mt-1 truncate text-[13px] text-white/80">
          {[video.channel, views, video.created_at && formatTimeAgo(video.created_at)].filter(Boolean).join(" · ")}
        </p>
      </div>
    </WatchLink>
  );
}
