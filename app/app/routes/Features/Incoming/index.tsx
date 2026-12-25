import React from "react";
import type { MetaFunction } from "react-router";
import { buildPageMeta } from "~/lib/seo";

export const meta: MetaFunction = () =>
  buildPageMeta({
    title: "Roadmap | Memories",
    description:
      "What's done and what we're working on next at Memories.",
    canonicalPath: "/features/incoming",
  });

type Status = "shipped" | "building" | "next" | "later";

interface Feature {
  title: string;
  description: string;
  status: Status;
}

const features: Feature[] = [
  // Shipped
  {
    title: "Ask",
    description:
      "Say what you feel like watching, or ask a question. It looks at titles and at what is said in the videos, and you can ask about the one you're watching too.",
    status: "shipped",
  },
  {
    title: "Key moments and most replayed",
    description:
      "Longer videos get a few moments to jump to, picked by AI, and the seek bar shows the parts people rewind to. Older videos are getting theirs bit by bit. Owners can write their own sections or turn key moments off.",
    status: "shipped",
  },
  {
    title: "Captions that write themselves",
    description:
      "New uploads are captioned from what's said or sung, timed word by word. Fix them in the editor, upload a .vtt, or type your own and drag the text where it looks best.",
    status: "shipped",
  },
  {
    title: "A feed that learns",
    description:
      "Home, reels and related videos follow what you watch and like. The tags at the top of Home are picked for you.",
    status: "shipped",
  },
  {
    title: "Music recognition",
    description:
      "Songs in a video get a title, artist, cover art and genre on the watch page. Every track has a page with the videos that use it.",
    status: "shipped",
  },
  {
    title: "8D sound and stage lights",
    description:
      "Send the sound around your head with headphones on, and let lights move to the music around the player or the whole page.",
    status: "shipped",
  },
  {
    title: "Ambient mode",
    description:
      "The colors of the playing frame glow behind the player.",
    status: "shipped",
  },
  {
    title: "Posts",
    description:
      "Photos have a page of their own, away from the videos.",
    status: "shipped",
  },
  {
    title: "Windows app",
    description:
      "Memories in its own window on your PC. On a phone, add it to your home screen.",
    status: "shipped",
  },
  {
    title: "Passkeys",
    description:
      "Sign in with your fingerprint, face or PIN instead of a password.",
    status: "shipped",
  },
  {
    title: "Series and episodes",
    description:
      "Group videos, name episodes and get the next one lined up. Owners can mark intros so viewers can skip them.",
    status: "shipped",
  },
  {
    title: "Watch progress",
    description:
      "Come back weeks later and pick up where you stopped.",
    status: "shipped",
  },
  {
    title: "Mini player",
    description:
      "Keep watching while you browse. Drag it where you want.",
    status: "shipped",
  },
  {
    title: "Stable volume and sleep timer",
    description:
      "Loud and quiet clips play at the same level, and playback can stop by itself when you fall asleep.",
    status: "shipped",
  },
  {
    title: "Comments and notifications",
    description:
      "Replies, likes, mentions and owner moderation, with a notification when someone answers you. A busy video sends one that counts up, not one per person.",
    status: "shipped",
  },
  {
    title: "New upload alerts",
    description:
      "Hear about it when a creator you follow posts. The bell beside Subscribed turns it off for one creator.",
    status: "shipped",
  },
  {
    title: "Adult content checks",
    description:
      "Uploads are checked before they go public. Adult videos stay out of feeds and search, and their owner picks unlisted or private.",
    status: "shipped",
  },

  // Building
  {
    title: "Creator analytics",
    description:
      "Views and top posts are in Studio today. Who is watching and how your followers grow come next.",
    status: "building",
  },
  {
    title: "UI polish",
    description:
      "Fewer rough edges, on phones most of all.",
    status: "building",
  },

  // Next
  {
    title: "Caption translation",
    description:
      "Read any video's captions in your own language.",
    status: "next",
  },
  {
    title: "Web answers in Ask",
    description:
      "Ask already checks Wikipedia. Next it can look things up on the wider web.",
    status: "next",
  },
  {
    title: "Tags and summaries",
    description:
      "Suggested tags and a short summary for each upload.",
    status: "next",
  },
  {
    title: "Delete your account yourself",
    description:
      "A button in Settings that removes your account and everything in it.",
    status: "next",
  },
  {
    title: "Watch parties",
    description:
      "Invite friends and watch in sync. Play, pause and seek together.",
    status: "next",
  },
  {
    title: "Content origin detection",
    description:
      "Find where a video first appeared, credit the creator and flag copies.",
    status: "next",
  },

  // Later
  {
    title: "Live streaming",
    description:
      "Go live to your followers, with captions as you speak.",
    status: "later",
  },
  {
    title: "Chat",
    description:
      "Talk during streams, and private messages between two people.",
    status: "later",
  },
  {
    title: "Editing together",
    description:
      "Work on captions, descriptions and series with someone else at the same time.",
    status: "later",
  },
];

const SECTIONS: { status: Status; heading: string; note: string }[] = [
  {
    status: "shipped",
    heading: "Already live",
    note: "Stuff you can use today.",
  },
  {
    status: "building",
    heading: "Working on it",
    note: "Started, not done.",
  },
  {
    status: "next",
    heading: "Up next",
    note: "Picking these up after the current batch.",
  },
  {
    status: "later",
    heading: "Later",
    note: "On the list, not started yet.",
  },
];

function StatusDot({ status }: { status: Status }) {
  if (status === "shipped") {
    return <span aria-hidden className="mt-[0.55rem] size-2 shrink-0 rounded-full bg-primary" />;
  }
  if (status === "building") {
    return (
      <span
        aria-hidden
        className="mt-[0.55rem] size-2 shrink-0 rounded-full border border-primary bg-transparent"
      />
    );
  }
  if (status === "next") {
    return (
      <span
        aria-hidden
        className="mt-[0.55rem] size-2 shrink-0 rounded-full border border-dashed border-muted-foreground/60 bg-transparent"
      />
    );
  }
  return <span aria-hidden className="mt-[0.55rem] size-2 shrink-0 rounded-full bg-muted-foreground/30" />;
}

const Index = () => {
  const sections = SECTIONS.map((section) => ({
    ...section,
    items: features.filter((f) => f.status === section.status),
  }));

  return (
    <section className="min-h-[80vh] w-full ">
      <div className="mx-auto flex max-w-2xl flex-col gap-14">
        <header className="space-y-3">
          <p className="text-sm text-muted-foreground">Roadmap</p>
          <h1 className="text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
            What's done, what's next.
          </h1>
          <p className="text-base leading-relaxed text-muted-foreground">
            A snapshot of where Memories is at. We try to keep this honest: the
            stuff up top actually works, the middle stuff is in flight, and the
            rest is what we're picking up next or later.
          </p>
        </header>

        {sections.map((section) => (
          <div key={section.status} className="space-y-5">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-foreground">
                {section.heading}
              </h2>
              <p className="text-sm text-muted-foreground">{section.note}</p>
            </div>
            <ul className="divide-y divide-border border-y border-border">
              {section.items.map((feature) => (
                <li
                  key={feature.title}
                  className="flex items-start gap-3 py-4 sm:gap-4 sm:py-5"
                >
                  <StatusDot status={feature.status} />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-foreground sm:text-base">
                      {feature.title}
                    </p>
                    <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
                      {feature.description}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ))}

        <p className="text-sm leading-relaxed text-muted-foreground">
          If there's something you want and you don't see it here, leave a
          comment on any video. We actually read them.
        </p>
      </div>
    </section>
  );
};

export default Index;
