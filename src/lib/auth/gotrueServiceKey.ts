/**
 * The key for GoTrue's admin API. A dev server whose GoTrue is the dev stack's own (not the one production uses) sets
 * GOTRUE_SERVICE_ROLE_KEY for it and keeps SUPABASE_SERVICE_ROLE_KEY for storage on the shared stack. Every other server
 * (production) has the one key for both and sets only SUPABASE_SERVICE_ROLE_KEY: nothing changes there.
 */
export function gotrueServiceKey(env: Record<string, string | undefined> = process.env): string {
  const key = env.GOTRUE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set (GOTRUE_SERVICE_ROLE_KEY takes precedence for GoTrue)');
  return key;
}
