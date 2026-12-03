import type { ReactElement } from 'react';
import { useCallback, useEffect, useState } from 'react';
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { apiRequest } from './api';
import { Issue } from './fix-popup';
import { cacheLine, chartRows, costTotals, limitLine, type CacheUse, type CostBucket, type SpendLimit } from './cost-summary';

export type Period = 'day' | 'week' | 'month';

interface CostSummary {
  period: Period;
  days: number;
  buckets: (CostBucket & Partial<CacheUse>)[];
  limit?: SpendLimit;
}

const PERIODS: Period[] = ['day', 'week', 'month'];
const DAYS_FOR: Record<Period, number> = { day: 30, week: 90, month: 366 };

export function CostDashboardPage(): ReactElement {
  const [period, setPeriod] = useState<Period>('day');
  const [data, setData] = useState<CostSummary | undefined>();
  const [error, setError] = useState<{ text: string; fix?: string | undefined } | undefined>();

  const load = useCallback(async (chosen: Period) => {
    const result = await apiRequest<CostSummary>('GET', `/api/cost/summary?period=${chosen}&days=${DAYS_FOR[chosen]}`);
    if (result.ok) {
      setError(undefined);
      setData(result.data);
    } else setError({ text: result.error.error, fix: result.error.fix });
  }, []);

  useEffect(() => {
    void load(period);
  }, [load, period]);

  if (error !== undefined)
    return (
      <div role="alert" className="banner cost-error">
        <Issue message={`Could not load the cost summary: ${error.text}`} fix={error.fix} />
      </div>
    );
  if (data === undefined) return <p>Loading…</p>;

  const totals = costTotals(data.buckets);

  return (
    <section aria-label="Cost dashboard">
      <div role="radiogroup" aria-label="Group by">
        {PERIODS.map((candidate) => (
          <button key={candidate} type="button" role="radio" aria-checked={candidate === period} onClick={() => setPeriod(candidate)}>
            {candidate}
          </button>
        ))}
      </div>
      {data.limit === undefined ? null : (
        <p className={data.limit.reached ? 'cost-limit cost-limit-reached' : 'cost-limit'} role={data.limit.reached ? 'alert' : undefined}>
          {limitLine(data.limit)}
        </p>
      )}
      {data.buckets.length === 0 ? (
        <p>No run costs recorded yet. A run's cost appears here once it finishes.</p>
      ) : (
        <>
          <p className="cost-total">
            Total: {totals.total} ({totals.currency}) over the last {data.days} days, across {totals.runs} runs{totals.inexactRuns > 0 ? `, ${totals.inexactRuns} of them estimated or unpriced` : ''}.
          </p>
          <p className="cost-split">
            Coding agents: {totals.agents}. The factory's own model calls: {totals.models}.
          </p>
          {cacheLine(data.buckets) === '' ? null : <p className="cost-cache">{cacheLine(data.buckets)}</p>}
          {data.buckets[0]?.currency === 'XTS' ? <p role="note">These are sample prices (currency XTS, the test currency code), not real spend. Set COST_PRICING_PATH to your own pricing file for real numbers.</p> : null}
          <div style={{ width: '100%', height: 320 }}>
            <ResponsiveContainer>
              <BarChart data={chartRows(data.buckets)}>
                <CartesianGrid strokeDasharray="3 3" />
                <XAxis dataKey="period" />
                <YAxis />
                <Tooltip />
                <Legend />
                <Bar dataKey="agents" name="coding agents" stackId="cost" fill="var(--fx-accent, #4f8cff)" />
                <Bar dataKey="models" name="model calls" stackId="cost" fill="var(--fx-info, #8fb3ff)" />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </>
      )}
    </section>
  );
}
