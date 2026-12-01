import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { apiRequest } from './api';
import { jobsFromResponse, queueBadge, type JobsResponse } from './jobs';
import { chooseTheme, otherTheme, THEME_KEY, type Theme } from './theme';

interface Status {
  gateway: 'up' | 'unhealthy' | 'down';
  gatewayUrl: string;
}

function readStoredTheme(): string | null {
  try {
    return window.localStorage.getItem(THEME_KEY);
  } catch {
    return null;
  }
}

/** The theme is applied by /theme-init.js before the page paints; this keeps the attribute and the stored choice in step. */
export function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() => chooseTheme(readStoredTheme(), window.matchMedia('(prefers-color-scheme: light)').matches));
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);
  const flip = (): void => {
    const next = otherTheme(theme);
    try {
      window.localStorage.setItem(THEME_KEY, next);
    } catch {
      // Private mode can refuse storage; the switch still works for this visit.
    }
    setTheme(next);
  };
  return [theme, flip];
}

export function ThemeSwitch({ theme, onFlip }: { theme: Theme; onFlip: () => void }): ReactElement {
  return (
    <button type="button" className="theme-switch" onClick={onFlip} aria-label={`switch to ${otherTheme(theme)} theme`} title={`switch to ${otherTheme(theme)} theme`}>
      {theme === 'dark' ? '☀ Light' : '☾ Dark'}
    </button>
  );
}

/** Live status in the sidebar footer: whether the gateway answers. */
export function SidebarStatus(): ReactElement {
  const [status, setStatus] = useState<Status | undefined>();
  const [jobs, setJobs] = useState<JobsResponse | undefined>();
  useEffect(() => {
    let cancelled = false;
    const poll = async (): Promise<void> => {
      const result = await apiRequest<Status>('GET', '/api/status');
      if (!cancelled) setStatus(result.ok ? result.data : undefined);
      const queue = await apiRequest<unknown>('GET', '/api/monitor/jobs?limit=1');
      if (!cancelled) setJobs(queue.ok ? jobsFromResponse(queue.data) : undefined);
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 10_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);
  const label = status === undefined ? 'unknown' : status.gateway === 'up' ? 'running' : status.gateway;
  const tone = status?.gateway === 'up' ? 'ok' : 'warn';
  return (
    <div className="sidebar-foot" role="status" aria-label="gateway status">
      <div>Gateway</div>
      <div className={tone}>{status?.gateway === 'up' ? '● ' : '○ '}{label}</div>
      {status !== undefined && <div>{status.gatewayUrl}</div>}
      {jobs !== undefined && queueBadge(jobs) !== undefined && <div className={`queue-badge${jobs.pausedBy === undefined ? '' : ' warn'}`}>{queueBadge(jobs)}</div>}
    </div>
  );
}
