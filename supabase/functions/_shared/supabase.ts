// Cliente Supabase com service_role (ignora RLS — usar só depois de validar).
import { createClient, type User } from 'npm:@supabase/supabase-js@2';
import { HttpError } from './http.ts';

export const admin = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  { auth: { persistSession: false, autoRefreshToken: false } },
);

/** Valida o JWT do utilizador (header Authorization) e devolve o utilizador. */
export async function requireUser(req: Request): Promise<User> {
  const token = req.headers.get('Authorization')?.replace(/^Bearer\s+/i, '');
  if (!token) throw new HttpError(401, 'not_authenticated');
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data.user) throw new HttpError(401, 'not_authenticated');
  return data.user;
}

/** Papel do utilizador no álbum ('owner' | 'editor') ou null se não for membro. */
export async function getRole(albumId: string, userId: string): Promise<string | null> {
  const { data, error } = await admin
    .from('album_members')
    .select('role')
    .eq('album_id', albumId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw error;
  return data?.role ?? null;
}

/**
 * Dos ficheiros indicados (object_key), quais ainda são usados por outras
 * linhas de media (fotos copiadas para outros álbuns partilham o ficheiro).
 * `exclude` diz que linhas ignorar: as que vão ser apagadas.
 */
export async function keysStillUsed(
  keys: string[],
  exclude: { mediaId?: string; albumId?: string },
): Promise<Set<string>> {
  const used = new Set<string>();
  for (let i = 0; i < keys.length; i += 100) {
    let q = admin.from('media').select('object_key').in('object_key', keys.slice(i, i + 100));
    if (exclude.mediaId) q = q.neq('id', exclude.mediaId);
    if (exclude.albumId) q = q.neq('album_id', exclude.albumId);
    const { data, error } = await q;
    if (error) throw error;
    for (const r of data ?? []) used.add(r.object_key);
  }
  return used;
}
