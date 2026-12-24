import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, ApiError } from '../api/client.js';
import { Account } from '../desk/Account.js';
import { useT } from '../i18n/index.js';
import { useAuth } from '../state.js';
import { ErrorLine, Sheet } from '../ui/kit.js';

/** `owner` is the screen (the useStepUp call) that asked: when it goes, so does its prompt. `reason` is what the caller gets back if the person cancels. */
interface Asker { ask: (owner: object, reason: unknown) => Promise<void>; release: (owner: object) => void }
interface View { open: boolean; code: string; setCode: (c: string) => void; err?: string; verify: () => void; cancel: () => void; enrol: () => void; slots: string[]; join: (id: string) => () => void }
const Ctx = createContext<Asker | null>(null);
const ViewCtx = createContext<View | null>(null);

/**
 * Sensitive actions need a fresh second factor. Wrap the call: if the server says MFA_REQUIRED, ask for the code and try once more.
 * The prompt appears **in place**: inside the innermost side panel or workflow page that has a <StepUpSlot/>, so no dialog is opened over another.
 * Only where there is no slot (a plain list or an older sheet) does it fall back to a sheet.
 * The prompt belongs to the screen that asked: leaving that screen closes it (it never follows the person to the next one).
 * Someone with no authenticator app is not asked for a code they cannot give: they are offered to set one up, and the action carries on once it is.
 * Ask only from an action the person started. A screen whose list itself needs the code shows <Waiting/> instead, which asks on the page.
 */
export function StepUpProvider({ children }: { children: ReactNode }) {
  const { t } = useT();
  const [open, setOpen] = useState(false); const [code, setCode] = useState(''); const [err, setErr] = useState<string>(); const [slots, setSlots] = useState<string[]>([]);
  const [enrolling, setEnrolling] = useState(false); const enrolled = useRef(false);
  const waiter = useRef<{ owner: object; ok: () => void; no: () => void } | null>(null);
  const settle = useCallback((ok: boolean) => { const w = waiter.current; waiter.current = null; setOpen(false); setEnrolling(false); if (w) (ok ? w.ok : w.no)(); }, []);
  const ask = useCallback((owner: object, reason: unknown) => new Promise<void>((ok, no) => {
    waiter.current?.no();          // a newer request takes the place of one still waiting: the older caller gets its refusal instead of waiting for ever
    waiter.current = { owner, ok, no: () => no(reason) }; setCode(''); setErr(undefined); setEnrolling(false); setOpen(true);
  }), []);
  const release = useCallback((owner: object) => { if (waiter.current?.owner === owner) settle(false); }, [settle]);
  const verify = async () => {
    try { await api('POST', '/v1/auth/mfa/verify', { code: code.trim() }); settle(true); }
    catch (e) { setErr(e instanceof ApiError ? e.code : 'generic'); }
  };
  const asker = useMemo(() => ({ ask, release }), [ask, release]);
  const join = useCallback((id: string) => { setSlots((x) => [...x, id]); return () => setSlots((x) => x.filter((y) => y !== id)); }, []);
  const view: View = { open: open && !enrolling, code, setCode, err, verify: () => void verify(), cancel: () => settle(false), enrol: () => { enrolled.current = false; setEnrolling(true); }, slots, join };
  return (
    <Ctx.Provider value={asker}><ViewCtx.Provider value={view}>{children}
      {view.open && slots.length === 0 && <Sheet title={t('stepup.title')} onClose={view.cancel}><StepUpForm v={view} /></Sheet>}
      {/* setting up the app takes the prompt's place (one dialog at a time); once it is on, the session counts as freshly checked and the action carries on */}
      {open && enrolling && <Account onEnrolled={() => { enrolled.current = true; }} onClose={() => { if (enrolled.current) settle(true); else setEnrolling(false); }} />}
    </ViewCtx.Provider></Ctx.Provider>
  );
}

function StepUpForm({ v }: { v: View }) {
  const { me } = useAuth();
  return me?.user.mfaEnabled === false || v.err === 'MFA_NOT_ENROLLED' ? <NoApp v={v} /> : <CodeForm v={v} />;
}

/** No authenticator app on this account (as far as this page knows: it asks the server once more, in case one was set up on another device since signing in). */
function NoApp({ v }: { v: View }) {
  const { t } = useT(); const { refreshMe } = useAuth();
  useEffect(() => { void refreshMe().catch(() => undefined); }, [refreshMe]);
  return (
    <div className="stepup" role="group" aria-labelledby="stepup-h">
      <h3 id="stepup-h">{t('wait.noAppTitle')}</h3>
      <p>{t('stepup.noApp')}</p>
      <div className="actions"><button className="primary" data-autofocus autoFocus onClick={v.enrol}>{t('wait.setUp')}</button><button onClick={v.cancel}>{t('common.cancel')}</button></div>
    </div>
  );
}

function CodeForm({ v }: { v: View }) {
  const { t } = useT();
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
/**
 * `await withStepUp(() => api(...))` — runs the call, asking for a code once if the server requires it. Use it for actions the person starts, never for what a screen loads by itself.
 * If the person cancels, or leaves the screen that asked, the call fails with the server's MFA_REQUIRED.
 */
export function useStepUp() {
  const asker = useContext(Ctx); const owner = useRef({}).current;
  useEffect(() => () => asker?.release(owner), [asker, owner]);
  return useCallback(async <T,>(fn: () => Promise<T>): Promise<T> => {
    try { return await fn(); }
    catch (e) {
      if (e instanceof ApiError && e.code === 'MFA_REQUIRED' && asker) { await asker.ask(owner, e); return fn(); }
      throw e;
    }
  }, [asker, owner]);
}
