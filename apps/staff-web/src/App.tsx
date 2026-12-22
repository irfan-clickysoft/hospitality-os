import { lazy, Suspense, useEffect, useState } from 'react';
import { LocaleProvider } from './i18n/index.js';
import { Login } from './screens/Login.js';
import { Invite } from './screens/Invite.js';
import { StepUpProvider } from './lib/stepup.js';
import { AuthProvider, useAuth, WorkProvider } from './state.js';
import { Spinner } from './ui/kit.js';
import { AppShell } from './shell/AppShell.js';
import { guestAppCode, guestToken, syncInstallTarget } from './lib/guest-install.js';

const GuestBooking = lazy(() => import('./pages/GuestBooking.js').then((m) => ({ default: m.GuestBooking })));
const Connect = lazy(() => import('./pages/Connect.js').then((m) => ({ default: m.Connect })));
const GuestApp = lazy(() => import('./pages/GuestApp.js').then((m) => ({ default: m.GuestApp })));

function Gate() {
  const { status, me } = useAuth();
  const [invite, setInvite] = useState(() => { const q = new URLSearchParams(window.location.search); const token = q.get('invite'); const tenant = q.get('tenant'); return token && tenant ? { token, tenant } : null; });
  if (invite) return <Invite tenant={invite.tenant} token={invite.token} onDone={() => { window.history.replaceState(null, '', window.location.pathname); setInvite(null); }} />;
  if (status === 'loading') return <Spinner />;
  if (status === 'out' || status === 'mfa') return <Login />;
  // an outside app sent a manager here to approve a connection: that page alone, after signing in
  if (window.location.hash.startsWith('#/connect')) return <WorkProvider userId={me!.user.id}><StepUpProvider><Suspense fallback={<Spinner />}><Connect /></Suspense></StepUpProvider></WorkProvider>;
  return <WorkProvider userId={me!.user.id}><StepUpProvider><AppShell /></StepUpProvider></WorkProvider>;
}
/**
 * The guest's own booking page opens from a link and needs no sign-in, so it never touches the staff session. Nor does the guest app
 * (sign in, your stays) for one business, by its company code. Each names its own manifest, so installing it opens that page.
 */
export function App() {
  // the guest pages move between each other by the address alone (your stays → one booking → back), so follow the address
  const [, setHash] = useState(window.location.hash);
  useEffect(() => { const f = () => { setHash(window.location.hash); syncInstallTarget(); }; window.addEventListener('hashchange', f); return () => window.removeEventListener('hashchange', f); }, []);
  const token = guestToken(window.location.hash); const code = guestAppCode(window.location.hash);
  if (token) return <LocaleProvider><Suspense fallback={<Spinner />}><GuestBooking key={token} token={token} /></Suspense></LocaleProvider>;
  if (code) return <LocaleProvider><Suspense fallback={<Spinner />}><GuestApp code={code} /></Suspense></LocaleProvider>;
  return <AuthProvider><Gate /></AuthProvider>;
}
