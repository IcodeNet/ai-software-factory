import type { ReactElement } from 'react';
import { SCORER_LABEL, durationText, interventionsText, interventionTotal, isWebLink, moneyText, percentText, stepLabel, workflowLabel, type MetricsView } from './metrics';

function Tile({ label, value, detail }: { label: string; value: string; detail: string }): ReactElement {
  return (
    <div className="tile metric-tile">
      <span className="tile-count">{value}</span>
      <span>{label}</span>
      <span className="waiting-detail">{detail}</span>
    </div>
  );
}

const NOT_TIMED = 'Not timed: waiting in the queue before a run starts, waiting at a gate for a person, and the review and merge of the pull request on the code host.';

/** Read-only figures from `GET /metrics/summary`; a figure that is not known says why instead of showing a guess. */
export function MetricsPanel({ metrics, error }: { metrics: MetricsView | undefined; error?: string | undefined }): ReactElement {
  if (metrics === undefined)
    return (
      <section aria-labelledby="metrics-heading" className="metrics">
        <h3 id="metrics-heading">Last 30 days</h3>
        <p role="alert">Could not read the figures: {error ?? 'the gateway sent an answer this page cannot read'}</p>
      </section>
    );
  const { autonomy, interventions, cycleTime, cost, reasons } = metrics;
  const why = (key: string): string => `Not known: ${reasons[key] ?? 'no data yet'}.`;
  const steps = cycleTime.steps;
  const handsOff = autonomy !== null && autonomy.rate !== null ? { ...autonomy, rate: autonomy.rate } : undefined;
  const perChange = cost !== null && cost.medianPerDeliveredChange !== null ? moneyText(cost.medianPerDeliveredChange, cost.currency) : undefined;
  const total = interventionTotal(interventions);
  return (
    <section aria-labelledby="metrics-heading" className="metrics">
      <h3 id="metrics-heading">Last {metrics.window.days} days</h3>
      {metrics.partialBecause.length > 0 && <p role="note">These figures are partial: {metrics.partialBecause.join('; ')}.</p>}
      <div className="tiles metric-tiles" role="group" aria-label="figures for the last days">
        <Tile
          label="Delivered hands-off"
          value={handsOff === undefined ? '—' : percentText(handsOff.rate)}
          detail={handsOff === undefined ? why(autonomy === null ? 'autonomy' : 'autonomy.rate') : `${handsOff.handsOff} of ${handsOff.finished} finished tickets reached a pull request or pushed branch with no person stepping in. Steering notes are not stored, so they are not counted.`}
        />
        <Tile label="Times work needed a person" value={total === null ? '—' : String(total)} detail={total === null ? why('interventions.quarantines') : interventionsText(interventions)} />
        <Tile
          label="Typical cost per delivered change"
          value={perChange ?? '—'}
          detail={perChange === undefined ? why(cost === null ? 'cost' : 'cost.medianPerDeliveredChange') : 'The median: every run of a ticket that left a pull request or branch, added up.'}
        />
        <Tile label="Typical time to finish a ticket" value={cycleTime.medianMinutes === null ? '—' : durationText(cycleTime.medianMinutes)} detail={cycleTime.medianMinutes === null ? why('cycleTime.medianMinutes') : 'The median, from when the gateway accepted it to when it finished.'} />
      </div>
      <h4>Time per step</h4>
      {steps.length === 0 ? (
        <p>No step has a start and an end in the same run yet.</p>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Work</th>
                <th scope="col">Step</th>
                <th scope="col">Typical (median)</th>
                <th scope="col">Slow (9 in 10 runs took at most)</th>
                <th scope="col">Runs timed</th>
              </tr>
            </thead>
            <tbody>
              {steps.map((time) => (
                <tr key={`${time.workflow}/${time.step}`}>
                  <td>{workflowLabel(time.workflow)}</td>
                  <th scope="row">{stepLabel(time.workflow, time.step)}</th>
                  <td>{durationText(time.medianMinutes)}</td>
                  <td>{durationText(time.p90Minutes)}</td>
                  <td>{time.runs}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="waiting-detail">{NOT_TIMED}</p>
      {metrics.scorers.length > 0 && (
        <>
          <h4>Run checks</h4>
          <p className="waiting-detail">Each finished run is graded by the checks turned on in SCORERS_ENABLED; a run passes a check when it scores at or above SCORERS_THRESHOLD.</p>
          <ul className="metric-scorers">
            {metrics.scorers.map((scorer) => (
              <li key={scorer.id}>
                <strong>{percentText(scorer.passRate)}</strong> {SCORER_LABEL[scorer.id] ?? scorer.id}: {scorer.passed} of {scorer.graded} runs passed (<code>{scorer.id}</code>)
              </li>
            ))}
          </ul>
        </>
      )}
      {cost !== null && cost.mostExpensive.length > 0 && (
        <>
          <h4>Most expensive runs</h4>
          <ol className="metric-costly">
            {cost.mostExpensive.map((run) => (
              <li key={run.runId}>
                <strong>{moneyText(run.amount, cost.currency)}</strong> <code>{run.ticket}</code> {run.title ?? '(title no longer kept)'}
                {run.link === null || !isWebLink(run.link) ? null : (
                  <>
                    {' '}
                    <a href={run.link} target="_blank" rel="noreferrer">
                      pull request
                    </a>
                  </>
                )}
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}
