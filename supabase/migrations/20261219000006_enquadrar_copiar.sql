-- =============================================================================
-- Ímanes de Viagem — enquadramento das fotos no slideshow e cópia entre álbuns
--
-- Enquadramento: cada foto pode ter um formato (ecrã inteiro / foto inteira) e
-- um ponto de foco (o que fica visível quando a foto é cortada).
--
-- Cópia: a cópia de uma foto é uma nova linha de `media` que aponta para o
-- MESMO ficheiro no R2. Não gasta espaço: o espaço usado conta cada ficheiro
-- uma só vez. As Edge Functions só apagam um ficheiro do R2 quando já nenhuma
-- linha o usa.
-- =============================================================================

-- ------------------------------------------------------------- enquadramento
alter table public.media add column if not exists fit text
  check (fit is null or fit in ('cover', 'contain'));          -- null = automático
alter table public.media add column if not exists focus_x real
  check (focus_x is null or focus_x between 0 and 100);         -- % horizontal
alter table public.media add column if not exists focus_y real
  check (focus_y is null or focus_y between 0 and 100);         -- % vertical

-- Guarda o enquadramento de uma foto. Quem a carregou (sendo membro) ou o owner.
create or replace function public.set_media_framing(
  p_media_id uuid, p_fit text, p_focus_x real, p_focus_y real)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_album uuid;
  v_uploader uuid;
begin
  select album_id, uploaded_by into v_album, v_uploader
  from public.media where id = p_media_id;
  if not found then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if not (public.is_album_owner(v_album)
          or (v_uploader = auth.uid() and public.is_album_member(v_album))) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  update public.media
  set fit = p_fit,
      focus_x = least(100, greatest(0, p_focus_x)),
      focus_y = least(100, greatest(0, p_focus_y))
  where id = p_media_id;
end;
$$;

-- ------------------------------------------------------------- cópia
-- O mesmo ficheiro pode agora estar em vários álbuns.
alter table public.media drop constraint if exists media_object_key_key;
create index if not exists media_object_key_idx on public.media (object_key);

-- Espaço usado: cada ficheiro conta uma só vez (cópias não gastam espaço).
create or replace function public.storage_usage()
returns bigint
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when public.is_any_owner() then (
      select coalesce(sum(size_bytes), 0)::bigint
      from (select distinct on (object_key) size_bytes from public.media order by object_key) f
    )
  end;
$$;

create or replace function public.reserve_media(
  p_album_id    uuid,
  p_user_id     uuid,
  p_kind        text,
  p_mime        text,
  p_ext         text,
  p_thumb_ext   text,
  p_size_bytes  bigint,
  p_width       int,
  p_height      int,
  p_duration_s  numeric,
  p_taken_at    timestamptz,
  p_block_bytes bigint
)
returns public.media
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id   uuid := gen_random_uuid();
  v_used bigint;
  v_row  public.media;
begin
  perform pg_advisory_xact_lock(hashtext('imanes_media_quota'));

  select coalesce(sum(size_bytes), 0) into v_used
  from (select distinct on (object_key) size_bytes from public.media order by object_key) f;
  if v_used + p_size_bytes > p_block_bytes then
    raise exception 'quota_exceeded' using errcode = 'P0001';
  end if;

  insert into public.media (
    id, album_id, uploaded_by, kind, status, object_key, thumb_key, mime,
    size_bytes, width, height, duration_s, taken_at)
  values (
    v_id, p_album_id, p_user_id, p_kind, 'pending',
    p_album_id || '/' || v_id || '.' || p_ext,
    case when p_thumb_ext is not null then p_album_id || '/' || v_id || '_t.' || p_thumb_ext end,
    p_mime, p_size_bytes, p_width, p_height, p_duration_s, p_taken_at)
  returning * into v_row;

  return v_row;
end;
$$;

