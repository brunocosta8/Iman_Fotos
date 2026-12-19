// Visualizador estilo "Stories" (Instagram):
//  - barrinhas de progresso no topo; avança sozinho (fotos 5 s, vídeos até ao fim)
//  - tocar à direita avança, à esquerda recua; manter o dedo pausa
//  - deslizar para baixo (ou o botão "voltar" do telemóvel) fecha
//  - fundo com a própria foto desfocada, sem barras pretas
import { mediaUrl } from '../config.js';
import { h, icon } from '../lib/dom.js';
import { SLIDESHOW_PHOTO_MS } from '../lib/limits.js';

const MAX_SEGMENTS = 40; // acima disto mostra uma só barra com o progresso total
const HOLD_MS = 220;

const dateFmt = new Intl.DateTimeFormat('pt-PT', { day: 'numeric', month: 'long', year: 'numeric' });

/**
 * @param {object[]} items linhas de media (kind, object_key, thumb_key, taken_at…)
 * @param {number} start
 * @param {{ autoplay?: boolean, title?: string, actions?: (item, api) => {label, icon?, danger?, onClick}[] }} opts
 *   autoplay: aberto pelo botão "Slideshow" → tenta ecrã inteiro
 */
export function openSlideshow(items, start = 0, { autoplay = false, title = '', actions = null } = {}) {
  if (!items.length) return null;

  let index = start;
  let paused = false;
  let closed = false;
  let muted = false;
  let elapsed = 0;
  let lastTs = 0;
  let photoReady = false;
  let rafId = 0;
  let wakeLock = null;

  // ------------------------------------------------------------ elementos
  const bg = h('img', { class: 'st__bg', alt: '' });
  const stage = h('div', { class: 'st__stage' });
  const segmented = items.length <= MAX_SEGMENTS;
  const bars = h('div', { class: 'st__bars' });
  const dateEl = h('span');
  const muteBtn = h('button', {
    class: 'st__icon',
    type: 'button',
    hidden: true,
    onclick: () => setMuted(!muted),
  });
  const closeBtn = h('button', { class: 'st__icon', type: 'button', 'aria-label': 'Fechar', onclick: () => close() }, icon('close', 24));
  const prevBtn = h('button', { class: 'st__nav st__nav--prev', type: 'button', 'aria-label': 'Anterior', onclick: () => go(-1) }, icon('left', 26));
  const nextBtn = h('button', { class: 'st__nav st__nav--next', type: 'button', 'aria-label': 'Seguinte', onclick: () => go(1) }, icon('right', 26));
  const pausedBadge = h('div', { class: 'st__paused', 'aria-hidden': 'true' }, icon('pause', 30));
  const actionsBar = h('div', { class: 'st__actions' });

  const el = h('div', { class: 'st', role: 'dialog', 'aria-modal': 'true', 'aria-label': title || 'Fotos', tabindex: '-1' },
    bg,
    stage,
    h('div', { class: 'st__shade' }),
    h('div', { class: 'st__top' },
      bars,
      h('div', { class: 'st__head' },
        h('div', { class: 'st__title' }, title && h('strong', {}, title), dateEl),
        h('div', { class: 'st__head-btns' }, muteBtn, closeBtn))),
    pausedBadge,
    prevBtn,
    nextBtn,
    actionsBar);

  const fills = [];
  const segCount = segmented ? items.length : 1;
  for (let i = 0; i < segCount; i++) {
    const fill = h('span', { class: 'st__fill' });
    fills.push(fill);
    bars.append(h('span', { class: 'st__seg' }, fill));
  }

  document.body.append(el);
  document.body.classList.add('no-scroll');
  el.focus();

  if (autoplay) el.requestFullscreen?.().catch(() => {});
  navigator.wakeLock?.request('screen').then((l) => { wakeLock = l; }).catch(() => {});

  // O botão/gesto "voltar" do telemóvel fecha o visualizador.
  history.pushState({ slideshow: true }, '');
  const onPop = () => close(true);
  addEventListener('popstate', onPop);

  const onKey = (e) => {
    if (editing) return;
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowLeft') go(-1);
    else if (e.key === 'ArrowRight') go(1);
    else if (e.key === ' ') { e.preventDefault(); setPaused(!paused, true); }
  };
  addEventListener('keydown', onKey);

  const onVisibility = () => {
    if (document.hidden) setPaused(true);
    else if (!el.classList.contains('is-paused-manual')) setPaused(false);
  };
  document.addEventListener('visibilitychange', onVisibility);

  // ------------------------------------------------------------ gestos
  let sx = 0;
  let sy = 0;
  let pointerDown = false;
  let held = false;
  let holdTimer = null;
  let editing = false; // a enquadrar uma foto: os gestos normais ficam desligados

  el.addEventListener('contextmenu', (e) => e.preventDefault());
  el.addEventListener('pointerdown', (e) => {
    if (editing || e.target.closest('button')) return;
    pointerDown = true;
    held = false;
    sx = e.clientX;
    sy = e.clientY;
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
      held = true;
      setPaused(true);
      el.classList.add('is-holding');
    }, HOLD_MS);
  });
  el.addEventListener('pointerup', (e) => {
    if (editing || !pointerDown) return;
    pointerDown = false;
    clearTimeout(holdTimer);
    const dx = e.clientX - sx;
    const dy = e.clientY - sy;
    const swipeDown = dy > 90 && Math.abs(dy) > Math.abs(dx);
    if (held) {
      held = false;
      el.classList.remove('is-holding');
      setPaused(false);
      if (swipeDown) close();
      return;
    }
    if (swipeDown) close();
    else if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) go(dx < 0 ? 1 : -1);
    else if (Math.abs(dx) < 12 && Math.abs(dy) < 12) go(e.clientX < el.clientWidth / 3 ? -1 : 1);
  });
  el.addEventListener('pointercancel', () => {
    pointerDown = false;
    clearTimeout(holdTimer);
    if (held) {
      held = false;
      el.classList.remove('is-holding');
      setPaused(false);
    }
  });

  // ------------------------------------------------------------ lógica
  const current = () => items[index];
  const currentVideo = () => (stage.lastElementChild?.tagName === 'VIDEO' ? stage.lastElementChild : null);

  function setFill(progress) {
    const p = Math.max(0, Math.min(1, progress));
    if (segmented) fills[index].style.width = `${p * 100}%`;
    else fills[0].style.width = `${((index + p) / items.length) * 100}%`;
  }

  function tick(ts) {
    if (closed) return;
    if (!paused) {
      if (current().kind === 'photo') {
        if (photoReady) {
          if (lastTs) elapsed += ts - lastTs;
          lastTs = ts;
          const p = elapsed / SLIDESHOW_PHOTO_MS;
          setFill(p);
          if (p >= 1) {
            go(1);
            return;
          }
        }
      } else {
        const v = currentVideo();
        if (v?.duration) setFill(v.currentTime / v.duration);
      }
    }
    rafId = requestAnimationFrame(tick);
  }

  function go(delta) {
    show(index + delta);
  }

  function show(i) {
    if (closed || !items.length) return;
    cancelAnimationFrame(rafId);
    index = (i + items.length) % items.length;
    const item = current();
    elapsed = 0;
    lastTs = 0;
    photoReady = false;

    if (segmented) fills.forEach((f, j) => { f.style.width = j < index ? '100%' : '0%'; });
    setFill(0);

    dateEl.textContent = item.taken_at ? dateFmt.format(new Date(item.taken_at)) : '';
    const bgKey = item.thumb_key || (item.kind === 'photo' ? item.object_key : null);
    bg.hidden = !bgKey;
    if (bgKey) bg.src = mediaUrl(bgKey);

    // Troca instantânea, como nos stories do Instagram. A foto anterior fica
    // por baixo até a nova carregar (até 0,6 s; entretanto mostra a miniatura),
    // para nunca aparecer um ecrã vazio.
    const prev = stage.lastElementChild;
    if (prev?.tagName === 'VIDEO') prev.pause();
    let revealed = false;
    let node;
    const reveal = () => {
      if (revealed || closed) return;
      revealed = true;
      prev?.remove();
    };

    if (item.kind === 'photo') {
      node = h('img', { class: 'st__media', alt: '', decoding: 'async' });
      node.draggable = false;
      if (item.thumb_key) node.style.backgroundImage = `url("${mediaUrl(item.thumb_key)}")`;
      setTimeout(reveal, 600);
      node._item = item;
      setFit(node, item.width, item.height);
      const ready = () => {
        setFit(node, node.naturalWidth, node.naturalHeight);
        photoReady = true;
        reveal();
      };
      node.addEventListener('load', ready, { once: true });
      node.addEventListener('error', ready, { once: true });
      node.src = mediaUrl(item.object_key);
      muteBtn.hidden = true;
    } else {
      node = h('video', {
        class: 'st__media',
        src: mediaUrl(item.object_key),
        poster: item.thumb_key ? mediaUrl(item.thumb_key) : null,
        playsinline: true,
        preload: 'auto',
      });
      node.muted = muted;
      node._item = item;
      setFit(node, item.width, item.height);
      node.addEventListener('loadedmetadata', () => setFit(node, node.videoWidth, node.videoHeight), { once: true });
      node.addEventListener('ended', () => go(1));
      node.addEventListener('error', () => setTimeout(() => { if (current() === item) go(1); }, 1500));
      node.addEventListener('loadeddata', reveal, { once: true });
      setTimeout(reveal, 600); // mostra pelo menos o poster se o vídeo demorar
      muteBtn.hidden = false;
      updateMuteBtn();
      if (!paused) playVideo(node);
    }
    // Toques muito rápidos: nunca mais de duas camadas.
    while (stage.children.length > 1) stage.firstElementChild.remove();
    stage.append(node);
    preload(index + 1);
    preload(index - 1);
    renderActions();
    rafId = requestAnimationFrame(tick);
  }

  /**
   * Foto com a mesma orientação do ecrã → ecrã inteiro (como no Instagram).
   * Orientação diferente (ex.: foto horizontal com o telemóvel ao alto) →
   * mostra a foto inteira, com a versão desfocada a preencher o resto.
   */
  function setFit(node, w, h) {
    const item = node._item;
    if (item) node.style.objectPosition = `${item.focus_x ?? 50}% ${item.focus_y ?? 50}%`;
    // Formato escolhido à mão para esta foto
    if (item?.fit === 'cover' || item?.fit === 'contain') {
      node.classList.toggle('is-contain', item.fit === 'contain');
      return;
    }
    if (!w || !h) return;
    const landscapePhoto = w > h * 1.05;
    const landscapeScreen = innerWidth > innerHeight;
    node.classList.toggle('is-contain', landscapePhoto !== landscapeScreen && Math.abs(w - h) > Math.min(w, h) * 0.05);
  }

  const onResize = () => {
    for (const n of stage.children) {
      setFit(n, n.naturalWidth || n.videoWidth, n.naturalHeight || n.videoHeight);
    }
  };
  addEventListener('resize', onResize);

  function playVideo(v) {
    v.play().catch(() => {
      // Sem gesto recente o browser só deixa reproduzir sem som.
      setMuted(true);
      v.play().catch(() => {});
    });
  }

  function setMuted(value) {
    muted = value;
    const v = currentVideo();
    if (v) v.muted = muted;
    updateMuteBtn();
  }

  function updateMuteBtn() {
    muteBtn.replaceChildren(icon(muted ? 'mute' : 'sound', 22));
    muteBtn.setAttribute('aria-label', muted ? 'Ligar som' : 'Desligar som');
  }

  function setPaused(value, manual = false) {
    paused = value;
    el.classList.toggle('is-paused', value);
    el.classList.toggle('is-paused-manual', value && manual);
    lastTs = 0;
    const v = currentVideo();
    if (v) {
      if (paused) v.pause();
      else playVideo(v);
    }
  }

  function preload(i) {
    const it = items[(i + items.length) % items.length];
    if (it?.kind === 'photo') new Image().src = mediaUrl(it.object_key);
  }

  const api = {
    close: () => close(),
    /** Remove o item atual (ex.: depois de apagar). */
    removeCurrent() {
      items.splice(index, 1);
      if (!items.length) {
        close();
        return;
      }
      if (segmented) {
        fills.splice(index, 1);
        bars.children[index]?.remove();
      }
      show(index >= items.length ? 0 : index);
    },
    refreshActions: () => renderActions(),
    /** Abre o editor de enquadramento da foto atual; `save` grava no servidor. */
    editFraming: (item, save) => editFraming(item, save),
  };

  // ------------------------------------------------------------ enquadrar
  const editBar = h('div', { class: 'st__edit', hidden: true });
  el.append(editBar);
  const clamp = (v) => Math.max(0, Math.min(100, v));

  function editFraming(item, save) {
    const node = stage.lastElementChild;
    if (!node || node._item !== item) return;
    editing = true;
    setPaused(true);
    el.classList.add('is-editing');

    const before = { fit: item.fit ?? null, focus_x: item.focus_x ?? null, focus_y: item.focus_y ?? null };
    let fit = node.classList.contains('is-contain') ? 'contain' : 'cover';
    let fx = item.focus_x ?? 50;
    let fy = item.focus_y ?? 50;
    const dims = () => [node.naturalWidth || node.videoWidth, node.naturalHeight || node.videoHeight];

    const coverBtn = h('button', { class: 'st__seg-btn', type: 'button', onclick: () => { fit = 'cover'; apply(); } }, 'Ecrã inteiro');
    const containBtn = h('button', { class: 'st__seg-btn', type: 'button', onclick: () => { fit = 'contain'; apply(); } }, 'Foto inteira');
    const hint = h('p', { class: 'st__edit-hint' });
    const cancelBtn = h('button', { class: 'st__edit-btn', type: 'button' }, 'Cancelar');
    const saveBtn = h('button', { class: 'st__edit-btn st__edit-btn--primary', type: 'button' }, 'Guardar');

    function apply() {
      item.fit = fit;
      item.focus_x = fx;
      item.focus_y = fy;
      setFit(node, ...dims());
      coverBtn.classList.toggle('is-on', fit === 'cover');
      containBtn.classList.toggle('is-on', fit === 'contain');
      hint.replaceChildren(fit === 'cover'
        ? 'Arrasta a foto com o dedo para escolher o que aparece.'
        : 'A foto aparece inteira, com fundo desfocado.');
    }

    // Arrastar a foto (só faz sentido em "Ecrã inteiro", onde a foto é cortada)
    let drag = null;
    const onDown = (e) => {
      if (fit !== 'cover' || e.target.closest('button')) return;
      drag = { x: e.clientX, y: e.clientY, fx, fy };
    };
    const onMove = (e) => {
      if (!drag) return;
      const [w, h] = dims();
      if (!w || !h) return;
      const W = el.clientWidth;
      const H = el.clientHeight;
      const scale = Math.max(W / w, H / h);
      const overflowX = w * scale - W;
      const overflowY = h * scale - H;
      if (overflowX > 1) fx = clamp(drag.fx - ((e.clientX - drag.x) / overflowX) * 100);
      if (overflowY > 1) fy = clamp(drag.fy - ((e.clientY - drag.y) / overflowY) * 100);
      apply();
    };
    const onUp = () => { drag = null; };
    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    addEventListener('pointerup', onUp);
    addEventListener('pointercancel', onUp);

    function finish() {
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointermove', onMove);
      removeEventListener('pointerup', onUp);
      removeEventListener('pointercancel', onUp);
      editing = false;
      el.classList.remove('is-editing');
      editBar.hidden = true;
      if (!closed) setPaused(false);
      renderActions();
    }

    cancelBtn.addEventListener('click', () => {
      Object.assign(item, before);
      setFit(node, ...dims());
      finish();
    });
    saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true;
      try {
        await save({ fit, focus_x: Math.round(fx * 10) / 10, focus_y: Math.round(fy * 10) / 10 });
        finish();
      } catch {
        saveBtn.disabled = false; // o erro já foi mostrado; pode tentar outra vez
      }
    });

    editBar.replaceChildren(
      h('div', { class: 'st__seg-group' }, coverBtn, containBtn),
      hint,
      h('div', { class: 'st__edit-btns' }, cancelBtn, saveBtn));
    editBar.hidden = false;
    apply();
  }

  function renderActions() {
    const list = actions ? actions(current(), api).filter(Boolean) : [];
    actionsBar.hidden = list.length === 0;
    actionsBar.replaceChildren(...list.map((a) =>
      h('button', {
        class: `st__action${a.danger ? ' st__action--danger' : ''}`,
        type: 'button',
        onclick: async (e) => {
          const btn = e.currentTarget;
          btn.disabled = true;
          setPaused(true);
          try {
            await a.onClick(current());
          } finally {
            btn.disabled = false;
            if (!closed) setPaused(false);
          }
        },
      }, a.icon && icon(a.icon, 18), a.label)));
  }

  function close(fromPopState = false) {
    if (closed) return;
    closed = true;
    cancelAnimationFrame(rafId);
    clearTimeout(holdTimer);
    currentVideo()?.pause();
    wakeLock?.release().catch(() => {});
    removeEventListener('popstate', onPop);
    removeEventListener('keydown', onKey);
    removeEventListener('resize', onResize);
    document.removeEventListener('visibilitychange', onVisibility);
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    el.remove();
    document.body.classList.remove('no-scroll');
    if (!fromPopState) history.back();
  }

  show(index);
  return api;
}
