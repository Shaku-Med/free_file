import { Link } from "react-router";
import { displayTag, type ClientSound } from "~/lib/music/sound";

/**
 * "How it sounds": the style StemsAPI heard in the track, read like a style
 * prompt. The first tag is the genre and opens a search for more of it.
 */
export default function SoundProfileCard({ sound }: { sound: ClientSound }) {
  const [genre, ...rest] = sound.tags;
  return (
    <section className="mt-4 border-t border-border/60 pt-4" aria-labelledby="sound-profile-heading">
      <h3 id="sound-profile-heading" className="text-lg font-bold text-foreground">
        How it sounds
      </h3>
      <p className="mt-0.5 text-sm text-muted-foreground">{sound.description}</p>
      <ul className="mt-3 flex flex-wrap gap-1.5">
        <li>
          <Link
            to={`/search/${encodeURIComponent(genre)}`}
            className="inline-flex items-center rounded-full bg-secondary px-3 py-1 text-xs font-medium text-secondary-foreground transition-colors duration-150 hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_8%)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {displayTag(genre)}
          </Link>
        </li>
        {rest.map((tag) => (
          <li
            key={tag}
            className="inline-flex items-center rounded-full bg-muted px-3 py-1 text-xs text-muted-foreground"
          >
            {displayTag(tag)}
          </li>
        ))}
      </ul>
    </section>
  );
}
