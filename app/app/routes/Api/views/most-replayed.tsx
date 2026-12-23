import db from '~/lib/Database/supabase';
import { isValidUUID } from '~/lib/Security/inputValidation';
import { isAuthenticated } from '~/lib/Security/Password';
import { assertSafeRequest } from '~/lib/Security/requestGuard.server';
import { canAccessFile, type FileData } from '~/routes/Api/fun/accessControl';
import { checkPlaybackHeatReadRateLimit } from '~/routes/Api/fun/personalizationRateLimit';

const toJson = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });

/**
 * GET /api/views/most-replayed?fileId=<uuid>
 * The replay curve for a file the caller may watch. `curve` is null until enough
 * people have watched; that rule lives in get_most_replayed().
 */
export const loader = async ({ request }: { request: Request }) => {
  try {
    const blocked = assertSafeRequest(request, { apiFetchOnly: true });
    if (blocked) return blocked;
    if (!db) return toJson({ error: 'Unavailable' }, 503);

    const user = await isAuthenticated(request, ['id']);
    if (!user?.id) return toJson({ error: 'Unauthorized' }, 401);

    const limit = await checkPlaybackHeatReadRateLimit(user.id);
    if (!limit.allowed) return toJson({ error: limit.error ?? 'Rate limited' }, 429);

    const fileId = new URL(request.url).searchParams.get('fileId')?.trim();
    if (!fileId || !isValidUUID(fileId)) return toJson({ error: 'Invalid fileId' }, 400);

    const { data: file, error: fileError } = await db
      .from('files')
      .select('id, is_adult, is_public, visibility, owner_id, upload_status')
      .eq('id', fileId)
      .maybeSingle();
    if (fileError || !file || !(await canAccessFile(request, file as FileData))) {
      return toJson({ error: 'File not found' }, 404);
    }

    const { data, error } = await db.rpc('get_most_replayed', { p_file_id: fileId }).maybeSingle();
    if (error) {
      console.error('get_most_replayed error:', error.message);
      return toJson({ error: 'Unavailable' }, 503);
    }

    const row = data as { curve: number[]; peak: number | null } | null;
    return toJson({ curve: row?.curve ?? null, peak: row?.peak ?? null }, 200, {
      'Cache-Control': 'private, max-age=300',
    });
  } catch (e) {
    console.error('most-replayed loader:', e);
    return toJson({ error: 'Internal server error' }, 500);
  }
};
