import { useRef, useState } from 'react';
import { api } from '../../api/client.js';
import { useT } from '../../i18n/index.js';
import { useAction } from '../../lib/action.js';
import { useLive } from '../../state.js';
import { StatusBadge } from '../../ui/ds.js';
import { ErrorLine } from '../../ui/kit.js';

export interface Media { id: string; kind: 'IMAGE' | 'VIDEO'; url: string; caption: string | null }

/** Pictures and videos of a room type, a room, a common area or the branch. They go up and come off at once, without the panel's Save. */
export function Pictures({ base, title, hint, onChange }: { base: string; title?: string; hint?: string; onChange?: () => void }) {
  const { t } = useT();
  const list = useLive<{ items: Media[] }>(base, 600_000);
  const { busy, problem, run } = useAction(); const [progress, setProgress] = useState<{ n: number; of: number } | null>(null);
  const items = list.data?.items ?? []; const pick = useRef<HTMLInputElement>(null);
  const changed = () => { list.reload(); onChange?.(); };
  const upload = async (files: FileList | null) => {
    const all = Array.from(files ?? []);
    for (const [i, file] of all.entries()) { setProgress({ n: i + 1, of: all.length }); const fd = new FormData(); fd.append('file', file); if (!(await run(() => api('POST', base, fd)))) break; }
    setProgress(null); if (all.length) changed();
  };
  const act = async (fn: () => Promise<unknown>) => { if (await run(fn)) changed(); };
  return (
    <fieldset className="guestcard"><legend>{title ?? t('ps.media')}</legend>
      <p className="muted small">{hint ?? t('ps.mediaHint')}</p>
      {items.length === 0 && !list.loading && <p className="muted small">{t('ps.mediaNone')}</p>}
      <div className="media-grid">
        {items.map((m, i) => (
          <figure key={m.id} className="media-tile">
            {m.kind === 'IMAGE' ? <img src={`${m.url}?w=480`} alt={m.caption ?? ''} loading="lazy" /> : <video src={m.url} controls preload="metadata" />}
            {i === 0 && <StatusBadge tone="info" icon="check">{t('ps.cover')}</StatusBadge>}
            <figcaption>
              <input aria-label={t('ps.caption')} placeholder={t('ps.caption')} defaultValue={m.caption ?? ''} maxLength={160} onBlur={(e) => { if (e.target.value !== (m.caption ?? '')) void act(() => api('PATCH', `${base}/${m.id}`, { caption: e.target.value })); }} />
              <span className="row">
                {i > 0 && <button type="button" onClick={() => void act(() => api('PATCH', `${base}/${m.id}`, { makeFirst: true }))} disabled={busy}>{t('ps.makeCover')}</button>}
                <button type="button" onClick={() => void act(() => api('DELETE', `${base}/${m.id}`).then(() => true))} disabled={busy}>{t('ps.removeMedia')}</button>
              </span>
            </figcaption>
          </figure>
        ))}
      </div>
      <input ref={pick} type="file" hidden accept="image/jpeg,image/png,image/webp,video/mp4,video/webm" multiple onChange={(e) => { void upload(e.target.files); e.target.value = ''; }} />
      <button type="button" disabled={busy} onClick={() => pick.current?.click()}>{progress ? progress.of > 1 ? t('ps.uploadingN', progress) : t('ps.uploading') : t('ps.addMedia')}</button>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
    </fieldset>
  );
}
