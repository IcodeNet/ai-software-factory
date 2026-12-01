import type { ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { useEffect, useState } from 'react';
import { setToken } from './api';
import { DashboardPage } from './dashboard';
import { CostDashboardPage } from './cost-dashboard';
import { DocsPage } from './docs-page';
import { PipelinePage } from './pipeline-page';
import { DoctorPage } from './doctor';
import { MonitorPage } from './monitor';
import { PageErrorBoundary } from './page-error-boundary';
import { Icon } from './icons';
import { Overlays, type OverlayKind } from './overlay';
import { SidebarStatus, ThemeSwitch, useTheme } from './shell';
import { SetupPage } from './setup';
import { parseRoute, resolveToken, stripToken, TOKEN_STORAGE_KEY, type Route } from './token';

const PAGES: Record<Route, () => ReactElement> = { setup: SetupPage, dashboard: DashboardPage, doctor: DoctorPage, monitor: MonitorPage, pipeline: PipelinePage, docs: DocsPage, cost: CostDashboardPage };
const LINKS: Array<{ route: Route; label: string }> = [
  { route: 'setup', label: 'Setup' },
  { route: 'dashboard', label: 'Dashboard' },
  { route: 'doctor', label: 'Doctor' },
  { route: 'monitor', label: 'Monitor' },
  { route: 'pipeline', label: 'Pipeline' },
  { route: 'cost', label: 'Cost' },
  { route: 'docs', label: 'Docs' },
];

/**
 * The token arrives in the link's hash and is removed from the address bar. It is kept for this tab only
 * (sessionStorage), so a reload keeps working and closing the tab forgets it.
 */
function readStoredToken(): string | null {
  try {
    return window.sessionStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

const token = resolveToken(window.location.hash, readStoredToken());
if (token !== undefined) {
  try {
    window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
  } catch {
    // Storage can be refused; the token still works until the next reload.
  }
}
setToken(token);
window.history.replaceState(null, '', `${window.location.pathname}${stripToken(window.location.hash)}`);

function App(): ReactElement {
  const [route, setRoute] = useState<Route>(parseRoute(window.location.hash));
  useEffect(() => {
    const onChange = (): void => setRoute(parseRoute(window.location.hash));
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  const Page = PAGES[route];
  const [theme, flipTheme] = useTheme();
  const [overlay, setOverlay] = useState<OverlayKind>('none');
  const run = (id: string): void => {
    if (id === 'go-setup') window.location.hash = '#/';
    else if (id === 'go-dashboard') window.location.hash = '#/dashboard';
    else if (id === 'go-doctor') window.location.hash = '#/doctor';
    else if (id === 'go-monitor') window.location.hash = '#/monitor';
    else if (id === 'go-docs') window.location.hash = '#/docs';
    else if (id === 'go-pipeline') window.location.hash = '#/pipeline';
    else if (id === 'go-cost') window.location.hash = '#/cost';
    else if (id === 'toggle-theme') flipTheme();
    else if (id === 'show-help' || id === 'show-shortcuts') setOverlay('help');
  };
  const title = LINKS.find((link) => link.route === route)?.label ?? '';
  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <img src="/logo-mark.png" alt="" />
          <span>
            AI Software Factory
            <small>local console</small>
          </span>
        </div>
        <nav aria-label="main">
          {LINKS.map((link) => (
            <a key={link.route} href={`#/${link.route === 'setup' ? '' : link.route}`} aria-current={link.route === route ? 'page' : undefined}>
              <Icon name={link.route} />
              {link.label}
            </a>
          ))}
        </nav>
        <SidebarStatus />
      </aside>
      <div className="content">
        <header className="topbar">
          <h1>{title}</h1>
          <div className="topbar-actions">
            <button type="button" onClick={() => setOverlay('palette')} aria-keyshortcuts="Control+K">
              <Icon name="search" /> Search commands <kbd>Ctrl K</kbd>
            </button>
            <button type="button" onClick={() => setOverlay('help')} aria-label="Help for this screen" aria-keyshortcuts="?">
              <Icon name="help" /> <kbd>?</kbd>
            </button>
            <ThemeSwitch theme={theme} onFlip={flipTheme} />
          </div>
        </header>
        <main>
          <PageErrorBoundary key={route}>
            <Page />
          </PageErrorBoundary>
        </main>
      </div>
      <Overlays route={route} kind={overlay} onKind={setOverlay} onRun={run} />
    </div>
  );
}

const container = document.getElementById('root');
if (container !== null) createRoot(container).render(<App />);
