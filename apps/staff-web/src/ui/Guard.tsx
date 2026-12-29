import { Component, type ErrorInfo, type ReactNode } from 'react';

/** The part of the app this screen needs is gone from the server: Stay360 was updated while the page was open. Reloading fixes it. */
export const isStaleChunk = (e: unknown): boolean =>
  /dynamically imported module|Importing a module script failed|error loading dynamically imported|not a valid JavaScript MIME type|ChunkLoadError|Loading chunk \S+ failed/i.test(String((e as Error)?.message ?? e));

const RELOADED = 'hos.reloaded-at';
/**
 * Whether to reload by itself after an update: the screen asked for never opened, so nothing typed is lost. Once in a while only, so that a part
 * that is still missing after the reload shows the message, not a page that reloads for ever.
 */
export function mayReload(now = Date.now(), store: Pick<Storage, 'getItem' | 'setItem'> | null = typeof sessionStorage === 'undefined' ? null : sessionStorage): boolean {
  try {
    if (!store || now - Number(store.getItem(RELOADED) ?? 0) < 60_000) return false;
    store.setItem(RELOADED, String(now)); return true;
  } catch { return false; }
}

type Props = { resetKey: string; children: ReactNode; fallback: (error: Error, retry: () => void) => ReactNode };
type State = { error: Error | null; key: string };

/**
 * Keeps one broken screen from blanking the whole app. Without it, React takes the whole page down on any error while drawing, and a
 * refresh lands on the same address and fails again, so the person is stuck. The guard shows the fallback in place of that one screen
 * (the navigation stays) and clears itself when the address changes.
 */
export class Guard extends Component<Props, State> {
  state: State = { error: null, key: this.props.resetKey };
  static getDerivedStateFromError(error: Error): Partial<State> { return { error }; }
  static getDerivedStateFromProps(p: Props, s: State): Partial<State> | null { return p.resetKey !== s.key ? { error: null, key: p.resetKey } : null; }
  componentDidCatch(error: Error, info: ErrorInfo): void { console.error('Stay360: a screen failed to draw', error, info.componentStack); }
  render(): ReactNode { return this.state.error ? this.props.fallback(this.state.error, () => this.setState({ error: null })) : this.props.children; }
}

/** The last net, around the whole app (sign-in and guest pages included): no translations or styles can be relied on here. */
export function AppCrashed({ error }: { error: Error }) {
  const stale = isStaleChunk(error);
  return (
    <main className="main" style={{ maxWidth: 560, margin: '48px auto', padding: 16 }}>
      <div className="card stack" role="alert">
        <h1>{stale ? 'Stay360 was updated' : 'Something went wrong'}</h1>
        <p lang="ur" dir="rtl">{stale ? 'Stay360 کا نیا ورژن آ گیا ہے۔' : 'کچھ غلط ہو گیا۔'}</p>
        <p>{stale ? 'Reload to carry on with the new version.' : 'Reload the page. If it happens again, go back to the start and tell your manager what you were doing.'}</p>
        <div className="actions">
          <button className="primary" onClick={() => window.location.reload()}>Reload · دوبارہ لوڈ کریں</button>
          {!stale && <button onClick={() => { window.location.hash = ''; window.location.reload(); }}>Back to the start</button>}
        </div>
        <details><summary className="muted small">Technical details</summary><pre className="small" dir="ltr" style={{ whiteSpace: 'pre-wrap' }}>{String(error.message ?? error)}</pre></details>
      </div>
    </main>
  );
}
