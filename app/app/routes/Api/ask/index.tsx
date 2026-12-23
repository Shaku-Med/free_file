import { ASK_MESSAGES } from '~/lib/askMessages';
import { askJson, openAsk, readQuestion, relayAsk } from '~/lib/ask/relay.server';

// Newer uploads use 32 hex characters; older ones around 20 letters and digits.
const UNIQUE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

function parseBody(body: Record<string, unknown>) {
  const uniqueId = typeof body.uniqueId === 'string' ? body.uniqueId : '';
  const asked = readQuestion(body);
  return asked && UNIQUE_ID_RE.test(uniqueId) ? { uniqueId, ...asked } : null;
}

/** POST /api/ask: a signed-in viewer asks about a public video. GoUpload decides which videos qualify. */
export const action = async ({ request }: { request: Request }) => {
  try {
    const open = await openAsk(request, parseBody);
    if (open instanceof Response) return open;
    return await relayAsk(request, open, '/internal/ask', open.body);
  } catch (e) {
    console.error('ask action:', e);
    return askJson({ error: ASK_MESSAGES.unavailable }, 500);
  }
};

export const loader = () => askJson({ error: 'Method not allowed' }, 405);
