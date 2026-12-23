import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, type MetaFunction } from "react-router";
import { motion } from "framer-motion";
import { Plus } from "lucide-react";
import { Chip } from "~/components/FeedChipBar";
import { Composer, Dots, WaitLine } from "~/components/Ask/AskParts";
import SearchAnswer, { splitAnswer } from "~/components/Ask/SearchAnswer";
import { Button } from "~/components/ui/button";
import { MAX_SHOWN } from "~/lib/ask/types";
import { useAskChat, type AskTurn } from "~/lib/ask/useAskChat";
import { useFileContext } from "~/lib/Context/Context";
import { useAuthHrefs } from "~/lib/loginRedirect";
import { buildPageMeta } from "~/lib/seo";
import { cn } from "~/lib/utils";

export const meta: MetaFunction = () =>
  buildPageMeta({
    title: "Ask Memories",
    description: "Ask a question and get an answer with the videos on Memories that fit it.",
    canonicalPath: "/ask",
  });

const IDEAS = ["Songs I can dance to", "Something calm before bed", "Kung fu movies", "Funny shorts to cheer me up"];

/** Space under the newest follow up, so it can reach the top before its answer is long. */
const ROOM = "min-h-[calc(100dvh-20rem)]";

/** The videos the last two answers showed, newest first, so a follow up is about the same ones. */
function onScreen(turns: AskTurn[]): string[] {
  const answers = turns.map((t) => splitAnswer(t.content, t.videos ?? []).flatMap((p) => ("videos" in p ? p.videos : [])));
  const latest = answers.filter((videos) => videos.length > 0).slice(-2).reverse();
  return [...new Set(latest.flat().map((v) => v.unique_id))].slice(0, MAX_SHOWN);
}

/** The question a link from the search page carries over, if any. */
function carried(state: unknown): string {
  const ask = state && typeof state === "object" ? (state as { ask?: unknown }).ask : null;
  return typeof ask === "string" ? ask : "";
}

export default function AskPage() {
  const { userId } = useFileContext();
  // Keyed by account, so switching accounts never shows someone else's chat.
  return <AskSearch key={userId || "guest"} userId={userId || ""} />;
}

