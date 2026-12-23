import { ASK_MESSAGES } from '~/lib/askMessages';
import { findVideos } from '~/lib/ask/findVideos.server';
import { askJson, cleanText, openAsk, readQuestion, relayAsk } from '~/lib/ask/relay.server';

const MAX_QUESTION = 500;
const DATE_RE = /^\d{4}-\d{2}-\d{2}/;

function parseBody(body: Record<string, unknown>) {
  const asked = readQuestion(body);
  // Only ever used as words to search for, so a made up one gets nothing extra.
  return asked && { ...asked, previous: cleanText(body.previous, MAX_QUESTION) ?? undefined };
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
    const found = await findVideos(question, previous);
    const results = found.map(({ card, description }) => ({
      id: card.unique_id,
      title: card.title,
      channel: card.channel,
      kind: card.kind,
      length: card.duration,
      views: card.views,
      posted: DATE_RE.exec(card.created_at)?.[0] ?? '',
      description,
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
