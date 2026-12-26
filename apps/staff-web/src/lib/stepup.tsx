import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, ApiError } from '../api/client.js';
import { Account } from '../desk/Account.js';
import { useT } from '../i18n/index.js';
import { useAuth } from '../state.js';
import { ErrorLine, Sheet } from '../ui/kit.js';

/** `ask(id)` waits for the code; `drop(id)` gives up that ask (its screen was left), unless another has taken its place. */
interface Asker { ask: (id: number) => Promise<void>; drop: (id: number) => void }
interface View { open: boolean; code: string; setCode: (c: string) => void; err?: string; verify: () => void; cancel: () => void; setUp: () => void; slots: string[]; join: (id: string) => () => void }
const Ctx = createContext<Asker | null>(null);
let asks = 0;
const ViewCtx = createContext<View | null>(null);

/**
 * Sensitive actions need a fresh second factor. Wrap the call: if the server says MFA_REQUIRED, ask for the code and try once more.
 * The prompt appears **in place**: inside the innermost side panel or workflow page that has a <StepUpSlot/>, so no dialog is opened over another.
 * Only where there is no slot (a plain list or an older sheet) does it fall back to a sheet.
 */
export function StepUpProvider({ children }: { children: ReactNode }) {
  const { t } = useT();
  const [open, setOpen] = useState(false); const [code, setCode] = useState(''); const [err, setErr] = useState<string>(); const [slots, setSlots] = useState<string[]>([]);
  const [setup, setSetup] = useState(false);
  const waiter = useRef<{ id: number; ok: () => void; no: () => void } | null>(null);
  const ask = useCallback((id: number) => new Promise<void>((ok, no) => { waiter.current?.no(); waiter.current = { id, ok, no }; setCode(''); setErr(undefined); setSetup(false); setOpen(true); }), []);
  // the screen that asked was left: its prompt goes with it, rather than staying open over every screen after it
  const drop = useCallback((id: number) => { if (waiter.current?.id !== id) return; waiter.current = null; setOpen(false); setSetup(false); }, []);
  const finish = (fn: 'ok' | 'no') => { const w = waiter.current; waiter.current = null; setOpen(false); w?.[fn](); };
  const verify = async () => {
    try { await api('POST', '/v1/auth/mfa/verify', { code: code.trim() }); finish('ok'); }
    catch (e) { setErr(e instanceof ApiError ? e.code : 'generic'); }
  };
  const cancel = () => finish('no');
  // someone with no authenticator app sets one up here; confirming it counts as the fresh check, so the action is then tried once more
  const setUp = () => { setOpen(false); setSetup(true); };
  const join = useCallback((id: string) => { setSlots((x) => [...x, id]); return () => setSlots((x) => x.filter((y) => y !== id)); }, []);
  const asker = useMemo(() => ({ ask, drop }), [ask, drop]);
  const view: View = { open, code, setCode, err, verify: () => void verify(), cancel, setUp, slots, join };
  return (
    <Ctx.Provider value={asker}><ViewCtx.Provider value={view}>{children}
      {open && slots.length === 0 && <Sheet title={t('stepup.title')} onClose={cancel}><StepUpForm v={view} /></Sheet>}
      {setup && <Account onClose={() => { setSetup(false); finish('ok'); }} />}
    </ViewCtx.Provider></Ctx.Provider>
  );
}

function StepUpForm({ v }: { v: View }) {
  const { t } = useT(); const { me } = useAuth();
  // no authenticator app on the account: a code box would be a dead end, so offer to set the app up
  if (me?.user.mfaEnabled === false || v.err === 'MFA_NOT_ENROLLED') return (
    <div className="stepup" role="group" aria-labelledby="stepup-h">
      <h3 id="stepup-h">{t('stepup.title')}</h3>
      <p>{t('stepup.noApp')}</p>
      <div className="actions"><button className="primary" data-autofocus onClick={v.setUp}>{t('wait.setUp')}</button><button onClick={v.cancel}>{t('common.cancel')}</button></div>
    </div>
  );
  return (
    <div className="stepup" role="group" aria-labelledby="stepup-h">
      <h3 id="stepup-h">{t('stepup.title')}</h3>
      <p>{t('stepup.why')}</p>
      <label>{t('login.mfa')}<input data-autofocus inputMode="numeric" autoComplete="one-time-code" autoFocus value={v.code} onChange={(e) => v.setCode(e.target.value)} dir="ltr" onKeyDown={(e) => { if (e.key === 'Enter') v.verify(); }} /></label>
      <ErrorLine code={v.err} />
      <div className="actions"><button className="primary" onClick={v.verify}>{t('login.mfaSubmit')}</button><button onClick={v.cancel}>{t('common.cancel')}</button></div>
    </div>
  );
}

/** Put one inside a panel or workflow page. When the server asks for a second factor, the prompt shows here (in the most recently opened slot only). */
export function StepUpSlot() {
  const v = useContext(ViewCtx); const id = useRef(`s${Math.random().toString(36).slice(2)}`).current;
  useEffect(() => v?.join(id), [v?.join, id]);   // eslint-disable-line react-hooks/exhaustive-deps
  if (!v || !v.open || v.slots[v.slots.length - 1] !== id) return null;
  return <div className="stepup-slot"><StepUpForm v={v} /></div>;
}
/** `await withStepUp(() => api(...))` — runs the call, asking for a code once if the server requires it. */
export function useStepUp() {
  const asker = useContext(Ctx); const mine = useRef<number | null>(null);
  // a code asked for by this screen is not asked for any more once the screen is gone
  useEffect(() => () => { if (mine.current !== null) asker?.drop(mine.current); }, [asker]);
  return useCallback(async <T,>(fn: () => Promise<T>): Promise<T> => {
    try { return await fn(); }
    catch (e) {
      if (e instanceof ApiError && e.code === 'MFA_REQUIRED' && asker) {
        const id = ++asks; mine.current = id;
        try { await asker.ask(id); } finally { if (mine.current === id) mine.current = null; }
        return fn();
      }
      throw e;
    }
  }, [asker]);
}
