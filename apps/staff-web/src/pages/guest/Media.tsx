import { useCallback, useEffect, useRef, useState } from 'react';
import { isRtl, useT } from '../../i18n/index.js';
import { GIcon } from './icons.js';
import { dirOf } from '../../lib/own-words.js';
import { comma, useOwn } from './kit.js';
import type { Media } from './types.js';

const SIZES = [480, 960, 1600] as const;
/** A photo at the size the screen needs: a phone does not download the picture a computer would. */
export const srcSet = (url: string) => SIZES.map((w) => `${url}?w=${w} ${w}w`).join(', ');
/** The first moment of the film, as its still picture. */
export const still = (url: string) => `${url}#t=0.1`;

/** Photos and films of one room. On a phone they are a strip to swipe; on a wider screen, a large one with two beside it. Pressing any of them opens it across the whole screen. */
export function Gallery({ media, name, one }: { media: Media[]; name: string; one?: boolean }) {
  const { t, locale } = useT(); const [open, setOpen] = useState<number | null>(null);
  if (!media.length) return null;
  const photos = media.filter((m) => m.kind === 'IMAGE').length, films = media.length - photos; const more = media.length - 3; const own = useOwn();
  const label = [photos ? t(photos === 1 ? 'gk.photo1' : 'gk.photos', { n: photos }) : null, films ? t(films === 1 ? 'gk.film1' : 'gk.films', { n: films }) : null].filter(Boolean).join(comma(locale));
  return (
    <div className={`bk-gallery${one ? ' one' : ''}`} data-n={one ? 1 : Math.min(media.length, 3)}>
      {(one ? media.slice(0, 1) : media).map((m, i) => (
        <button key={m.url} type="button" className="bk-shot" onClick={() => setOpen(i)} aria-label={t(m.kind === 'IMAGE' ? 'gk.openPhoto' : 'gk.openFilm', { n: i + 1, of: media.length, what: m.caption ? own(m.caption) : name })}>
          {m.kind === 'IMAGE' ? <img src={`${m.url}?w=960`} srcSet={srcSet(m.url)} sizes={one ? '(min-width: 600px) 340px, 80vw' : i ? '(min-width: 600px) 34vw, 90vw' : '(min-width: 1024px) 560px, 90vw'} alt="" loading="lazy" decoding="async" /> : <><video src={still(m.url)} preload="metadata" muted playsInline tabIndex={-1} aria-hidden="true" /><span className="bk-play"><GIcon name="play" fill size={i ? 18 : 26} /></span></>}
          {i === 0 && !(one && media.length === 1) && <span className="bk-count noprint"><GIcon name="camera" size={16} />{one ? media.length : label}</span>}
          {i === 2 && more > 0 && <span className="bk-more" dir="ltr" aria-hidden="true">+{more}</span>}
        </button>))}
      {open !== null && <Viewer media={media} name={name} start={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

/** One photo or film at a time across the screen. Swipe, the arrow keys or the buttons move along; Esc, the cross or a press beside the picture closes it. */
export function Viewer({ media, name, start, onClose }: { media: Media[]; name: string; start: number; onClose: () => void }) {
  const { t, locale } = useT(); const own = useOwn(); const ref = useRef<HTMLDialogElement>(null); const [i, setI] = useState(start); const from = useRef<{ x: number; y: number } | null>(null);
  const n = media.length; const go = useCallback((d: number) => setI((x) => (x + d + n) % n), [n]); const m = media[i]!;
  useEffect(() => { const d = ref.current!; if (!d.open) d.showModal(); document.documentElement.classList.add('bk-locked'); return () => { document.documentElement.classList.remove('bk-locked'); if (d.open) d.close(); }; }, []);
  useEffect(() => { for (const x of [media[(i + 1) % n], media[(i - 1 + n) % n]]) if (x?.kind === 'IMAGE') { const p = new Image(); p.sizes = '100vw'; p.srcset = srcSet(x.url); } }, [i, media, n]);       // the next one is ready before it is asked for
  const rtl = isRtl(locale);
  return (
    <dialog ref={ref} className="bk-viewer" aria-label={t('gk.photosOf', { what: name })} onCancel={(e) => { e.preventDefault(); onClose(); }}
      onKeyDown={(e) => { if (n > 1 && (e.key === 'ArrowRight' || e.key === 'ArrowLeft') && !(e.target instanceof HTMLVideoElement)) { e.preventDefault(); go((e.key === 'ArrowRight') !== rtl ? 1 : -1); } }}
      onPointerDown={(e) => { from.current = e.isPrimary && !(e.target instanceof HTMLVideoElement) ? { x: e.clientX, y: e.clientY } : null; }}
      onPointerUp={(e) => { const s = from.current; from.current = null; if (!s || n < 2) return; const dx = e.clientX - s.x; if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(e.clientY - s.y) * 1.5) go((dx < 0) !== rtl ? 1 : -1); }}
      onClick={(e) => { if ((e.target as HTMLElement).dataset.backdrop !== undefined) onClose(); }}>
      <div className="bk-viewer-bar"><span aria-live="polite" dir="ltr">{i + 1} / {n}</span><button type="button" className="bk-round" onClick={onClose} aria-label={t('common.close')}><GIcon name="x" /></button></div>
      <div className="bk-stage" data-backdrop="">
        {m.kind === 'IMAGE' ? <img key={m.url} src={`${m.url}?w=1600`} srcSet={srcSet(m.url)} sizes="100vw" alt={m.caption ? own(m.caption) : t('gk.photoOf', { what: name })} draggable={false} /> : <video key={m.url} src={m.url} controls autoPlay playsInline />}
        {n > 1 && <><button type="button" className="bk-round bk-prev" onClick={() => go(-1)} aria-label={t('gk.previous')}><GIcon name="left" /></button><button type="button" className="bk-round bk-next" onClick={() => go(1)} aria-label={t('gk.next')}><GIcon name="right" /></button></>}
      </div>
      <p className="bk-caption" dir={dirOf(m.caption ? own(m.caption) : name)}>{m.caption ? own(m.caption) : name}</p>
      {n > 1 && <div className="bk-strip">{media.map((x, k) => <button key={x.url} type="button" aria-current={k === i} aria-label={t(x.kind === 'IMAGE' ? 'gk.openPhoto' : 'gk.openFilm', { n: k + 1, of: n, what: x.caption ? own(x.caption) : name })} onClick={() => setI(k)}>{x.kind === 'IMAGE' ? <img src={`${x.url}?w=480`} alt="" loading="lazy" /> : <><video src={still(x.url)} preload="metadata" muted playsInline tabIndex={-1} aria-hidden="true" /><span className="bk-play"><GIcon name="play" fill size={14} /></span></>}</button>)}</div>}
    </dialog>
  );
}
