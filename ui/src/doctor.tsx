import { Issue } from './fix-popup';
import type { ReactElement } from 'react';
import { useCallback, useEffect, useState } from 'react';
import { apiRequest } from './api';
import type { Problem } from './problems';

interface CheckResult {
  name: string;
  ok: boolean;
  required: boolean;
  detail: string;
}

interface DoctorResult {
  exitCode: number;
  data: { envFile: { path: string; exists: boolean }; runner?: string; vcs?: string; checks: CheckResult[] };
  problems: Problem[];
}

export function DoctorPage(): ReactElement {
  const [result, setResult] = useState<DoctorResult | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  const run = useCallback(async () => {
    setBusy(true);
    const response = await apiRequest<DoctorResult>('GET', '/api/doctor');
    if (response.ok) {
      setResult(response.data);
      setError(undefined);
    } else setError(response.error.error);
    setBusy(false);
  }, []);

  useEffect(() => {
    void run();
  }, [run]);

  const fixes = new Map<string, string>();
  for (const problem of result?.problems ?? []) fixes.set(problem.message.split(':')[0] ?? '', problem.fix);

  return (
    <section aria-labelledby="doctor-heading">
      <h2 id="doctor-heading">Doctor</h2>
      <div className="toolbar">
        <button type="button" onClick={() => void run()} disabled={busy}>
          {busy ? 'Running…' : 'Re-run'}
        </button>
        {result !== undefined && (
          <span role="status">
            {result.exitCode === 0 ? '✓ all required checks pass' : '✕ problems found'} · env file {result.data.envFile.path} {result.data.envFile.exists ? '(exists)' : '(missing)'}
            {result.data.runner !== undefined && ` · runner ${result.data.runner}`}
            {result.data.vcs !== undefined && ` · vcs ${result.data.vcs}`}
          </span>
        )}
      </div>
      {error !== undefined && <p role="alert">Doctor failed: {error}</p>}
      {result !== undefined && (
        <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">Check</th>
              <th scope="col">Result</th>
              <th scope="col">Detail</th>
              <th scope="col">Fix</th>
            </tr>
          </thead>
          <tbody>
            {result.data.checks.map((check) => (
              <tr key={check.name}>
                <th scope="row">
                  <code>{check.name}</code>
                  {!check.required && <small> (optional)</small>}
                </th>
                <td className={check.ok ? 'ok' : check.required ? 'fail' : 'warn'}>{check.ok ? '✓ pass' : '✕ fail'}</td>
                <td>{check.detail}</td>
                <td>{!check.ok && fixes.has(check.name) && <Issue message={check.detail} fix={fixes.get(check.name)} quiet />}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      )}
    </section>
  );
}
