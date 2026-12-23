import db from '~/lib/Database/supabase';
import { embedSearchQuery } from '~/lib/Services/embedQuery.server';

interface SearchFilesParams {
  p_query: string;
  p_user_id: string | null;
  p_limit: number;
  p_file_type?: string | null;
  p_category?: string | null;
  p_sort_by?: string;
  p_cursor_score?: number | null;
  p_cursor_id?: string | null;
}

/** The site's search. It only ever returns public, finished, non-adult files. */
export async function searchFiles(params: SearchFilesParams) {
  // Semantic vector for the query (cached, ~10ms cold). Null when the
  // embed sidecar is down/unconfigured  search degrades to lexical-only.
  const embedding = await embedSearchQuery(params.p_query);
  if (embedding) {
    const withVector = await db.rpc('search_files', { ...params, p_query_embedding: embedding });
    // PGRST202 = the DB hasn't run search_files_v6.sql yet, so the
    // function doesn't know p_query_embedding. Retry lexical-only
    // search must keep working regardless of SQL deploy order.
    if (withVector.error?.code !== 'PGRST202') return withVector;
    console.warn('[search] search_files has no p_query_embedding yet (run search_files_v6.sql)  lexical-only fallback');
  }
  return db.rpc('search_files', params);
}
