import { useState } from 'react';
import { api } from '../../api/client.js';
import { intlTag, useT } from '../../i18n/index.js';
import { GIcon } from './icons.js';
import { errText, Section } from './kit.js';
import type { Loyalty } from './types.js';

/**
 * Phase 2 D9 slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md#d9): the business's loyalty programme on the booking page. A member sees their
 * number, tier, points and what their tier gives them; a guest who is not one may join here, where the business offers it, once they accept its terms.
 * Slice 2: both see how points are earned at this branch. Slice 3: and what points can be spent on here, handed over at the desk.
 */
export function LoyaltySection({ token, loyalty, onDone }: { token: string; loyalty: Loyalty; onDone: () => void }) {
  const { t, locale } = useT();
  const [agree, setAgree] = useState(false); const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  const ur = locale === 'ur';
  const name = ur && loyalty.nameUr ? loyalty.nameUr : loyalty.name;
  const terms = ur && loyalty.termsUr ? loyalty.termsUr : loyalty.terms;
  const m = loyalty.member;
  const earn = loyalty.earn?.length ? (
    <div data-loyalty-earn><p className="muted">{t('gk.loy.earn')}</p><ul>{loyalty.earn.map((x, i) => <li key={i}>{ur && x.nameUr ? x.nameUr : x.name}</li>)}</ul></div>
  ) : null;
  const fmt = (n: number) => new Intl.NumberFormat(intlTag(locale)).format(n);
  const rewards = loyalty.rewards?.length ? (
    <div data-loyalty-rewards><p className="muted">{t('gk.loy.rewards')}</p><ul>{loyalty.rewards.map((x, i) => (
      <li key={i}><strong>{ur && x.nameUr ? x.nameUr : x.name}</strong> · {x.points === 1 ? t('gk.loy.cost1') : t('gk.loy.cost', { n: fmt(x.points) })}
        {x.description && <><br /><span className="muted small">{ur && x.descriptionUr ? x.descriptionUr : x.description}</span></>}</li>))}</ul>
      <p className="muted small">{t('gk.loy.rewardsHow')}</p></div>
  ) : null;
  const join = async () => {
    setBusy(true); setErr(null);
    try { await api('POST', `/v1/guest/booking/${token}/loyalty/join`, { acceptTerms: true }); onDone(); }
    catch (e) { setErr(errText(t, e)); }
    finally { setBusy(false); }
  };
  return (
    <Section id="bk-loyalty" icon="star" title={name} lead={m ? t('gk.loy.memberLead') : t('gk.loy.joinLead')}>
      {m ? (
        <div className="bk-card" data-loyalty-member={m.memberNo}>
          <p><span className="muted">{t('gk.loy.number')}</span> <strong dir="ltr">{m.memberNo}</strong></p>
          <p><span className="muted">{t('gk.loy.tier')}</span> <strong>{ur && m.tier.nameUr ? m.tier.nameUr : m.tier.name}</strong></p>
          <p><span className="muted">{t('gk.loy.points')}</span> <strong>{new Intl.NumberFormat(intlTag(locale)).format(m.points)}</strong></p>
          {m.tier.benefits.length > 0 && <ul aria-label={t('gk.loy.benefits')}>{m.tier.benefits.map((b, i) => <li key={i}>{ur && b.ur ? b.ur : b.en}</li>)}</ul>}
          {earn}
          {rewards}
        </div>
      ) : loyalty.canJoin ? (
        <div className="stack" data-loyalty-join>
          {earn}
          {rewards}
          {terms && <details><summary>{t('gk.loy.terms')}</summary><p className="small">{terms}</p></details>}
          <label className="row"><input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} />{t('gk.loy.agree')}</label>
          <div><button type="button" className="primary" disabled={!agree || busy} onClick={() => void join()}><GIcon name="star" size={20} />{t('gk.loy.join')}</button></div>
          {err && <p className="err" role="alert">{err}</p>}
        </div>
      ) : null}
    </Section>
  );
}
