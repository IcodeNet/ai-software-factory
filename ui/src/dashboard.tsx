import { Issue } from './fix-popup';
import type { ReactElement } from 'react';
import { useCallback, useEffect, useState } from 'react';
import { apiRequest } from './api';
import { ServicesPanel } from './services-panel';
import { TicketForm } from './ticket-form';
import { Icon } from './icons';
import { ScansPanel } from './scans-panel';
import { WaitingPanel } from './waiting-panel';
import { MetricsPanel } from './metrics-panel';
import { metricsFromResponse, type MetricsView } from './metrics';
import { inboxFromResponse, type InboxResponse } from './inbox';
import { TicketTrail } from './ticket-trail';
import { scansFromResponse, type ScansResponse } from './scans';
import { ageText, deliveredLine, JOB_STATES, jobsFromResponse, jobStateLabel, lastOutputText, nextStep, pausedLine, RESUME_FIX, settledTrail, STATE_LABEL, visibleJobs, type JobsResponse, type JobState } from './jobs';

interface Banner {
  text: string;
  fix?: string | undefined;
}

const REFRESH_MS = 10_000;

export function DashboardPage(): ReactElement {
  const [data, setData] = useState<JobsResponse | undefined>();
  const [state, setState] = useState<JobState | undefined>();
  const [delivered, setDelivered] = useState(false);
  const [showFinished, setShowFinished] = useState(false);
  const [scans, setScans] = useState<ScansResponse | undefined>();
  const [inbox, setInbox] = useState<InboxResponse | undefined>();
  const [inboxError, setInboxError] = useState<string | undefined>();
  const [metrics, setMetrics] = useState<{ view?: MetricsView | undefined; error?: string | undefined } | undefined>();
  const [banner, setBanner] = useState<Banner | undefined>();
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(async () => {
    const query = state === undefined ? '' : `?state=${state}`;
    const result = await apiRequest<unknown>('GET', `/api/monitor/jobs${query}`);
    setNow(Date.now());
    if (result.ok) {
      setBanner(undefined);
      setData(jobsFromResponse(result.data));
    } else setBanner({ text: result.error.error, fix: result.error.fix });
    const scanResult = await apiRequest<unknown>('GET', '/api/monitor/scans?limit=10');
    if (scanResult.ok) setScans(scansFromResponse(scanResult.data));
    const inboxResult = await apiRequest<unknown>('GET', '/api/monitor/inbox');
    setInbox(inboxResult.ok ? inboxFromResponse(inboxResult.data) : undefined);
    setInboxError(inboxResult.ok ? undefined : inboxResult.error.error);
  }, [state]);

  /** Heavier than the job list, so it is read when the page opens and on Refresh, not every 10 seconds. */
  const loadMetrics = useCallback(async () => {
    const result = await apiRequest<unknown>('GET', '/api/monitor/metrics/summary?days=30');
    setMetrics(result.ok ? { view: metricsFromResponse(result.data) } : { error: result.error.error });
  }, []);

  useEffect(() => {
    void loadMetrics();
  }, [loadMetrics]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const view = data === undefined ? { shown: [], hiddenFinished: 0 } : visibleJobs(data.jobs, { state, delivered, showFinished });
  const emptyText = delivered ? 'Nothing delivered yet.' : state !== undefined ? `No ${STATE_LABEL[state].toLowerCase()} jobs.` : view.hiddenFinished > 0 ? 'Nothing is waiting or running.' : 'No jobs yet. Send a ticket and it appears here.';

  return (
    <section aria-labelledby="dashboard-heading" className="dashboard">
      <h2 id="dashboard-heading">Dashboard</h2>
      {(inbox !== undefined || inboxError !== undefined) && <WaitingPanel inbox={inbox} now={now} error={inboxError} />}
      {metrics !== undefined && <MetricsPanel metrics={metrics.view} error={metrics.error} />}
      <ServicesPanel />
      <TicketForm />
      <div className="toolbar">
        <button
          type="button"
          onClick={() => {
            void load();
            void loadMetrics();
          }}
        >
          Refresh
        </button>
        <span className="count">Updates every 10 seconds</span>
      </div>
      {banner !== undefined && (
        <div role="alert" className="banner">
          <Issue message={banner.text} fix={banner.fix} />
        </div>
      )}
      {data !== undefined && !data.enabled && (
        <div role="status" className="banner">
          <Issue message="The job ledger is off, so there is no queue to show." fix="npm run factory -- config set JOB_LEDGER_ENABLED=true   # then restart the gateway" />
        </div>
      )}
      {data !== undefined && pausedLine(data) !== undefined && (
        <div role="status" className="banner queue-paused">
          <Issue message={pausedLine(data) ?? ''} fix={RESUME_FIX} />
        </div>
      )}
      {data?.enabled === true && (
        <>
          <div className="tiles" role="group" aria-label="jobs by state">
            {JOB_STATES.map((each) => (
              <button key={each} type="button" className={`tile tile-${each}`} aria-pressed={state === each} onClick={() => setState(state === each ? undefined : each)}>
                <span className="tile-count">{data.counts[each] ?? 0}</span>
                <span>{STATE_LABEL[each]}</span>
              </button>
            ))}
          </div>
          <div className="jobs-view">
            <button type="button" className="jobs-delivered" aria-pressed={delivered} onClick={() => setDelivered(!delivered)}>
              Delivered
            </button>
            {deliveredLine(data.jobs) !== undefined && <span className="count jobs-delivered-line">{deliveredLine(data.jobs)}</span>}
          </div>
          {view.shown.length === 0 ? (
            <p>{emptyText}</p>
          ) : (
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Ticket</th>
                    <th scope="col">State</th>
                    <th scope="col" title="How many times the queue started this job; a restart counts again">Runs</th>
                    <th scope="col">Age</th>
                    <th scope="col">Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {view.shown.map((job) => (
                    <tr key={job.id}>
                      <th scope="row">
                        <code>{job.key}</code>
                        <div className="match-section">{job.source}</div>
                      </th>
                      <td className={job.awaitingReview === true || job.planInProgress === true ? undefined : job.state === 'done' ? 'ok' : job.state === 'failed' || job.state === 'quarantined' ? 'fail' : undefined}>{jobStateLabel(job)}</td>
                      <td>{job.attempts}</td>
                      <td title={job.updatedAt}>{ageText(job.updatedAt, now)}</td>
                      <td>
                        <div>{job.summary}</div>
                        {job.trail !== undefined && <TicketTrail trail={settledTrail(job.trail, job.state)} />}
                        {job.result !== undefined && <p className="job-result">{job.result}</p>}
                        {job.lastError !== undefined && <pre className="fix">{job.lastError}</pre>}
                        {nextStep(job) !== undefined && <p className="count">{nextStep(job)}</p>}
                        {lastOutputText(job, now) !== undefined && <p className="count last-output">{lastOutputText(job, now)}</p>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {(view.hiddenFinished > 0 || (showFinished && state === undefined && !delivered)) && (
            <button type="button" className="jobs-show-finished" aria-expanded={showFinished} onClick={() => setShowFinished(!showFinished)}>
              {showFinished ? 'Hide finished' : `Show finished (${view.hiddenFinished})`}
            </button>
          )}
        </>
      )}
      {scans?.enabled === true && <ScansPanel runs={scans.runs} now={now} />}
      {data === undefined && banner === undefined && (
        <p>
          <Icon name="dashboard" /> Loading…
        </p>
      )}
    </section>
  );
}
