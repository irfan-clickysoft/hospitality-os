import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { SidePanel } from '../ui/ds.js';
import { useInstall, type Platform } from '../lib/install.js';

const STEPS: Record<Platform, { title: Key; steps: Key[] }> = {
  ios: { title: 'inst.ios', steps: ['inst.ios1', 'inst.ios2', 'inst.ios3', 'inst.ios4'] },
  android: { title: 'inst.android', steps: ['inst.and1', 'inst.and2', 'inst.and3', 'inst.and4'] },
  computer: { title: 'inst.computer', steps: ['inst.pc1', 'inst.pc2', 'inst.pc3'] },
};

/** How to put Stay360 on the home screen: the steps for this device first, the others folded away (for helping a colleague). */
export function InstallSheet({ onClose }: { onClose: () => void }) {
  const { t } = useT(); const { platform } = useInstall();
  const others = (Object.keys(STEPS) as Platform[]).filter((p) => p !== platform);
  return (
    <SidePanel title={t('inst.title')} onClose={onClose} footer={<button onClick={onClose}>{t('common.close')}</button>}>
      <div className="stack install-steps">
        <p>{t('inst.intro')}</p>
        <section aria-labelledby="inst-here" className="stack">
          <h3 id="inst-here">{t(STEPS[platform].title)}</h3>
          <ol>{STEPS[platform].steps.map((k) => <li key={k}>{t(k)}</li>)}</ol>
        </section>
        {others.map((p) => (
          <details key={p} className="card inner">
            <summary><strong>{t(STEPS[p].title)}</strong></summary>
            <ol>{STEPS[p].steps.map((k) => <li key={k}>{t(k)}</li>)}</ol>
          </details>))}
      </div>
    </SidePanel>
  );
}
