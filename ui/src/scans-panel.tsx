import type { ReactElement } from 'react';
import { Icon } from './icons';
import { ageText } from './jobs';
import { runSummary, STATUS_LABEL, type ScanRun } from './scans';

export function ScansPanel({ runs, now }: { runs: ScanRun[]; now: number }): ReactElement {
  return (
    <section aria-labelledby="scans-heading" className="scans">
      <h3 id="scans-heading">
        <Icon name="scans" /> Scans
      </h3>
      {runs.length === 0 ? (
        <p>No scan has run yet. The first one starts on its schedule, or run: npm run factory -- scan run</p>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Kind</th>
                <th scope="col">State</th>
                <th scope="col">Age</th>
                <th scope="col">Detail</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => (
                <tr key={run.id}>
                  <th scope="row">
                    <code>{run.dimension}</code>
                    <div className="match-section">{run.scannerId}</div>
                  </th>
                  <td className={run.status === 'done' ? 'ok' : run.status === 'failed' ? 'fail' : undefined}>{STATUS_LABEL[run.status]}</td>
                  <td title={run.startedAt}>{ageText(run.startedAt, now)}</td>
                  <td>
                    <div>{runSummary(run)}</div>
                    {run.error !== undefined && <pre className="fix">{run.error}</pre>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
