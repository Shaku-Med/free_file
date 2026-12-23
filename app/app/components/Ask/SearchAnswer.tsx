import { useMemo } from "react";
import { BookOpen } from "lucide-react";
import type { AskSource, AskVideo } from "~/lib/ask/types";
import type { AskTurn } from "~/lib/ask/useAskChat";
import AskMarkdown from "./AskMarkdown";
import { CopyButton, Dots, LookupLine, QueueLine, useSmoothText } from "./AskParts";
import AskVideoCard from "./AskVideoCard";

type Piece = { text: string } | { videos: AskVideo[] };

const MARKER = /\[(\d{1,2})\]/g;
/** A line holding only numbers, like "[1] [4]". */
const MARKER_LINE = /^[\s\-*•]*(?:\[\d{1,2}\][\s,]*)+$/;
/** A number still being typed at the end. */
const HALF_MARKER = /\[\d{0,2}$/;

/**
 * Splits an answer into text and rows of cards. The model only ever gives
 * numbers from the list the site searched, so one that isn't on it, or a repeat,
 * shows nothing.
 */
export function splitAnswer(answer: string, found: AskVideo[]): Piece[] {
  const pieces: Piece[] = [];
  const used = new Set<number>();
  let text: string[] = [];
  const flush = () => {
    const joined = text.join("\n").trim();
    if (joined) pieces.push({ text: joined });
    text = [];
  };
  for (const line of answer.replace(HALF_MARKER, "").split(/\r?\n/)) {
    if (!MARKER_LINE.test(line)) {
      text.push(line.replace(/ ?\[\d{1,2}\](?!\()/g, ""));
      continue;
    }
    const videos: AskVideo[] = [];
    for (const [, digits] of line.matchAll(MARKER)) {
      const n = Number(digits);
      if (used.has(n) || !found[n - 1]) continue;
      used.add(n);
      videos.push(found[n - 1]);
    }
    if (!videos.length) continue;
    flush();
    pieces.push({ videos });
  }
  flush();
  return pieces;
}

/** The first pictured article the answer really talks about, so a loose match never illustrates it. */
function pictured(sources: AskSource[] | undefined, answer: string): AskSource | undefined {
  const text = answer.toLowerCase();
  return sources?.find((s) => s.image && text.includes(s.title.replace(/\s*\(.*\)$/, "").toLowerCase()));
}

function SourceFigure({ source }: { source: AskSource }) {
  return (
    <a
      href={source.url}
      target="_blank"
      rel="noopener noreferrer nofollow ugc"
      className="group mb-5 block w-full overflow-hidden rounded-xl bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:float-right sm:mb-4 sm:ml-7 sm:w-60"
    >
      <img
        src={source.image}
        alt=""
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        className="max-h-72 w-full object-cover object-top"
      />
      <span className="block px-3.5 py-2.5">
        <span className="block truncate text-sm font-medium text-foreground group-hover:underline">{source.title}</span>
        <span className="block text-xs text-muted-foreground">Wikipedia</span>
      </span>
    </a>
  );
}

/** One answer on the Ask search page: text, then the videos it points at. */
export default function SearchAnswer({ turn }: { turn: AskTurn }) {
  const shown = useSmoothText(turn.content, !!turn.live);
  const typing = !!turn.live || shown.length < turn.content.length;
  const found = turn.videos;
  const pieces = useMemo(() => splitAnswer(shown, found ?? []), [shown, found]);
  const lookup = turn.searching ?? turn.searched;
  const figure = pictured(turn.sources, shown);
  const links = turn.sources?.filter((s) => s !== figure) ?? [];

  if (!shown) {
    if (turn.queued) return <QueueLine seconds={turn.queued.seconds} at={turn.queued.at} />;
    return turn.searching ? <LookupLine query={turn.searching} active /> : <Dots />;
  }
  return (
    <div aria-live="polite" aria-busy={typing}>
      {lookup && <LookupLine query={lookup} active={!!turn.searching} />}
      {figure && <SourceFigure source={figure} />}
      <div className="space-y-6">
        {pieces.map((piece, i) =>
          "text" in piece ? (
            <AskMarkdown
              key={i}
              text={piece.text}
              streaming={typing && i === pieces.length - 1}
              className="space-y-3.5 text-base leading-7 [&_h2]:text-balance [&_h2]:text-2xl [&_h2]:font-bold [&_h2]:leading-tight sm:[&_h2]:text-[2rem] [&_h3]:pt-2 [&_h3]:text-xl [&_h3]:leading-snug"
            />
          ) : (
            <div key={i} className="clear-both grid gap-4 sm:grid-cols-2">
              {piece.videos.map((v, n) => (
                <AskVideoCard key={v.unique_id} video={v} index={n} />
              ))}
            </div>
          ),
        )}
      </div>
      {!typing && (
        <div className="clear-both mt-4 flex flex-wrap items-center gap-2">
          <CopyButton text={turn.content.replace(MARKER, "").trim()} />
          {links.map((s) => (
            <a
              key={s.url}
              href={s.url}
              target="_blank"
              rel="noopener noreferrer nofollow ugc"
              aria-label={`${s.title} on Wikipedia, opens in a new tab`}
              className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-muted/70 px-2.5 py-1 text-xs text-foreground/80 transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <BookOpen className="size-3 shrink-0" aria-hidden />
              <span className="truncate">{s.title}</span>
            </a>
          ))}
          {turn.note && <span className="text-xs text-muted-foreground">{turn.note}</span>}
        </div>
      )}
    </div>
  );
}