function AskSearch({ userId }: { userId: string }) {
  const location = useLocation();
  const navigate = useNavigate();
  const { loginHref } = useAuthHrefs();
  const handed = carried(location.state);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const { turns, pending, error, retryIn, send, stop, reset } = useAskChat({
    path: "/api/ask/search",
    keep: userId ? `search:${userId}` : undefined,
    fresh: !!handed,
    extra: (prev) => {
      const last = prev.filter((t) => t.role === "user").pop();
      return last ? { previous: last.content, shown: onScreen(prev) } : {};
    },
    onUnanswered: (question) => setDraft(question),
  });
  const lastQuestion = turns.filter((t) => t.role === "user").pop();
  const started = turns.length > 0;
  const waiting = retryIn !== null || (pending && turns[turns.length - 1]?.role === "user");

  // Bring each new question to the top, with its answer growing underneath.
  const lastId = lastQuestion?.id;
  const shownId = useRef(lastId);
  useEffect(() => {
    if (!lastId || shownId.current === lastId) return;
    shownId.current = lastId;
    document.getElementById(`ask-${lastId}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [lastId]);

  function ask(text: string) {
    if (send(text) !== null) setDraft("");
  }

  // The search page hands its words over in history state, never in the link,
  // so nobody can send a link that asks in someone else's name.
  const taken = useRef(false);
  useEffect(() => {
    if (!handed || taken.current) return;
    taken.current = true;
    navigate(location.pathname, { replace: true, state: null });
    if (userId) ask(handed);
    else setDraft(handed);
  }, [handed]);

  function newSearch() {
    reset();
    setDraft("");
    // The box moves back to the middle of the page, so wait for the new one.
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  const composer = (
    <Composer
      value={draft}
      onChange={setDraft}
      onSubmit={() => (pending ? stop() : ask(draft))}
      pending={pending}
      placeholder={started ? "Ask a follow up" : "Ask for something to watch, or anything else"}
      inputRef={inputRef}
      className="rounded-[1.75rem] bg-popover py-2.5 pl-5 pr-2.5 shadow-lg dark:bg-popover"
    />
  );
  const problem = error && (
    <p role="alert" className="px-5 pb-2 text-sm text-destructive">
      {error}
    </p>
  );

  // --ask-drop undoes the padding under every page, which sticky counts, so the
  // floating box rests a rem above the edge or the mobile tab bar.
  return (
    <div className="mx-auto mb-[var(--ask-drop)] flex min-h-[calc(100dvh-var(--app-top-nav-h,3.5rem)-6rem-var(--ask-drop))] w-full max-w-4xl flex-col [--ask-drop:min(0px,calc(var(--app-bottom-nav-h,0px)-4rem))]">
      <div className="flex gap-3 py-3">
        <Chip active onClick={() => inputRef.current?.focus()}>
          Ask
        </Chip>
        <Chip
          active={false}
          onClick={() => navigate(lastQuestion ? `/search/${encodeURIComponent(lastQuestion.content.slice(0, 200))}` : "/search")}
        >
          All
        </Chip>
      </div>

      {!started ? (
        <div className="flex flex-1 flex-col justify-center pb-16">
          <h1 className="text-balance text-center text-3xl font-bold tracking-tight text-foreground sm:text-4xl">
            What do you feel like watching?
          </h1>
          <p className="mx-auto mt-3 max-w-md text-balance text-center text-[15px] leading-relaxed text-muted-foreground">
            Say it in your own words. Answers use the videos on Memories, with facts from Wikipedia.
          </p>
          <div className="mx-auto mt-8 w-full max-w-2xl">
            {userId ? (
              <>
                {problem}
                {composer}
                <div className="mt-5 flex flex-wrap justify-center gap-2.5">
                  {IDEAS.map((idea) => (
                    <Chip key={idea} active={false} onClick={() => ask(idea)}>
                      {idea}
                    </Chip>
                  ))}
                </div>
              </>
            ) : (
              <div className="flex justify-center">
                <Button asChild size="lg" className="rounded-full px-7">
                  <Link to={loginHref}>Sign in to ask</Link>
                </Button>
              </div>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-1 flex-col gap-8 pb-12 pt-4">
            {turns.map((t, i) =>
              t.role === "user" ? (
                <motion.div
                  key={t.id}
                  id={`ask-${t.id}`}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.25, ease: [0.2, 0, 0, 1] }}
                  className="max-w-[85%] scroll-mt-[calc(var(--app-top-nav-h,3.5rem)+1rem)] self-end whitespace-pre-wrap break-words rounded-3xl rounded-br-lg bg-muted px-5 py-3 text-base text-foreground"
                >
                  {t.content}
                </motion.div>
              ) : (
                <div key={t.id} className={cn("flex flex-col gap-6", i > 1 && i === turns.length - 1 && ROOM)}>
                  <SearchAnswer turn={t} />
                  {!pending && i === turns.length - 1 && (
                    <p className="text-xs text-muted-foreground">Answers can be wrong. Chats are kept for 30 minutes.</p>
                  )}
                </div>
              ),
            )}
            {waiting && (
              <div className={cn(turns.length > 1 && ROOM)}>
                {retryIn !== null ? (
                  <WaitLine text={`Lots of people are asking right now. Asking again in ${retryIn}s`} />
                ) : (
                  <Dots />
                )}
              </div>
            )}
          </div>
          <div className="sticky bottom-[var(--ask-drop)] z-30 mx-auto w-full max-w-2xl">
            {problem}
            <div className="mb-2.5 flex justify-center">
              <Button variant="outline" size="sm" onClick={newSearch} className="rounded-full bg-popover shadow-sm dark:bg-popover">
                <Plus className="size-4" aria-hidden />
                New search
              </Button>
            </div>
            {composer}
          </div>
        </>
      )}
    </div>
  );
}
