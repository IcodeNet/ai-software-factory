/** Its own file so config can import it without pulling in the cost code. */
export const COST_LIMIT_PERIODS = ['day', 'week', 'month'] as const;
export type CostLimitPeriod = (typeof COST_LIMIT_PERIODS)[number];
