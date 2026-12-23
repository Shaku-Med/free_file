import { ASK_MESSAGES } from '~/lib/askMessages';
import { findVideos } from '~/lib/ask/findVideos.server';
import { askJson, cleanText, openAsk, readQuestion, relayAsk } from '~/lib/ask/relay.server';
import { rateLimiter } from '~/routes/Auth/fun/rateLimit.server';

const MAX_QUESTION = 500;
// GoUpload stops an account at 25 answers a day, but the search runs before it
// is asked. Above that, so waiting in line and trying again still fits.
const SEARCHES_PER_DAY = 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}/;

function parseBody(body: Record<string, unknown>) {
  const asked = readQuestion(body);
  if (!asked) return null;
  // Only ever used as words to search for, and only in a running chat: a first
  // answer is shared with everyone asking the same, so nothing else may steer it.
  const previous = asked.conversationId ? cleanText(body.previous, MAX_QUESTION) : null;
  return { ...asked, previous: previous ?? undefined };
}

/**
 * POST /api/ask/search: a signed-in viewer asks the Ask search page. The search
 * runs here and the model gets the titles as text, by number. It never touches
 * the database, and the cards come from this search, not from the model.
 */
export const action = async ({ request }: { request: Request }) => {
  try {
    const open = await openAsk(request, parseBody);
    if (open instanceof Response) return open;
    const { question, conversationId, previous } = open.body;
    const day = await rateLimiter.checkLimit(open.userId, 'ask-search-day', SEARCHES_PER_DAY, DAY_MS, 0);
    if (!day.allowed) return askJson({ error: ASK_MESSAGES.dailyCap }, 429);
    const found = await findVideos(question, previous);
    const results = found.map(({ card, description, said, at }) => ({
      id: card.unique_id,
      title: card.title,
      channel: card.channel,
      kind: card.kind,
      length: card.duration,
      views: card.views,
      posted: DATE_RE.exec(card.created_at)?.[0] ?? '',
      description,
      // Left out when there are none, which an older GoUpload accepts too.
      ...(said ? { said, at } : {}),
    }));
    return await relayAsk(request, open, '/internal/ask/search', { question, conversationId, results }, [
      { t: 'v', videos: found.map((f) => f.card) },
    ]);
  } catch (e) {
    console.error('ask search action:', e);
    return askJson({ error: ASK_MESSAGES.unavailable }, 500);
  }
};

export const loader = () => askJson({ error: 'Method not allowed' }, 405);