-- Copia fotos/vídeos para outro álbum. É preciso ser membro do álbum de destino
-- e dos álbuns de origem. Não copia o que já lá estiver. Devolve quantas copiou.
create or replace function public.copy_media(p_media_ids uuid[], p_target_album uuid)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count int;
begin
  if not public.is_album_member(p_target_album) then
    raise exception 'not_a_member' using errcode = '42501';
  end if;

  insert into public.media (
    album_id, uploaded_by, kind, status, object_key, thumb_key, mime, size_bytes,
    width, height, duration_s, taken_at, fit, focus_x, focus_y)
  select p_target_album, auth.uid(), m.kind, 'ready', m.object_key, m.thumb_key, m.mime, m.size_bytes,
         m.width, m.height, m.duration_s, m.taken_at, m.fit, m.focus_x, m.focus_y
  from public.media m
  where m.id = any (p_media_ids)
    and m.status = 'ready'
    and m.album_id <> p_target_album
    and public.is_album_member(m.album_id)
    and not exists (select 1 from public.media t
                    where t.album_id = p_target_album and t.object_key = m.object_key);
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- Duplica um álbum inteiro (nome, datas, local, fotos e capa). Quem duplica
-- fica owner do novo álbum. Devolve o id do novo álbum.
create or replace function public.duplicate_album(p_album_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_src public.albums;
  v_new uuid;
  v_cover_key text;
begin
  if auth.uid() is null or not public.is_album_member(p_album_id) then
    raise exception 'not_a_member' using errcode = '42501';
  end if;
  select * into v_src from public.albums where id = p_album_id;

  insert into public.albums (name, location, start_date, end_date, latitude, longitude, created_by)
  values (left(v_src.name || ' (cópia)', 120), v_src.location, v_src.start_date, v_src.end_date,
          v_src.latitude, v_src.longitude, auth.uid())
  returning id into v_new;   -- o trigger torna quem duplica owner

  insert into public.media (
    album_id, uploaded_by, kind, status, object_key, thumb_key, mime, size_bytes,
    width, height, duration_s, taken_at, fit, focus_x, focus_y, sort_index)
  select v_new, auth.uid(), m.kind, 'ready', m.object_key, m.thumb_key, m.mime, m.size_bytes,
         m.width, m.height, m.duration_s, m.taken_at, m.fit, m.focus_x, m.focus_y, m.sort_index
  from public.media m
  where m.album_id = p_album_id and m.status = 'ready';

  update public.albums set custom_order = v_src.custom_order where id = v_new;

  select object_key into v_cover_key from public.media where id = v_src.cover_media_id;
  if v_cover_key is not null then
    update public.albums
    set cover_media_id = (select id from public.media
                          where album_id = v_new and object_key = v_cover_key limit 1)
    where id = v_new;
  end if;

  return v_new;
end;
$$;

grant execute on function public.set_media_framing(uuid, text, real, real) to authenticated;
grant execute on function public.copy_media(uuid[], uuid) to authenticated;
grant execute on function public.duplicate_album(uuid) to authenticated;

-- ------------------------------------------------------------- vista pública
-- Inclui o enquadramento de cada foto.
create or replace function public.get_public_album(p_slug text)
returns json
language sql
stable
security definer
set search_path = ''
as $$
  select json_build_object(
    'id',         a.id,
    'name',       a.name,
    'location',   a.location,
    'start_date', a.start_date,
    'end_date',   a.end_date,
    'cover', (
      select json_build_object(
        'object_key', c.object_key, 'thumb_key', c.thumb_key,
        'width', c.width, 'height', c.height)
      from public.media c
      where c.id = a.cover_media_id and c.status = 'ready'
    ),
    'media', coalesce((
      select json_agg(json_build_object(
          'id', m.id, 'kind', m.kind, 'mime', m.mime,
          'object_key', m.object_key, 'thumb_key', m.thumb_key,
          'width', m.width, 'height', m.height,
          'duration_s', m.duration_s, 'taken_at', m.taken_at,
          'fit', m.fit, 'focus_x', m.focus_x, 'focus_y', m.focus_y)
        order by
          case when a.custom_order then m.sort_index end nulls last,
          m.taken_at nulls last,
          m.created_at)
      from public.media m
      where m.album_id = a.id and m.status = 'ready'
    ), '[]'::json)
  )
  from public.albums a
  where p_slug ~ '^[A-Za-z0-9]{16}$'
    and a.slug = p_slug;
$$;
