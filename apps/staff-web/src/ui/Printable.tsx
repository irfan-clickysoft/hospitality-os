import { useEffect, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { intlTag, isRtl, useT } from '../i18n/index.js';
import { useAuth } from '../state.js';
import { brandColor, cssText } from '../lib/print.js';
export { wideTable } from '../lib/print.js';

/**
 * Printed reports (Phase 2 D7, 26.07): a report on A4 in the branch's own look, which the print window also saves as a PDF.
 * Wrap the report in <Printable>: on paper only it shows, under a head with the branch's logo, name, address and phone on a rule of its colour,
 * and who printed it and when; every page's foot names the branch and the report and numbers the page ("2 / 5"). The styles are in print.css.
 */

export function PrintButton() {
  const { t } = useT();
  return <button type="button" onClick={() => window.print()}>{t('prn.button')}</button>;
}

/** The part of a screen that goes on paper. `title` names the report in every page's foot; `scope` says what it covers when that is more than this branch. */
export function Printable({ title, scope, wide = false, className = '', children }: { title: string; scope?: string; wide?: boolean; className?: string; children: ReactNode }) {
  const { t, locale } = useT(); const { property, me } = useAuth();
  const [now, setNow] = useState(() => new Date());
  // the time on the paper is the time it is printed, not when the screen was opened
  useEffect(() => { const f = () => flushSync(() => setNow(new Date())); window.addEventListener('beforeprint', f); return () => window.removeEventListener('beforeprint', f); }, []);
  const lh = property?.letterhead; const color = brandColor(lh?.color); const rtl = isRtl(locale);
  const when = property ? new Intl.DateTimeFormat(intlTag(locale), { dateStyle: 'medium', timeStyle: 'short', timeZone: property.timezone }).format(now) : '';
  const where = [lh?.address, property?.city].filter(Boolean).join(', ');
  // right to left, the page number is written without spaces so it stays "1/3" and is not turned round into "3 / 1"
  const [start, end] = rtl ? ['right', 'left'] : ['left', 'right'];
  return (
    <div className={`prn-area${wide ? ' prn-wide' : ''}${className ? ` ${className}` : ''}`}>
      <style>{`@media print { :root { --prn-brand: ${color}; } }
@page { @bottom-${start} { content: ${cssText(`${property?.name ?? ''} · ${title}`)}; } @bottom-${end} { content: counter(page) ${rtl ? '"/"' : '" / "'} counter(pages); } }`}</style>
      {property && <div className="prn-head" aria-hidden="true">
        <div className="prn-id">{lh?.logoUrl && <img src={lh.logoUrl} alt="" />}
          <div><strong>{property.name}</strong>{scope && <span className="prn-scope"> · {scope}</span>}{where && <div dir="auto">{where}</div>}{lh?.phone && <div><span dir="ltr">{lh.phone}</span></div>}</div></div>
        <div className="prn-when">{t('prn.printed', { when, who: me?.user.fullName ?? '' })}</div>
      </div>}
      {children}
    </div>
  );
}
