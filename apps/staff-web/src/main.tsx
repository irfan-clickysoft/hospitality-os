import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { initDisplay } from './lib/display.js';
import { watchInstall } from './lib/install.js';
import { syncInstallTarget } from './lib/guest-install.js';
import { AppCrashed, Guard } from './ui/Guard.js';
import '@fontsource-variable/inter/wght.css';
import './styles.css';
import './shell.css';
import './modern.css';
import './phone.css';
import './print.css';

initDisplay();
watchInstall();
syncInstallTarget(); // a guest page installs the guest's page, not the staff app
createRoot(document.getElementById('root')!).render(<StrictMode><Guard resetKey="app" fallback={(e) => <AppCrashed error={e} />}><App /></Guard></StrictMode>);
if ('serviceWorker' in navigator && import.meta.env.PROD) navigator.serviceWorker.register('/sw.js').catch(() => undefined);
