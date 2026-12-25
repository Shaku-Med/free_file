import { ASK_MESSAGES } from '~/lib/askMessages';
import { findVideos, planSearches, UNIQUE_ID_RE } from '~/lib/ask/findVideos.server';
import { askJson, cleanText, openAsk, readQuestion, relayAsk } from '~/lib/ask/relay.server';
import { MAX_SHOWN } from '~/lib/ask/types';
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
  // Only used in a running chat: a first answer is shared with everyone asking
  // the same, so nothing else may steer it. previous is words to search for and
  // shown is looked up again under the search's own rules.
  if (!asked.conversationId) return { ...asked, previous: undefined, shown: [] };
  const shown = Array.isArray(body.shown) ? body.shown.slice(0, MAX_SHOWN) : [];
  return {
    ...asked,
    previous: cleanText(body.previous, MAX_QUESTION) ?? undefined,
    shown: shown.filter((id): id is string => typeof id === 'string' && UNIQUE_ID_RE.test(id)),
  };
}

/**
 * POST /api/ask/search: a signed-in viewer asks the Ask search page. The model
 * says what words to search for, the search runs here, and the model gets the
 * titles as text, by number. It never touches the database, and the cards come
 * from this search, not from the model.
 */
export const action = async ({ request }: { request: Request }) => {
  try {
    const open = await openAsk(request, parseBody);
    if (open instanceof Response) return open;
    const { question, conversationId, previous, shown } = open.body;
    const day = await rateLimiter.checkLimit(open.userId, 'ask-search-day', SEARCHES_PER_DAY, DAY_MS, 0);
    if (!day.allowed) return askJson({ error: ASK_MESSAGES.dailyCap }, 429);
    const plan = await planSearches(open.userId, question, conversationId);
    const found = await findVideos(question, previous, shown, plan);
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
    return await relayAsk(request, open, '/internal/ask/search', {
      question,
      conversationId,
      results,
      // Only when there is a plan, so a GoUpload without that step never sees it.
      ...(plan?.length ? { searched: plan } : {}),
    }, [
      { t: 'v', videos: found.map((f) => f.card) },
    ]);
  } catch (e) {
    console.error('ask search action:', e);
    return askJson({ error: ASK_MESSAGES.unavailable }, 500);
  }
};

export const loader = () => askJson({ error: 'Method not allowed' }, 405);
