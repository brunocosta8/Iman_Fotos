// POST { media_id } → apaga da BD e, se nenhum outro álbum usar o mesmo
// ficheiro (fotos copiadas), apaga também do R2. Só quem carregou ou o owner.
// POST { ping: true } → confirma que esta versão já sabe lidar com cópias.
import { handler, HttpError, readJson, requireUuid } from '../_shared/http.ts';
import { admin, getRole, keysStillUsed, requireUser } from '../_shared/supabase.ts';
import { deleteObjects } from '../_shared/r2.ts';

Deno.serve(handler(async (req) => {
  const user = await requireUser(req);
  const body = await readJson(req);
  if (body.ping === true) return { ok: true, shared_files: true };
  const mediaId = requireUuid(body.media_id);

  const { data: m, error } = await admin
    .from('media')
    .select('id, album_id, uploaded_by, object_key, thumb_key')
    .eq('id', mediaId)
    .maybeSingle();
  if (error) throw error;
  if (!m) throw new HttpError(404, 'not_found');

  const role = await getRole(m.album_id, user.id);
  const allowed = role === 'owner' || (role !== null && m.uploaded_by === user.id);
  if (!allowed) throw new HttpError(403, 'forbidden');

  const shared = (await keysStillUsed([m.object_key], { mediaId: m.id })).has(m.object_key);
  if (!shared) await deleteObjects([m.object_key, m.thumb_key]);

  const { error: delErr } = await admin.from('media').delete().eq('id', m.id);
  if (delErr) throw delErr;

  return { ok: true, file_kept_for_other_albums: shared };
}));
