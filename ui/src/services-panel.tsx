import type { ReactElement } from 'react';
import { useCallback, useEffect, useState } from 'react';
import { apiRequest, type ApiError } from './api';
import { Issue } from './fix-popup';

interface ServiceStatus {
  id: string;
  state: 'stopped' | 'starting' | 'running' | 'stopping' | 'exited' | 'external';
  pid?: number;
  exitCode?: number | null;
  signal?: string | null;
}

type Action = 'start' | 'stop' | 'restart';

const REFRESH_MS = 3000;

const SERVICE_TITLE: Record<string, string> = { gateway: 'Gateway' };

/** One plain sentence per state. A program that ended on its own says how, so a crash is not read as a stop. */
export function describeState(service: ServiceStatus): string {
  if (service.state === 'running') return 'Running';
  if (service.state === 'starting') return 'Starting…';
  if (service.state === 'stopping') return 'Stopping…';
  if (service.state === 'stopped') return 'Stopped';
  if (service.state === 'external') return 'Running (started outside this page)';
  if (service.signal) return `Ended unexpectedly (signal ${service.signal})`;
  return `Ended unexpectedly (exit code ${service.exitCode ?? 'unknown'})`;
}

export function ServicesPanel(): ReactElement {
  const [services, setServices] = useState<ServiceStatus[] | undefined>();
  const [busy, setBusy] = useState<string | undefined>();
  const [problem, setProblem] = useState<ApiError | undefined>();
  const [log, setLog] = useState<string[] | undefined>();

  const load = useCallback(async () => {
    const result = await apiRequest<{ services: ServiceStatus[] }>('GET', '/api/services');
    if (result.ok) setServices(result.data.services);
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const act = async (id: string, action: Action): Promise<void> => {
    setBusy(`${id}:${action}`);
    setProblem(undefined);
    const result = await apiRequest<{ service: ServiceStatus }>('POST', `/api/services/${id}/${action}`);
    if (!result.ok) setProblem(result.error);
    await load();
    setBusy(undefined);
  };

  const showLog = async (id: string): Promise<void> => {
    if (log !== undefined) return setLog(undefined);
    const result = await apiRequest<{ lines: string[] }>('GET', `/api/services/${id}/log`);
    setLog(result.ok ? result.data.lines : [`Could not read the log: ${result.error.error}`]);
  };

  if (services === undefined) return <p role="status">Loading services…</p>;

  return (
    <section aria-labelledby="services-heading" className="services">
      <h3 id="services-heading">Services</h3>
      <p className="count">Programs the factory needs. They stop when you close this page&apos;s server.</p>
      {services.map((service) => {
        const live = service.state === 'running' || service.state === 'starting';
        const external = service.state === 'external';
        const working = busy !== undefined || service.state === 'stopping';
        return (
          <div key={service.id} className="service-row" data-service={service.id}>
            <strong>{SERVICE_TITLE[service.id] ?? service.id}</strong>
            <span className={`state state-${service.state}`} role="status">
              {describeState(service)}
            </span>
            <span className="service-actions">
              <button type="button" className={live || external ? undefined : 'primary'} disabled={live || external || working} onClick={() => void act(service.id, 'start')}>
                Start
              </button>
              <button type="button" disabled={!live || working} onClick={() => void act(service.id, 'stop')}>
                Stop
              </button>
              <button type="button" disabled={!live || working} onClick={() => void act(service.id, 'restart')}>
                Restart
              </button>
              <button type="button" aria-expanded={log !== undefined} onClick={() => void showLog(service.id)}>
                {log === undefined ? 'Show log' : 'Hide log'}
              </button>
            </span>
          </div>
        );
      })}
      {problem !== undefined && (
        <div role="alert" className="banner">
          <Issue message={problem.error} fix={problem.fix} />
        </div>
      )}
      {log !== undefined && <pre className="service-log" aria-label="gateway log">{log.length === 0 ? 'No output yet.' : log.join('\n')}</pre>}
    </section>
  );
}
